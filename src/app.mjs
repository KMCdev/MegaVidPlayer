// Loopback HTTP application: link opening, token media streaming and a small
// explicit allowlist of static assets. No framework, no disk writes, no CORS.

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from './errors.mjs';
import { parseRange } from './range.mjs';
import { TokenStore, isValidToken } from './tokens.mjs';
import {
  buildMediaHeaders,
  createMegaApi,
  mapMegaError,
  resolveMegaLink,
  streamFileResponse,
} from './mega.mjs';

const DEFAULT_PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_BODY_BYTES = 16 * 1024;
const MAX_URL_LENGTH = 4096;

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8', html: true }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/favicon.svg', { file: 'favicon.svg', type: 'image/svg+xml' }],
  [
    '/vendor/plyr/plyr.min.js',
    { file: 'vendor/plyr/plyr.min.js', type: 'text/javascript; charset=utf-8' },
  ],
  ['/vendor/plyr/plyr.css', { file: 'vendor/plyr/plyr.css', type: 'text/css; charset=utf-8' }],
  ['/vendor/plyr/plyr.svg', { file: 'vendor/plyr/plyr.svg', type: 'image/svg+xml' }],
  ['/vendor/plyr/blank.mp4', { file: 'vendor/plyr/blank.mp4', type: 'video/mp4' }],
  [
    '/vendor/videojs/video.min.js',
    { file: 'vendor/videojs/video.min.js', type: 'text/javascript; charset=utf-8' },
  ],
  [
    '/vendor/videojs/video-js.min.css',
    { file: 'vendor/videojs/video-js.min.css', type: 'text/css; charset=utf-8' },
  ],
  [
    '/vendor/artplayer/artplayer.js',
    { file: 'vendor/artplayer/artplayer.js', type: 'text/javascript; charset=utf-8' },
  ],
]);

function applySecurityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, payload, options = {}) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload));
  applySecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  if (options.headers) {
    for (const [name, value] of Object.entries(options.headers)) {
      res.setHeader(name, String(value));
    }
  }
  res.writeHead(status);
  const isHead = options.head || res.req?.method === 'HEAD';
  res.end(isHead ? undefined : body);
}

function sendError(res, error, options = {}) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    try {
      res.destroy();
    } catch {
      // ignore
    }
    return;
  }
  let appError = error;
  if (!(error instanceof AppError)) {
    appError = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong.');
  }
  const headers = { ...(options.headers || {}) };
  if (appError.retryAfter !== undefined) {
    headers['Retry-After'] = String(appError.retryAfter);
  }
  sendJson(res, appError.status, appError.toBody(), { ...options, headers });
}

