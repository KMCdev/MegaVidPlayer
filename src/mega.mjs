// MEGA link handling, guarded upstream fetch, resolution and range streaming.
// Never log or return URLs, keys, tokens, or raw upstream error text.

import { API, File } from 'megajs';
import { AppError, clampRetryAfter } from './errors.mjs';
import { contentDisposition, describeMedia } from './mime.mjs';

const MAX_LINK_LENGTH = 4096;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const HANDLE_RE = /^[A-Za-z0-9_-]{1,256}$/;
const KEY_RE = /^[A-Za-z0-9_-]+$/;
const MEGA_HOSTS = new Set(['mega.nz', 'mega.co.nz']);
const TRUSTED_SUFFIXES = ['.mega.nz', '.mega.co.nz'];
const AUTO_PREFIX_RE = /^(?:www\.)?mega\.(?:nz|co\.nz)\//i;
const AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i;
const MAX_FOLDER_DEPTH = 12;
const MAX_VIDEO_ENTRIES = 200;
const MAX_VISITED_NODES = 20000;
const MAX_DOWNLOAD_RETRIES = 2;
const LARGE_STREAM_THRESHOLD = 1024 * 1024;

// ---------------------------------------------------------------------------
// Link normalization
// ---------------------------------------------------------------------------

function invalidLink(message = 'That does not look like a valid MEGA link.') {
  return new AppError(400, 'INVALID_URL', message);
}

function invalidKey() {
  return new AppError(400, 'INVALID_KEY', 'The MEGA link key is invalid.');
}

function passwordUnsupported() {
  return new AppError(
    400,
    'PASSWORD_UNSUPPORTED',
    'Password-protected MEGA links are not supported.'
  );
}

