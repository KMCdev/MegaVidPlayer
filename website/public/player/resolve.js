// Hosted MegaVidPlayer: in-browser MEGA link resolution, folder listing,
// stream tokens and Service Worker stream descriptors. Mirrors the local
// server's rules (src/mime.mjs, src/mega.mjs, src/errors.mjs) so the hosted
// player speaks the same payloads and error codes without any server.
// Never logs links, keys, tokens, or raw upstream error text.

import { API, File } from './vendor/megajs/main.browser-es.mjs';

const MAX_LINK_LENGTH = 4096;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const HANDLE_RE = /^[A-Za-z0-9_-]{1,256}$/;
const KEY_RE = /^[A-Za-z0-9_-]+$/;
const MEGA_HOSTS = new Set(['mega.nz', 'mega.co.nz']);
const AUTO_PREFIX_RE = /^(?:www\.)?mega\.(?:nz|co\.nz)\//i;
const AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i;
const MAX_FOLDER_DEPTH = 12;
const MAX_VIDEO_ENTRIES = 200;
const MAX_VISITED_NODES = 20000;

const RESOLVE_TIMEOUT_MS = 30_000;
const API_TIMEOUT_MS = 10_000;
const SW_READY_TIMEOUT_MS = 10_000;
const SW_CONTROLLER_TIMEOUT_MS = 5_000;
const SW_ACK_TIMEOUT_MS = 5_000;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_STREAMS = 2000;
// MEGA serves download data from gfs*.userstorage.mega.co.nz / .mega.nz hosts.
const CDN_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+userstorage\.mega\.(?:co\.nz|nz)$/i;

const SW_URL = '/player/sw.js';
const SW_SCOPE = '/player/';

/**
 * Safe, user-facing error raised by link resolution and stream preparation.
 * Shaped like the local server's error bodies: { status, code, message, retryAfter? }.
 */
export class PlayerError extends Error {
  constructor(status, code, message, options = {}) {
    super(message);
    this.name = 'PlayerError';
    this.status = status;
    this.code = code;
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
  }
}

function invalidLink(message = 'That does not look like a valid MEGA link.') {
  return new PlayerError(400, 'INVALID_URL', message);
}

function invalidKey() {
  return new PlayerError(400, 'INVALID_KEY', 'The MEGA link key is invalid.');
}

function passwordUnsupported() {
  return new PlayerError(400, 'PASSWORD_UNSUPPORTED', 'Password-protected MEGA links are not supported.');
}

function timeoutError() {
  return new PlayerError(504, 'UPSTREAM_TIMEOUT', 'MEGA did not respond in time.');
}

function abortError() {
  const error = new Error('The request was aborted.');
  error.name = 'AbortError';
  return error;
}

function engineError() {
  return new PlayerError(
    500,
    'INTERNAL_ERROR',
    'The in-browser player engine could not start. Reload the page and try again.'
  );
}

// ---------------------------------------------------------------------------
// Link normalization (port of src/mega.mjs — no network access)
// ---------------------------------------------------------------------------

function base64UrlDecodedLength(text) {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  try {
    return atob(padded).length;
  } catch {
    return -1;
  }
}

function validateKeyPart(keyPart, directory) {
  if (typeof keyPart !== 'string' || !KEY_RE.test(keyPart)) throw invalidKey();
  const expectedBytes = directory ? 16 : 32;
  if (base64UrlDecodedLength(keyPart) !== expectedBytes) throw invalidKey();
  return keyPart;
}

/**
 * Validate and canonicalize a MEGA share link. No network access occurs here.
 * @param {string} raw
 * @returns {string} canonical URL
 */