function validateHost(req) {
  const localPort = req.socket.localPort;
  const raw = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  const allowed = [`127.0.0.1:${localPort}`, `localhost:${localPort}`];
  if (localPort === 80) allowed.push('127.0.0.1', 'localhost');
  if (!allowed.includes(raw)) return null;
  return { host: raw, port: localPort, origin: `http://${raw}` };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declaredHeader = req.headers['content-length'];
    if (declaredHeader !== undefined) {
      const declaredStr = String(declaredHeader);
      if (!/^\d+$/.test(declaredStr)) {
        reject(new AppError(400, 'BAD_REQUEST', 'Invalid request body.'));
        return;
      }
      const declared = Number(declaredStr);
      if (!Number.isSafeInteger(declared)) {
        req.resume();
        reject(new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.'));
        return;
      }
      if (declared > limit) {
        req.resume();
        reject(new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.'));
        return;
      }
    }

    const chunks = [];
    let received = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk) => {
      received += chunk.length;
      if (received > limit) {
        chunks.length = 0;
        req.resume();
        fail(new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, received));
    };
    const onError = () => fail(new AppError(400, 'BAD_REQUEST', 'Could not read the request body.'));
    const onAborted = () => fail(new AppError(400, 'BAD_REQUEST', 'The request was aborted.'));

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function sendRangeNotSatisfiable(res, size) {
  if (res.destroyed || res.writableEnded) return;
  applySecurityHeaders(res);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Range', `bytes */${size}`);
  res.setHeader('Content-Length', '0');
  res.writeHead(416);
  res.end();
}

function sendMediaHead(res, entry, range) {
  if (res.destroyed || res.writableEnded) return;
  applySecurityHeaders(res);
  if (range.kind === 'partial') {
    res.writeHead(
      206,
      buildMediaHeaders({
        size: entry.size,
        partial: true,
        start: range.start,
        end: range.end,
        mime: entry.mime,
        name: entry.name,
      })
    );
  } else {
    res.writeHead(
      200,
      buildMediaHeaders({
        size: entry.size,
        partial: false,
        start: 0,
        end: Math.max(0, entry.size - 1),
        mime: entry.mime,
        name: entry.name,
      })
    );
  }
  res.end();
}

function publicItem(item, token) {
  const out = {
    token,
    name: item.name,
    path: item.path,
    size: item.size,
    mime: item.mime,
    playable: item.playable,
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

/**
 * Create the MegaVidPlayer HTTP server (not listening).
 *
 * @param {{
 *   api?: import('megajs').API,
 *   publicDir?: string,
 *   idleTtlMs?: number,
 *   absoluteTtlMs?: number,
 *   maxActivePerToken?: number,
 *   maxActiveGlobal?: number,
 *   cleanupIntervalMs?: number,
 *   now?: () => number,
 *   timeoutMs?: number,
 *   firstByteTimeoutMs?: number,
 *   stallTimeoutMs?: number,
 *   forceHttps?: boolean,
 *   logger?: { error?: (message: string) => void },
 * }} [options]
 */
export function createApp(options = {}) {
  const publicDir = options.publicDir ?? DEFAULT_PUBLIC_DIR;
  const api = options.api ?? createMegaApi();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const firstByteTimeoutMs = options.firstByteTimeoutMs ?? 30_000;
  const stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
  const forceHttps = options.forceHttps ?? true;
  const logger = options.logger;

  const tokenStore = new TokenStore({
    idleTtlMs: options.idleTtlMs,
    absoluteTtlMs: options.absoluteTtlMs,
    maxActivePerToken: options.maxActivePerToken,
    maxActiveGlobal: options.maxActiveGlobal,
    cleanupIntervalMs: options.cleanupIntervalMs,
    now: options.now,
  });

  async function handleOpen(req, res, hostInfo) {
    if (req.method !== 'POST') {
      sendError(res, new AppError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.'), {
        head: req.method === 'HEAD',
        headers: { Allow: 'POST' },
      });
      return;
    }

    const origin = req.headers.origin;
    if (typeof origin !== 'string' || origin !== hostInfo.origin) {
      sendError(
        res,
        new AppError(403, 'FORBIDDEN', 'Only same-origin requests from this local app are allowed.')
      );
      return;
    }

    const contentType = req.headers['content-type'];
    const mediaType =
      typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase() : '';
    if (mediaType !== 'application/json') {
      sendError(
        res,
        new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.')
      );
      return;
    }

    const body = await readBody(req, MAX_BODY_BYTES);
    let parsed;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      sendError(res, new AppError(400, 'INVALID_JSON', 'Request body must be valid JSON.'));
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendError(res, new AppError(400, 'INVALID_REQUEST', 'Request body must be a JSON object.'));
      return;
    }
    const url = parsed.url;
    if (typeof url !== 'string') {
      sendError(res, new AppError(400, 'INVALID_URL', 'A MEGA link is required.'));
      return;
    }
    if (url.length > MAX_URL_LENGTH) {
      sendError(res, new AppError(400, 'INVALID_URL', 'That MEGA link is too long.'));
      return;
    }

    let responseClosed = false;
    const markResponseClosed = () => {
      responseClosed = true;
    };
    res.once('close', markResponseClosed);
    const clientGone = () => responseClosed || res.destroyed || res.writableEnded;

    let resolved;
    try {
      resolved = await resolveMegaLink(url, { api, timeoutMs });
    } catch (error) {
      res.off('close', markResponseClosed);
      if (clientGone()) return;
      if (error instanceof AppError) sendError(res, error);
      else sendError(res, mapMegaError(error));
      return;
    }
    res.off('close', markResponseClosed);
    if (clientGone()) return;

    if (resolved.kind === 'file') {
      const item = resolved.item;
      const token = tokenStore.create({
        file: item.file,
        name: item.name,
        path: item.path,
        size: item.size,
        mime: item.mime,
      });
      sendJson(res, 200, { kind: 'file', item: publicItem(item, token) });
      return;
    }

    const items = resolved.items.map((item) => {
      if (!item.playable || !item.file) return publicFolderItem(item, null);
      const token = tokenStore.create({
        file: item.file,
        name: item.name,
        path: item.path,
        size: item.size,
        mime: item.mime,
      });
      return publicFolderItem(item, token);
    });
    sendJson(res, 200, {
      kind: 'folder',
      folder: { name: resolved.folder.name },
      items,
      total: items.length,
    });
  }

  async function handleMedia(req, res, token) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, new AppError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.'), {
        headers: { Allow: 'GET, HEAD' },
      });
      return;
    }
    if (!isValidToken(token)) {
      sendError(res, new AppError(404, 'NOT_FOUND', 'This media link is not available.'));
      return;
    }

    const acquired = tokenStore.acquire(token);
    if (!acquired.ok) {
      if (acquired.reason === 'not_found') {
        sendError(res, new AppError(404, 'NOT_FOUND', 'This media link is not available.'));
        return;
      }
      sendError(
        res,
        new AppError(429, 'TOO_MANY_STREAMS', 'Too many simultaneous streams. Please try again shortly.', {
          retryAfter: 1,
        })
      );
      return;
    }

    const entry = acquired.entry;
    const isHead = req.method === 'HEAD';
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      tokenStore.release(token);
    };

    try {
      const range = parseRange(req.headers.range, entry.size);
      if (range.kind === 'unsatisfiable') {
        sendRangeNotSatisfiable(res, entry.size);
        return;
      }

      if (isHead) {
        sendMediaHead(res, entry, range);
        return;
      }

      if (entry.size === 0) {
        applySecurityHeaders(res);
        res.writeHead(
          200,
          buildMediaHeaders({
            size: 0,
            partial: false,
            start: 0,
            end: -1,
            mime: entry.mime,
            name: entry.name,
          })
        );
        res.end();
        return;
      }

      const effectiveRange = range.kind === 'partial' ? range : { kind: 'full' };
      applySecurityHeaders(res);
      try {
        await streamFileResponse({
          res,
          file: entry.file,
          size: entry.size,
          range: effectiveRange,
          mime: entry.mime,
          name: entry.name,
          forceHttps,
          firstByteTimeoutMs,
          stallTimeoutMs,
        });
      } catch (error) {
        const appError = error instanceof AppError ? error : mapMegaError(error);
        sendError(res, appError);
      }
    } finally {
      release();
    }
  }

  async function handleStatic(req, res, pathname, spec) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, new AppError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.'), {
        headers: { Allow: 'GET, HEAD' },
      });
      return;
    }
    let data;
    try {
      data = await fs.readFile(path.join(publicDir, spec.file));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        sendError(res, new AppError(404, 'NOT_FOUND', 'Not found.'), {
          head: req.method === 'HEAD',
        });
        return;
      }
      logger?.error?.('static_read_failed');
      sendError(res, new AppError(500, 'INTERNAL_ERROR', 'Something went wrong.'), {
        head: req.method === 'HEAD',
      });
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    applySecurityHeaders(res);
    res.setHeader('Content-Type', spec.type);
    res.setHeader('Content-Length', String(data.length));
    res.writeHead(200);
    if (req.method === 'HEAD') res.end();
    else res.end(data);
  }

  async function handleRequest(req, res) {
    const hostInfo = validateHost(req);
    if (!hostInfo) {
      sendError(res, new AppError(403, 'FORBIDDEN', 'Invalid Host header.'), {
        head: req.method === 'HEAD',
      });
      return;
    }

    const rawUrl = typeof req.url === 'string' ? req.url : '';
    if (!rawUrl.startsWith('/') || rawUrl.includes('#')) {
      sendError(res, new AppError(404, 'NOT_FOUND', 'Not found.'), {
        head: req.method === 'HEAD',
      });
      return;
    }
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);

    if (pathname === '/api/open') {
      await handleOpen(req, res, hostInfo);
      return;
    }

    if (pathname === '/media' || pathname.startsWith('/media/')) {
      const token = pathname.startsWith('/media/') ? pathname.slice('/media/'.length) : '';
      await handleMedia(req, res, token);
      return;
    }

    const staticSpec = STATIC_FILES.get(pathname);
    if (staticSpec) {
      await handleStatic(req, res, pathname, staticSpec);
      return;
    }

    sendError(res, new AppError(404, 'NOT_FOUND', 'Not found.'), {
      head: req.method === 'HEAD',
    });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      try {
        sendError(res, error, { head: req.method === 'HEAD' });
      } catch {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      }
    });
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;
  server.timeout = 0;

  server.tokenStore = tokenStore;
  server.megaApi = api;

  server.on('close', () => {
    tokenStore.close();
  });

  return server;
}