function validateKeyPart(keyPart, directory) {
  if (typeof keyPart !== 'string' || !KEY_RE.test(keyPart)) throw invalidKey();
  const expectedBytes = directory ? 16 : 32;
  const decoded = Buffer.from(keyPart, 'base64url');
  if (decoded.length !== expectedBytes) throw invalidKey();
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
// Guarded upstream fetch / production API
// ---------------------------------------------------------------------------

function guardError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isTrustedMegaUrl(url) {
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port !== '' && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  if (MEGA_HOSTS.has(host)) return true;
  return TRUSTED_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * Wrap a fetch implementation so it only talks to trusted HTTPS MEGA hosts,
 * rejects redirects, forwards abort signals, and times out API /cs calls.
 * @param {{ fetchImpl?: typeof fetch, apiTimeoutMs?: number }} [options]
 */
export function createGuardedFetch(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('A fetch implementation is required');
  }
  const apiTimeoutMs = options.apiTimeoutMs ?? 10_000;

  return async function guardedFetch(input, init = {}) {
    let url;
    try {
      url = input instanceof URL ? new URL(input.href) : new URL(String(input));
    } catch {
      throw guardError('GUARD_BLOCKED', 'Blocked upstream URL');
    }
    if (!isTrustedMegaUrl(url)) {
      throw guardError('GUARD_BLOCKED', 'Blocked upstream URL');
    }

    const requestInit = { ...init, redirect: 'manual' };
    if (url.pathname === '/cs' && apiTimeoutMs > 0) {
      const timeoutSignal = AbortSignal.timeout(apiTimeoutMs);
      requestInit.signal = init.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal;
    }

    const response = await fetchImpl(url.href, requestInit);
    const status = response && typeof response.status === 'number' ? response.status : 0;
    if (status >= 300 && status < 400) {
      try {
        await response.body?.cancel?.();
      } catch {
        // ignore cancel failures
      }
      throw guardError('GUARD_REDIRECT', 'Blocked upstream redirect');
    }
    return response;
  };
}

/**
 * Create the production MEGA API client with the guarded fetch and gateway.
 */
export function createMegaApi(options = {}) {
  const api = new API(options.keepalive ?? false, {
    fetch: createGuardedFetch(options),
    gateway: options.gateway ?? 'https://g.api.mega.co.nz/',
  });
  // megajs emits 'error' on its EventEmitter for background keepalive work.
  api.on('error', () => {});
  return api;
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

function timeoutError() {
  return new AppError(504, 'UPSTREAM_TIMEOUT', 'MEGA did not respond in time.');
}

function rateLimitedError(error, fallback = 60) {
  let hint = error && error.timeLimit;
  if (hint === undefined || hint === null) {
    const msg = error && typeof error.message === 'string' ? error.message : '';
    const m = /Bandwidth limit reached:\s*(\d+)/i.exec(msg);
    if (m) hint = m[1];
  }
  return new AppError(
    429,
    'RATE_LIMITED',
    'MEGA is temporarily limiting downloads. Please try again later.',
    { retryAfter: clampRetryAfter(hint, fallback) }
  );
}

/**
 * Map any upstream failure to a safe AppError. Never preserves raw messages.
 * @param {unknown} error
 * @returns {AppError}
 */
export function mapMegaError(error) {
  if (error instanceof AppError) return error;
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
    return new AppError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached.');
  }

  if (/Bandwidth limit reached/i.test(msg) || /MEGA returned a 509 status code/i.test(msg)) {
    return rateLimitedError(err, 60);
  }

  const httpMatch = /MEGA returned a (\d+) status code/i.exec(msg);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    if (status === 429) return rateLimitedError(err, 60);
    if (status === 503) {
      return new AppError(503, 'UPSTREAM_UNAVAILABLE', 'MEGA is temporarily unavailable. Please try again shortly.', {
        retryAfter: clampRetryAfter(err.timeLimit, 5),
      });
    }
    if (status === 504) return timeoutError();
    return new AppError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
  }

  // megajs turns non-2xx API responses into Error("Server returned error: <statusText>").
  const apiStatus = /^Server returned error:\s*(.*)$/i.exec(msg.trim());
  if (apiStatus) {
    const statusText = apiStatus[1].toLowerCase();
    if (/too many requests|rate limit/.test(statusText)) return rateLimitedError(err, 60);
    if (/service unavailable/.test(statusText)) {
      return new AppError(503, 'UPSTREAM_UNAVAILABLE', 'MEGA is temporarily unavailable. Please try again shortly.', {
        retryAfter: clampRetryAfter(err.timeLimit, 5),
      });
    }
    if (/gateway time-?out/.test(statusText)) return timeoutError();
    return new AppError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
  }

  const megaMatch = /\b(E[A-Z0-9]+)\s*\(-?\d+\)/.exec(msg);
  const megaCode = megaMatch ? megaMatch[1] : null;

  if (megaCode) {
    switch (megaCode) {
      case 'ENOENT':
        return new AppError(404, 'NOT_FOUND', 'MEGA could not find this file or folder.');
      case 'EBLOCKED':
      case 'EACCESS':
        return new AppError(403, 'FORBIDDEN', 'MEGA denied access to this file or folder.');
      case 'ERATELIMIT':
      case 'EOVERQUOTA':
      case 'EGOINGOVERQUOTA':
      case 'ESHAREROVERQUOTA':
        return rateLimitedError(err, 60);
      case 'EAGAIN':
      case 'ETEMPUNAVAIL':
        return new AppError(503, 'UPSTREAM_UNAVAILABLE', 'MEGA is temporarily unavailable. Please try again shortly.', {
          retryAfter: clampRetryAfter(err.timeLimit, 5),
        });
      case 'ETOOMANY':
      case 'ETOOMANYCONNECTIONS':
        return new AppError(429, 'UPSTREAM_BUSY', 'MEGA is busy right now. Please try again shortly.', {
          retryAfter: clampRetryAfter(err.timeLimit, 30),
        });
      case 'EKEY':
        return invalidKey();
      default:
        return new AppError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
    }
  }

  if (/Attributes could not be decrypted|Wrong key length|MAC verification failed|key isn't defined/i.test(msg)) {
    return invalidKey();
  }
  if (/Invalid URL|Invalid argument/i.test(msg)) {
    return invalidLink();
  }
  if (/Node \(file or folder\) not found in folder/i.test(msg)) {
    return new AppError(404, 'NOT_FOUND', 'That file was not found in the folder.');
  }
  if (/Can't download: folder download/i.test(msg)) {
    return invalidLink();
  }

  return new AppError(502, 'UPSTREAM_ERROR', 'MEGA could not be reached or returned an unexpected response.');
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

function withTimeout(promise, ms, makeError) {
  if (!(ms > 0)) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(makeError()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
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

function validFileKey(node) {
  return Buffer.isBuffer(node.key) && node.key.length === 32;
}

function resolveDirectNode(node) {
  const name = safeDisplayName(node.name, '');
  const media = name ? describeMedia(name) : null;
  if (!media || !media.playable) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA', 'This file is not a video format that can be played in the browser.');
  }
  const size = nodeSize(node);
  if (size === null) {
    throw new AppError(502, 'UPSTREAM_ERROR', 'MEGA returned an invalid file.');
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
  return new AppError(413, 'FOLDER_TOO_LARGE', 'This folder is too large or too deeply nested to list.');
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
    throw new AppError(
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

/**
 * Resolve a MEGA link into file or folder metadata with API-bound File objects.
 * @param {string} url
 * @param {{ api: API, timeoutMs?: number }} options
 */
export async function resolveMegaLink(url, options = {}) {
  const { api } = options;
  if (!api) throw new TypeError('resolveMegaLink requires an api');
  const timeoutMs = options.timeoutMs ?? 30_000;
  const canonical = normalizeMegaLink(url);

  let root;
  try {
    root = File.fromURL(canonical, { api });
  } catch {
    throw invalidLink();
  }

  const expectedKeyLength = root.directory ? 16 : 32;
  if (!root.key || root.key.length !== expectedKeyLength) throw invalidKey();

  const pending = root.loadAttributes();
  // Keep a catch on the underlying promise even if we time out first.
  pending.catch(() => {});

  let resolved;
  try {
    resolved = await withTimeout(pending, timeoutMs, () =>
      new AppError(504, 'UPSTREAM_TIMEOUT', 'MEGA did not respond in time.')
    );
  } catch (error) {
    throw mapMegaError(error);
  }

  const node = resolved || root;
  if (root !== node) assignApiRecursively(root, api);
  assignApiRecursively(node, api);

  if (node.directory) {
    return resolveFolderNode(node);
  }
  return resolveDirectNode(node);
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(chunk);
}

/**
 * Build headers for a 200 or 206 media response.
 */
export function buildMediaHeaders({ size, partial, start, end, mime, name }) {
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': mime,
    'Content-Disposition': contentDisposition(name),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (partial) {
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = String(end - start + 1);
  } else {
    headers['Content-Length'] = String(size);
  }
  return headers;
}

function writeResponseChunk(res, buf) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
      resolve(ok);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
    const ok = res.write(buf);
    if (ok) done(true);
  });
}

/**
 * Stream a resolved file (or byte range) to an HTTP response. Headers are
 * deferred until the first decrypted chunk arrives (bounded by
 * firstByteTimeoutMs). Once committed, every awaited chunk read and response
 * write is bounded by stallTimeoutMs and the client-close signal; a stall
 * stops the upstream and destroys the response so the client sees a failed
 * transfer instead of hanging. Throws AppError when a failure occurs before
 * the response is committed; after commit, errors destroy the response.
 * Always resolves after cleanup.
 *
 * @param {{
 *   res: import('node:http').ServerResponse,
 *   file: File,
 *   size: number,
 *   range: { kind: 'full' } | { kind: 'partial', start: number, end: number },
 *   mime: string,
 *   name: string,
 *   forceHttps?: boolean,
 *   firstByteTimeoutMs?: number,
 *   stallTimeoutMs?: number,
 *   largeStreamThreshold?: number,
 * }} options
 */
export async function streamFileResponse(options) {
  const {
    res,
    file,
    size,
    range,
    mime,
    name,
    forceHttps = true,
    firstByteTimeoutMs = 30_000,
    stallTimeoutMs = 30_000,
    largeStreamThreshold = LARGE_STREAM_THRESHOLD,
  } = options;
  const stallMs = Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 ? stallTimeoutMs : 30_000;

  const partial = range.kind === 'partial';
  const needStart = partial ? range.start : 0;
  const needEnd = partial ? range.end : size - 1;
  const expected = needEnd - needStart + 1;

  if (!(expected > 0) || size <= 0) {
    throw new AppError(502, 'UPSTREAM_ERROR', 'MEGA returned an invalid file.');
  }

  // megajs aligns the ciphertext start down to a 16-byte block. We start there
  // ourselves and skip the prefix, which gives us the decrypt stream directly
  // (no internal StreamSkip wrapper) and exact limiter control.
  const alignedStart = needStart - (needStart % 16);
  const prefixSkip = needStart - alignedStart;

  let upstreamEndOpt;
  if (needEnd < size - 1) {
    let upEnd = needEnd;
    if (upEnd === 0) upEnd = Math.min(1, size - 1);
    if (upEnd < size - 1) upstreamEndOpt = upEnd;
  }
  const verifyMode = alignedStart === 0 && upstreamEndOpt === undefined;

  let stream = null;
  let iterator = null;
  let stopped = false;
  let clientClosed = false;
  let completed = false;
  let firstByteTimer = null;
  const retryTimers = new Set();
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const closeController = new AbortController();
  const closeSignal = closeController.signal;
  const markClosed = () => {
    if (!closeSignal.aborted) closeController.abort();
    resolveClosed();
  };

  // Race one awaited upstream read or response write against the stall timer
  // and the client-close signal. The losing promise's settlement is always
  // consumed (both handlers are attached), so nothing goes unhandled.
  const awaitWithStall = (promise) => {
    if (clientClosed || res.destroyed) {
      promise.then(() => {}, () => {});
      return Promise.resolve({ kind: 'closed' });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const onClosed = () => finish({ kind: 'closed' });
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        closeSignal.removeEventListener('abort', onClosed);
        resolve(outcome);
      };
      timer = setTimeout(() => finish({ kind: 'stall' }), stallMs);
      timer.unref?.();
      closeSignal.addEventListener('abort', onClosed, { once: true });
      promise.then(
        (value) => finish({ kind: 'ok', value }),
        (error) => finish({ kind: 'error', error })
      );
      if (closeSignal.aborted) finish({ kind: 'closed' });
    });
  };

  const stopStream = () => {
    if (!stream) return;
    // End before destroying: a destroyed pumpify still returns true from
    // write(), which would let megajs's multi-connection loop keep fetching
    // chunks after we stop. After end(), writes return false so it waits for
    // a drain that never comes and only in-flight chunks finish.
    try {
      stream.end();
    } catch {
      // ignore
    }
    try {
      stream.destroy();
    } catch {
      // ignore
    }
  };

  const stopUpstream = () => {
    stopped = true;
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
    stopStream();
  };

  const onResClose = () => {
    if (completed || res.writableEnded) return;
    clientClosed = true;
    stopUpstream();
    markClosed();
  };
  const onResError = () => {
    if (completed) return;
    clientClosed = true;
    stopUpstream();
    markClosed();
  };
  res.once('close', onResClose);
  res.once('error', onResError);

  const cleanup = () => {
    if (firstByteTimer) {
      clearTimeout(firstByteTimer);
      firstByteTimer = null;
    }
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
    res.off('close', onResClose);
    res.off('error', onResError);
    stopStream();
  };

  const handleRetries = (tries, error, cb) => {
    if (stopped || clientClosed || completed) {
      cb(error);
      return;
    }
    if (tries > MAX_DOWNLOAD_RETRIES) {
      cb(error);
      return;
    }
    const delay = 200 * tries;
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      if (stopped || clientClosed || completed) cb(error);
      else cb(null);
    }, delay);
    timer.unref?.();
    retryTimers.add(timer);
  };

  const downloadOptions = {
    start: alignedStart,
    forceHttps,
    handleRetries,
  };
  if (upstreamEndOpt !== undefined) downloadOptions.end = upstreamEndOpt;

  // Always use megajs's multi-connection path. Its single-connection path
  // aborts an internal fetch on stream close and leaves the body-reader
  // promise unhandled. With maxConnections 2, files smaller than one chunk
  // still issue only a single fetch, and stopUpstream() ends the stream first
  // so no further chunks are requested after cancellation.
  downloadOptions.maxConnections = 2;
  if (expected > largeStreamThreshold) {
    downloadOptions.initialChunkSize = 256 * 1024;
    downloadOptions.chunkSizeIncrement = 256 * 1024;
    downloadOptions.maxChunkSize = 1024 * 1024;
  }

  try {
    stream = file.download(downloadOptions);
  } catch (error) {
    cleanup();
    throw mapMegaError(error);
  }
  // Persistent no-op error listener contains late multi-connection errors.
  stream.on('error', () => {});
  iterator = stream[Symbol.asyncIterator]();

  let firstChunk;
  try {
    const firstNext = iterator.next();
    const timed = new Promise((resolve) => {
      firstByteTimer = setTimeout(() => resolve({ kind: 'timeout' }), firstByteTimeoutMs);
    });
    const result = await Promise.race([
      firstNext.then(
        (value) => ({ kind: 'next', value }),
        (error) => ({ kind: 'error', error })
      ),
      timed,
      closed.then(() => ({ kind: 'closed' })),
    ]);
    if (firstByteTimer) {
      clearTimeout(firstByteTimer);
      firstByteTimer = null;
    }

    if (result.kind === 'closed') {
      stopUpstream();
      cleanup();
      return;
    }
    if (result.kind === 'timeout') {
      stopUpstream();
      throw new AppError(504, 'UPSTREAM_TIMEOUT', 'MEGA did not send video data in time.');
    }
    if (result.kind === 'error') {
      stopUpstream();
      throw mapMegaError(result.error);
    }
    if (result.value.done) {
      stopUpstream();
      throw new AppError(502, 'UPSTREAM_ERROR', 'MEGA returned no data for this file.');
    }
    firstChunk = toBuffer(result.value.value);
    if (firstChunk.length === 0) {
      stopUpstream();
      throw new AppError(502, 'UPSTREAM_ERROR', 'MEGA returned no data for this file.');
    }
  } catch (error) {
    cleanup();
    if (error instanceof AppError) throw error;
    throw mapMegaError(error);
  }

  // Commit headers only after the first decrypted chunk arrived.
  const headers = buildMediaHeaders({
    size,
    partial,
    start: needStart,
    end: needEnd,
    mime,
    name,
  });
  res.writeHead(partial ? 206 : 200, headers);

  let written = 0;
  let skipped = 0;
  let current = firstChunk;
  let heldTail = null;

  const extract = (chunk) => {
    let offset = 0;
    if (skipped < prefixSkip) {
      const skip = Math.min(prefixSkip - skipped, chunk.length);
      skipped += skip;
      offset += skip;
    }
    if (offset >= chunk.length) return null;
    const remaining = expected - written;
    if (remaining <= 0) return null;
    const take = Math.min(remaining, chunk.length - offset);
    written += take;
    return chunk.subarray(offset, offset + take);
  };

  const abortCommitted = () => {
    // Headers are already committed: abort the response so the client sees a
    // truncated/failed transfer rather than corrupted data.
    stopUpstream();
    cleanup();
    try {
      res.destroy();
    } catch {
      // ignore
    }
    // Nothing is logged here; the caller's error mapping never sees raw text.
  };

  try {
    while (true) {
      if (clientClosed || res.destroyed) break;

      const piece = extract(current);
      if (piece && piece.length > 0) {
        // In full-verification mode megajs only discovers a MAC mismatch when
        // the stream ends. Hold back the final byte until verification passes
        // so a tampered file aborts the response instead of completing it.
        let out = piece;
        if (verifyMode && written >= expected && heldTail === null) {
          heldTail = piece.subarray(piece.length - 1);
          out = piece.subarray(0, piece.length - 1);
        }
        if (out.length > 0) {
          const outcome = await awaitWithStall(writeResponseChunk(res, out));
          if (outcome.kind === 'stall') {
            abortCommitted();
            return;
          }
          if (outcome.kind === 'closed' || (outcome.kind === 'ok' && !outcome.value)) {
            clientClosed = true;
            stopUpstream();
            break;
          }
          if (outcome.kind === 'error') throw outcome.error;
        }
      }

      // We already delivered every requested byte. Stop reading (unless we
      // are letting a full-file download finish so megajs can verify the MAC).
      if (written >= expected && !verifyMode) {
        stopUpstream();
        break;
      }

      const nextOutcome = await awaitWithStall(iterator.next());
      if (nextOutcome.kind === 'stall') {
        abortCommitted();
        return;
      }
      if (nextOutcome.kind === 'closed') {
        clientClosed = true;
        break;
      }
      if (nextOutcome.kind === 'error') throw nextOutcome.error;
      const next = nextOutcome.value;
      if (clientClosed || res.destroyed) break;
      if (next.done) {
        if (written < expected) {
          throw new Error('Upstream stream ended before requested range completed');
        }
        break;
      }
      current = toBuffer(next.value);
    }

    if (clientClosed || res.destroyed) {
      cleanup();
      return;
    }
    if (written !== expected) {
      throw new Error('Upstream stream ended before requested range completed');
    }

    if (heldTail && heldTail.length > 0) {
      const tailOutcome = await awaitWithStall(writeResponseChunk(res, heldTail));
      if (tailOutcome.kind === 'stall') {
        abortCommitted();
        return;
      }
      if (tailOutcome.kind === 'error') throw tailOutcome.error;
      if (tailOutcome.kind === 'closed' || (tailOutcome.kind === 'ok' && !tailOutcome.value)) {
        cleanup();
        return;
      }
    }

    completed = true;
    cleanup();
    res.end();
  } catch {
    abortCommitted();
  }
}