export function normalizeMegaLink(raw) {
  if (typeof raw !== 'string') throw invalidLink();
  const trimmed = raw.trim();
  if (trimmed === '') throw invalidLink('Paste a MEGA link to open.');
  if (trimmed.length > MAX_LINK_LENGTH) throw invalidLink('That MEGA link is too long.');
  if (CONTROL_CHAR_RE.test(trimmed)) throw invalidLink();

  let candidate = trimmed;
  if (AUTO_PREFIX_RE.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  const authority = AUTHORITY_RE.exec(candidate);
  if (authority && authority[1].includes('@')) throw invalidLink();
  if (!/^https:\/\//i.test(candidate)) {
    throw invalidLink('Only https MEGA links are supported.');
  }

  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw invalidLink();
  }

  if (url.protocol !== 'https:') throw invalidLink('Only https MEGA links are supported.');
  if (url.username || url.password) throw invalidLink();
  if (url.port !== '') throw invalidLink('Non-standard ports are not supported in MEGA links.');

  let host = url.hostname.toLowerCase();
  if (host.startsWith('www.')) host = host.slice(4);
  if (!MEGA_HOSTS.has(host)) throw invalidLink('Only mega.nz and mega.co.nz links are supported.');

  if (!url.hash || url.hash.length < 2) throw invalidLink('The MEGA link is missing its key.');
  const hashBody = url.hash.slice(1);
  if (hashBody.startsWith('P!')) throw passwordUnsupported();

  const newMatch = /^\/(file|folder)\/([A-Za-z0-9_-]{1,256})\/?$/.exec(url.pathname);
  if (newMatch) {
    const type = newMatch[1];
    const handle = newMatch[2];
    const directory = type === 'folder';

    if (directory) {
      const parts = hashBody.split('/file/');
      if (parts.length > 2) throw invalidLink();
      const keyPart = parts[0];
      if (keyPart.includes('/')) throw invalidLink();
      validateKeyPart(keyPart, true);
      if (parts.length === 2) {
        const selected = parts[1];
        if (!HANDLE_RE.test(selected)) throw invalidLink();
        return `https://${host}/folder/${handle}#${keyPart}/file/${selected}`;
      }
      return `https://${host}/folder/${handle}#${keyPart}`;
    }

    if (hashBody.includes('/')) throw invalidLink();
    validateKeyPart(hashBody, false);
    return `https://${host}/file/${handle}#${hashBody}`;
  }

  if (url.pathname !== '/') throw invalidLink();

  if (hashBody.startsWith('!')) {
    const parts = hashBody.split('!');
    if (parts.length !== 3) throw invalidLink();
    const [, handle, keyPart] = parts;
    if (!HANDLE_RE.test(handle)) throw invalidLink();
    validateKeyPart(keyPart, false);
    return `https://${host}/#!${handle}!${keyPart}`;
  }

  if (hashBody.startsWith('F!')) {
    const parts = hashBody.split('!');
    if (parts.length !== 3 && parts.length !== 4) throw invalidLink();
    const [, handle, keyPart, selected] = parts;
    if (!HANDLE_RE.test(handle)) throw invalidLink();
    validateKeyPart(keyPart, true);
    if (parts.length === 4) {
      if (!HANDLE_RE.test(selected)) throw invalidLink();
      return `https://${host}/#F!${handle}!${keyPart}!${selected}`;
    }
    return `https://${host}/#F!${handle}!${keyPart}`;
  }

  throw invalidLink();
}

// ---------------------------------------------------------------------------
// Media type detection by extension (port of src/mime.mjs — exact strings)
// ---------------------------------------------------------------------------

const PLAYABLE = new Map([
  ['mp4', { mime: 'video/mp4', warning: undefined }],
  ['m4v', { mime: 'video/mp4', warning: undefined }],
  ['webm', { mime: 'video/webm', warning: undefined }],
  ['ogv', { mime: 'video/ogg', warning: undefined }],
  ['mov', { mime: 'video/quicktime', warning: 'QuickTime playback varies by browser.' }],
  ['ogg', { mime: 'video/ogg', warning: 'Ogg files may be audio-only.' }],
]);

const UNPLAYABLE = new Map([
  ['mkv', { mime: 'video/x-matroska', reason: 'MKV is not playable in browsers.' }],
  ['avi', { mime: 'video/x-msvideo', reason: 'AVI is not playable in browsers.' }],
  ['wmv', { mime: 'video/x-ms-wmv', reason: 'WMV is not playable in browsers.' }],
  ['flv', { mime: 'video/x-flv', reason: 'FLV is not playable in browsers.' }],
  ['mpg', { mime: 'video/mpeg', reason: 'MPEG program-stream video is not playable in browsers.' }],
  ['mpeg', { mime: 'video/mpeg', reason: 'MPEG program-stream video is not playable in browsers.' }],
  ['ts', { mime: 'video/mp2t', reason: 'MPEG transport streams are not playable in browsers.' }],
  ['m2ts', { mime: 'video/mp2t', reason: 'MPEG transport streams are not playable in browsers.' }],
  ['3gp', { mime: 'video/3gpp', reason: '3GP is not playable in browsers.' }],
]);

function extensionOf(filename) {
  if (typeof filename !== 'string') return '';
  const base = filename.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Describe a file name's media type.
 * @param {string} filename
 * @returns {{ mime: string, playable: boolean, warning?: string, reason?: string } | null}
 */
export function describeMedia(filename) {
  const ext = extensionOf(filename);
  if (!ext) return null;

  const playable = PLAYABLE.get(ext);
  if (playable) {
    const info = { mime: playable.mime, playable: true };
    if (playable.warning) info.warning = playable.warning;
    return info;
  }

  const unplayable = UNPLAYABLE.get(ext);
  if (unplayable) {
    return { mime: unplayable.mime, playable: false, reason: unplayable.reason };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Error mapping (port of src/mega.mjs — never preserves raw messages)
// ---------------------------------------------------------------------------

function clampRetryAfter(value, fallback = 60, max = 3600) {
  const n = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.round(n)));
}

function rateLimitedError(error, fallback = 60) {
  let hint = error && error.timeLimit;
  if (hint === undefined || hint === null) {
    const msg = error && typeof error.message === 'string' ? error.message : '';
    const m = /Bandwidth limit reached:\s*(\d+)/i.exec(msg);
    if (m) hint = m[1];
  }
  return new PlayerError(
    429,
    'RATE_LIMITED',
    'MEGA is temporarily limiting downloads. Please try again later.',
    { retryAfter: clampRetryAfter(hint, fallback) }
  );
}

/**
 * Map any upstream failure to a safe PlayerError. Never preserves raw messages.
 * @param {unknown} error
 * @returns {PlayerError}
 */
export function mapMegaError(error) {
  if (error instanceof PlayerError) return error;
  const err = error && typeof error === 'object' ? error : {};
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  const msg = typeof err.message === 'string' ? err.message : '';

  if (
    name === 'TimeoutError' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return timeoutError();
  }
  if (name === 'AbortError' || code === 'ABORT_ERR') {
    return new PlayerError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached.');
  }

  if (/Bandwidth limit reached/i.test(msg) || /MEGA returned a 509 status code/i.test(msg)) {
    return rateLimitedError(err, 60);
  }

  const httpMatch = /MEGA returned a (\d+) status code/i.exec(msg);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    if (status === 429) return rateLimitedError(err, 60);
    if (status === 503) {
      return new PlayerError(503, 'UPSTREAM_UNAVAILABLE', 'MEGA is temporarily unavailable. Please try again shortly.', {
        retryAfter: clampRetryAfter(err.timeLimit, 5),
      });
    }
    if (status === 504) return timeoutError();
    return new PlayerError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
  }

  // megajs turns non-2xx API responses into Error("Server returned error: <statusText>").
  const apiStatus = /^Server returned error:\s*(.*)$/i.exec(msg.trim());
  if (apiStatus) {
    const statusText = apiStatus[1].toLowerCase();
    if (/too many requests|rate limit/.test(statusText)) return rateLimitedError(err, 60);
    if (/service unavailable/.test(statusText)) {
      return new PlayerError(503, 'UPSTREAM_UNAVAILABLE', 'MEGA is temporarily unavailable. Please try again shortly.', {
        retryAfter: clampRetryAfter(err.timeLimit, 5),
      });
    }
    if (/gateway time-?out/.test(statusText)) return timeoutError();
    return new PlayerError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
  }

  const megaMatch = /\b(E[A-Z0-9]+)\s*\(-?\d+\)/.exec(msg);
  const megaCode = megaMatch ? megaMatch[1] : null;

  if (megaCode) {
    switch (megaCode) {
      case 'ENOENT':
        return new PlayerError(404, 'NOT_FOUND', 'MEGA could not find this file or folder.');
      case 'EBLOCKED':
      case 'EACCESS':
        return new PlayerError(403, 'FORBIDDEN', 'MEGA denied access to this file or folder.');
      case 'ERATELIMIT':
      case 'EOVERQUOTA':
      case 'EGOINGOVERQUOTA':
      case 'ESHAREROVERQUOTA':
        return rateLimitedError(err, 60);
      case 'EAGAIN':
      case 'ETEMPUNAVAIL':
        return new PlayerError(503, 'UPSTREAM_UNAVAILABLE', 'MEGA is temporarily unavailable. Please try again shortly.', {
          retryAfter: clampRetryAfter(err.timeLimit, 5),
        });
      case 'ETOOMANY':
      case 'ETOOMANYCONNECTIONS':
        return new PlayerError(429, 'UPSTREAM_BUSY', 'MEGA is busy right now. Please try again shortly.', {
          retryAfter: clampRetryAfter(err.timeLimit, 30),
        });
      case 'EKEY':
        return invalidKey();
      default:
        return new PlayerError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
    }
  }

  if (/Attributes could not be decrypted|Wrong key length|MAC verification failed|key isn't defined/i.test(msg)) {
    return invalidKey();
  }
  if (/Invalid URL|Invalid argument/i.test(msg)) {
    return invalidLink();
  }
  if (/Node \(file or folder\) not found in folder/i.test(msg)) {
    return new PlayerError(404, 'NOT_FOUND', 'That file was not found in the folder.');
  }
  if (/Can't download: folder download/i.test(msg)) {
    return invalidLink();
  }

  return new PlayerError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
}

// ---------------------------------------------------------------------------
// Sanitisation primitives (port of src/mega.mjs — exact limits)
// ---------------------------------------------------------------------------

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  const s = typeof raw.toWellFormed === 'function' ? raw.toWellFormed() : raw;
  return s.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function safeDisplayName(raw, fallback = 'Untitled') {
  const cleaned = cleanName(raw);
  if (!cleaned) return fallback;
  const points = Array.from(cleaned);
  return points.length > 512 ? points.slice(0, 512).join('') : cleaned;
}

function pathSegment(raw) {
  let s = cleanName(raw).replace(/[\\/]/g, '_');
  if (!s || s === '.' || s === '..') s = '_';
  const points = Array.from(s);
  if (points.length > 240) s = points.slice(0, 240).join('');
  return s;
}

function safePath(segments) {
  let out = '';
  for (const segment of segments) {
    if (!segment) continue;
    const next = out ? `${out}/${segment}` : segment;
    if (next.length > 1024) return `${next.slice(0, 1021)}...`;
    out = next;
  }
  return out || 'video';
}

function nodeSize(node) {
  const size = node.size;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
  return size;
}

function keyBytes(key) {
  if (!key || typeof key !== 'object') return null;
  if (!ArrayBuffer.isView(key)) return null;
  if (key.length !== 32) return null;
  return new Uint8Array(key.buffer, key.byteOffset, key.byteLength);
}

function validFileKey(node) {
  return Boolean(node) && keyBytes(node.key) !== null;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function handleOf(node) {
  if (!node) return undefined;
  if (Array.isArray(node.downloadId)) {
    const h = node.downloadId[node.downloadId.length - 1];
    return typeof h === 'string' ? h : undefined;
  }
  if (typeof node.nodeId === 'string') return node.nodeId;
  if (typeof node.downloadId === 'string') return node.downloadId;
  return undefined;
}

// ---------------------------------------------------------------------------
// API client: guarded fetch (https://g.api.mega.co.nz only) + timeouts
// ---------------------------------------------------------------------------

function combineSignals(signals) {
  const list = signals.filter(Boolean);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function isAllowedApiUrl(url) {
  return (
    url.protocol === 'https:' &&
    url.hostname === 'g.api.mega.co.nz' &&
    url.port === '' &&
    (url.pathname === '/cs' || url.pathname === '/sc')
  );
}

async function guardedFetch(input, init = {}) {
  let url;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(String(input));
  } catch {
    throw new Error('Blocked upstream URL');
  }
  if (!isAllowedApiUrl(url)) throw new Error('Blocked upstream URL');

  const requestInit = { ...init, redirect: 'error' };
  if (url.pathname === '/cs') {
    const timeoutSignal = AbortSignal.timeout(API_TIMEOUT_MS);
    requestInit.signal = combineSignals([init.signal, timeoutSignal]);
  }
  return fetch(url.href, requestInit);
}

let apiClient = null;

function getApi() {
  if (!apiClient) {
    apiClient = new API(false, { fetch: guardedFetch, gateway: 'https://g.api.mega.co.nz/' });
    // megajs emits 'error' on its EventEmitter for background keepalive work.
    apiClient.on('error', () => {});
  }
  return apiClient;
}

function assignApiRecursively(node, api) {
  const seen = new WeakSet();
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    current.api = api;
    if (Array.isArray(current.children)) {
      for (const child of current.children) stack.push(child);
    }
  }
}

// ---------------------------------------------------------------------------
// Timers / abort helpers
// ---------------------------------------------------------------------------

function withTimeout(promise, ms, makeError, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, abortError());
    if (ms > 0) timer = setTimeout(() => finish(reject, makeError()), ms);
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    promise.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error)
    );
  });
}

function withDeadline(promise, ms, makeError) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(makeError());
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

// ---------------------------------------------------------------------------
// Resolution (port of src/mega.mjs — same shapes, same limits)
// ---------------------------------------------------------------------------

function resolveDirectNode(node) {
  const name = safeDisplayName(node.name, '');
  const media = name ? describeMedia(name) : null;
  if (!media || !media.playable) {
    throw new PlayerError(415, 'UNSUPPORTED_MEDIA', 'This file is not a video format that can be played in the browser.');
  }
  const size = nodeSize(node);
  if (size === null) {
    throw new PlayerError(502, 'UPSTREAM_ERROR', 'MEGA returned an invalid file.');
  }
  if (!validFileKey(node)) throw invalidKey();

  const item = {
    file: node,
    handle: handleOf(node),
    name,
    path: name,
    size,
    mime: media.mime,
    playable: true,
  };
  if (media.warning) item.warning = media.warning;
  return { kind: 'file', item };
}

function folderTooLarge() {
  return new PlayerError(413, 'FOLDER_TOO_LARGE', 'This folder is too large or too deeply nested to list.');
}

function resolveFolderNode(folderNode) {
  const items = [];
  const visited = new WeakSet([folderNode]);
  let visitedNodes = 0;
  let playableCount = 0;

  const walk = (dir, depth, segments) => {
    const children = Array.isArray(dir.children) ? dir.children : [];
    for (const child of children) {
      if (!child || typeof child !== 'object' || visited.has(child)) continue;
      visited.add(child);
      visitedNodes += 1;
      if (visitedNodes > MAX_VISITED_NODES) throw folderTooLarge();

      const rawName = cleanName(child.name);
      if (!rawName) continue;

      if (child.directory) {
        const nextDepth = depth + 1;
        if (nextDepth > MAX_FOLDER_DEPTH) throw folderTooLarge();
        walk(child, nextDepth, [...segments, pathSegment(rawName)]);
        continue;
      }

      const media = describeMedia(rawName);
      if (!media) continue; // skip non-video files

      if (items.length >= MAX_VIDEO_ENTRIES) throw folderTooLarge();

      const name = safeDisplayName(rawName, 'Untitled');
      const path = safePath([...segments, pathSegment(rawName)]);
      const size = nodeSize(child);

      if (!media.playable) {
        items.push({
          name,
          path,
          size: size ?? 0,
          mime: media.mime,
          playable: false,
          reason: media.reason,
        });
        continue;
      }

      if (size === null) {
        items.push({
          name,
          path,
          size: 0,
          mime: media.mime,
          playable: false,
          reason: 'This file has an invalid size.',
        });
        continue;
      }

      if (!validFileKey(child)) {
        items.push({
          name,
          path,
          size,
          mime: media.mime,
          playable: false,
          reason: 'This file could not be decrypted.',
        });
        continue;
      }

      const item = {
        file: child,
        handle: handleOf(child),
        name,
        path,
        size,
        mime: media.mime,
        playable: true,
      };
      if (media.warning) item.warning = media.warning;
      items.push(item);
      playableCount += 1;
    }
  };

  walk(folderNode, 0, []);

  if (playableCount === 0) {
    throw new PlayerError(
      422,
      'NO_PLAYABLE_VIDEOS',
      "This folder doesn't contain any videos that can be played in the browser."
    );
  }

  return {
    kind: 'folder',
    folder: { name: safeDisplayName(folderNode.name, 'MEGA folder') },
    items,
    total: items.length,
  };
}

// ---------------------------------------------------------------------------
// In-memory stream registry: token -> { file, cdnUrl?, keyHex, size, mime, name }
// ---------------------------------------------------------------------------

const streams = new Map();

function mintToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createStreamToken(item) {
  let token = '';
  do {
    token = mintToken();
  } while (streams.has(token));
  if (streams.size >= MAX_STREAMS) {
    const oldest = streams.keys().next().value;
    if (oldest !== undefined) streams.delete(oldest);
  }
  streams.set(token, {
    file: item.file,
    keyHex: bytesToHex(keyBytes(item.file.key)),
    size: item.size,
    mime: item.mime,
    name: item.name,
    cdnUrl: null,
  });
  return token;
}

function descriptorOf(entry) {
  return { cdnUrl: entry.cdnUrl, keyHex: entry.keyHex, size: entry.size, mime: entry.mime, name: entry.name };
}

function publicItem(item, token) {
  const out = {
    token,
    name: item.name,
    path: item.path,
    size: item.size,
    mime: item.mime,
    playable: true,
  };
  if (item.warning) out.warning = item.warning;
  return out;
}

function publicFolderItem(item, token) {
  if (item.playable && token) return publicItem(item, token);
  return {
    name: item.name,
    path: item.path,
    size: item.size,
    mime: item.mime,
    playable: false,
    reason: item.reason ?? 'This file is not playable in the browser.',
  };
}

function toPayload(resolved) {
  if (resolved.kind === 'file') {
    return { kind: 'file', item: publicItem(resolved.item, createStreamToken(resolved.item)) };
  }
  const items = resolved.items.map((item) => {
    if (!item.playable || !item.file) return publicFolderItem(item, null);
    return publicFolderItem(item, createStreamToken(item));
  });
  return {
    kind: 'folder',
    folder: { name: resolved.folder.name },
    items,
    total: items.length,
  };
}

/**
 * Resolve a MEGA link in the browser into the same payload shape the local
 * server's /api/open returns. Every playable item gets an in-memory token.
 * @param {string} url
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 */
export async function resolveLink(url, options = {}) {
  const signal = options.signal;
  const timeoutMs = options.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  const canonical = normalizeMegaLink(url);
  const api = getApi();

  let root;
  try {
    root = File.fromURL(canonical, { api });
  } catch {
    throw invalidLink();
  }

  const expectedKeyLength = root.directory ? 16 : 32;
  if (!root.key || typeof root.key.length !== 'number' || root.key.length !== expectedKeyLength) {
    throw invalidKey();
  }

  const pending = root.loadAttributes();
  // Keep a catch on the underlying promise even if we time out first.
  pending.catch(() => {});

  let resolved;
  try {
    resolved = await withTimeout(pending, timeoutMs, () => timeoutError(), signal);
  } catch (error) {
    if (error instanceof PlayerError || (error && error.name === 'AbortError')) throw error;
    throw mapMegaError(error);
  }

  const node = resolved || root;
  if (root !== node) assignApiRecursively(root, api);
  assignApiRecursively(node, api);

  const result = node.directory ? resolveFolderNode(node) : resolveDirectNode(node);
  return toPayload(result);
}

// ---------------------------------------------------------------------------
// Stream descriptors (lazy `g` request) and Service Worker registration
// ---------------------------------------------------------------------------

function normalizeCdnUrl(value) {
  if (typeof value !== 'string') return null;
  let candidate = value.trim();
  if (candidate.length === 0 || candidate.length > 4096) return null;
  if (/^http:\/\//i.test(candidate)) candidate = `https://${candidate.slice(7)}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port !== '') return null;
  if (!CDN_HOST_RE.test(parsed.hostname)) return null;
  return parsed.href;
}

function buildDownloadRequest(file) {
  // Same request shapes megajs uses for File.download(): direct files use the
  // share handle (p), folder children use ?n=<folder handle> with n=<child>.
  const req = { a: 'g', g: 1, ssl: 2 };
  if (typeof file.nodeId === 'string' && file.nodeId) {
    req.n = file.nodeId;
  } else if (Array.isArray(file.downloadId)) {
    req._querystring = { n: file.downloadId[0] };
    req.n = file.downloadId[1];
  } else {
    req.p = file.downloadId;
  }
  return req;
}

/**
 * Resolve the CDN descriptor for a token (lazy one-time `g` API request).
 * @param {string} token
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function getStreamDescriptor(token, options = {}) {
  const signal = options.signal;
  const entry = typeof token === 'string' && streams.has(token) ? streams.get(token) : null;
  if (!entry) throw new PlayerError(404, 'NOT_FOUND', 'This media link is not available.');
  if (entry.cdnUrl) return descriptorOf(entry);

  const api = getApi();
  const request = buildDownloadRequest(entry.file);
  const pending = api.request(request);
  pending.catch(() => {});

  let response;
  try {
    response = await withTimeout(pending, 0, () => timeoutError(), signal);
  } catch (error) {
    if (error instanceof PlayerError || (error && error.name === 'AbortError')) throw error;
    throw mapMegaError(error);
  }

  const cdnUrl = normalizeCdnUrl(response && typeof response === 'object' ? response.g : null);
  const remoteSize = response && typeof response === 'object' ? response.s : null;
  if (
    !cdnUrl ||
    typeof remoteSize !== 'number' ||
    !Number.isSafeInteger(remoteSize) ||
    remoteSize < 0
  ) {
    throw new PlayerError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
  }

  entry.cdnUrl = cdnUrl;
  return descriptorOf(entry);
}

let readyPromise = null;
const registeredTokens = new Set();

function ensureServiceWorker() {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      throw engineError();
    }
    if (typeof crypto === 'undefined' || !crypto.subtle) {
      throw engineError();
    }
    let registration;
    try {
      registration = await navigator.serviceWorker.register(SW_URL, {
        scope: SW_SCOPE,
        updateViaCache: 'none',
      });
    } catch {
      throw engineError();
    }
    await withDeadline(navigator.serviceWorker.ready, SW_READY_TIMEOUT_MS, engineError);
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        let timer = null;
        const onChange = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(() => {
          navigator.serviceWorker.removeEventListener('controllerchange', onChange);
          resolve();
        }, SW_CONTROLLER_TIMEOUT_MS);
        navigator.serviceWorker.addEventListener('controllerchange', onChange, { once: true });
      });
    }
    if (!navigator.serviceWorker.controller) throw engineError();
    return registration;
  })();
  readyPromise.catch(() => {
    readyPromise = null;
  });
  return readyPromise;
}

function registerWithServiceWorker(token, desc) {
  return new Promise((resolve, reject) => {
    const sw = navigator.serviceWorker.controller;
    if (!sw) {
      reject(engineError());
      return;
    }
    let settled = false;
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(engineError());
    }, SW_ACK_TIMEOUT_MS);
    channel.port1.onmessage = (event) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (event.data && event.data.ok === true) resolve();
      else reject(engineError());
    };
    try {
      sw.postMessage({ type: 'mvp-register', token, desc }, [channel.port2]);
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(engineError());
      }
    }
  });
}

/**
 * Make sure the Service Worker knows the stream descriptor for this token.
 * Fast for tokens already registered; safe to call again for a shuffle.
 * @param {string} token
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function ensureStream(token, options = {}) {
  const signal = options.signal;
  const entry = typeof token === 'string' && streams.has(token) ? streams.get(token) : null;
  if (!entry) throw new PlayerError(404, 'NOT_FOUND', 'This media link is not available.');

  await ensureServiceWorker();
  if (signal && signal.aborted) throw abortError();

  if (registeredTokens.has(token) && entry.cdnUrl) return descriptorOf(entry);

  const desc = await getStreamDescriptor(token, { signal });
  if (signal && signal.aborted) throw abortError();

  await registerWithServiceWorker(token, desc);
  registeredTokens.add(token);
  return desc;
}

/**
 * Answer a Service Worker `mvp-ask-stream` query from the page-side token map
 * (used when a restarted Service Worker has lost its in-memory descriptors).
 * @param {unknown} token
 * @returns {Promise<object | null>}
 */
export async function handleStreamQuery(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const entry = streams.get(token);
  if (!entry) return null;
  if (entry.cdnUrl) return descriptorOf(entry);
  try {
    return await getStreamDescriptor(token);
  } catch {
    return null;
  }
}

// Exposed for tests and diagnostics only (no persistence, memory only).
export const __internals = {
  cleanName,
  safeDisplayName,
  pathSegment,
  safePath,
  nodeSize,
  validFileKey,
  clampRetryAfter,
  normalizeCdnUrl,
  streams,
};
