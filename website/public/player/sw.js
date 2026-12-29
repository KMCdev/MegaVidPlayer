'use strict';

// Hosted MegaVidPlayer Service Worker: serves /player/media/<token> from MEGA's
// CDN by fetching aligned byte ranges and decrypting AES-128-CTR in memory.
// Descriptors arrive from the page via postMessage; a restarted worker asks
// connected pages for them before failing the request.

const WINDOW_BYTES = 1048576; // 1 MiB progressive windows (multiple of 16)
const DECRYPT_CHUNK = 262144; // 256 KiB (multiple of 16)
const STALL_TIMEOUT_MS = 30_000;
const FIRST_BYTE_TIMEOUT_MS = 30_000;
const ASK_TIMEOUT_MS = 1500;

const MEDIA_PATH_RE = /^\/player\/media\/([A-Za-z0-9_-]{1,128})$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,128}$/;
const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;
const CDN_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+userstorage\.mega\.(?:co\.nz|nz)$/i;
const MIME_RE = /^video\/[A-Za-z0-9.+-]{1,100}$/;

const RATE_LIMITED_MESSAGE = 'MEGA is temporarily limiting downloads. Please try again later.';
const UPSTREAM_UNAVAILABLE_MESSAGE = 'MEGA is temporarily unavailable. Please try again shortly.';
const STREAM_TIMEOUT_MESSAGE = 'MEGA did not send video data in time.';
const UPSTREAM_ERROR_MESSAGE = 'MEGA could not be reached or returned an unexpected response.';
const NO_DATA_MESSAGE = 'MEGA returned no data for this file.';

// token -> { cdnUrl, keyHex, size, mime, name, keyPromise?, nonce? }
const streams = new Map();

// ---------------------------------------------------------------------------
// Descriptor validation and registration
// ---------------------------------------------------------------------------

function normalizeCdnUrl(value) {
  if (typeof value !== 'string') return null;
  const candidate = value.trim();
  if (!candidate || candidate.length > 4096) return null;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port !== '') {
    return null;
  }
  if (!CDN_HOST_RE.test(parsed.hostname)) return null;
  return parsed.href;
}

function normalizeDescriptor(desc) {
  if (!desc || typeof desc !== 'object' || Array.isArray(desc)) return null;
  const cdnUrl = normalizeCdnUrl(desc.cdnUrl);
  if (!cdnUrl) return null;
  if (typeof desc.keyHex !== 'string' || !KEY_HEX_RE.test(desc.keyHex)) return null;
  if (typeof desc.size !== 'number' || !Number.isSafeInteger(desc.size) || desc.size < 0) return null;
  if (typeof desc.mime !== 'string' || !MIME_RE.test(desc.mime)) return null;
  let name = 'video';
  if (typeof desc.name === 'string') {
    const cleaned = desc.name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    const points = Array.from(cleaned);
    if (points.length > 0) name = points.length > 512 ? points.slice(0, 512).join('') : cleaned;
  }
  return {
    cdnUrl,
    keyHex: desc.keyHex.toLowerCase(),
    size: desc.size,
    mime: desc.mime,
    name,
  };
}

function registerStream(token, desc) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return false;
  const normalized = normalizeDescriptor(desc);
  if (!normalized) return false;
  streams.set(token, normalized);
  return true;
}

async function askClientsForDescriptor(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  let clients = [];
  try {
    clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  } catch {
    return null;
  }
  if (!clients || clients.length === 0) return null;

  return new Promise((resolve) => {
    let settled = false;
    let remaining = clients.length;
    const finish = (desc) => {
      if (settled) return;
      settled = true;
      resolve(desc);
    };

    for (const client of clients) {
      let done = false;
      let timer = null;
      const channel = new MessageChannel();
      const settle = (value) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try {
          channel.port1.close();
        } catch {
          // ignore
        }
        if (value && !settled) {
          const normalized = normalizeDescriptor(value);
          if (normalized) {
            streams.set(token, normalized);
            finish(normalized);
            return;
          }
        }
        remaining -= 1;
        if (remaining === 0) finish(null);
      };
      channel.port1.onmessage = (event) => {
        const data = event.data;
        settle(data && data.ok === true && data.desc ? data.desc : null);
      };
      timer = setTimeout(() => settle(null), ASK_TIMEOUT_MS);
      try {
        client.postMessage({ type: 'mvp-ask-stream', token }, [channel.port2]);
      } catch {
        settle(null);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Errors and client notifications
// ---------------------------------------------------------------------------

function createStreamError(status, code, message, retryAfter) {
  const error = new Error(message);
  error.name = 'StreamError';
  error.status = status;
  error.code = code;
  if (retryAfter !== undefined) error.retryAfter = retryAfter;
  return error;
}

function upstreamStatusError(status) {
  if (status === 509 || status === 429) {
    return createStreamError(429, 'RATE_LIMITED', RATE_LIMITED_MESSAGE, 60);
  }
  if (status === 503) {
    return createStreamError(503, 'UPSTREAM_UNAVAILABLE', UPSTREAM_UNAVAILABLE_MESSAGE, 5);
  }
  if (status === 504) {
    return createStreamError(504, 'UPSTREAM_TIMEOUT', STREAM_TIMEOUT_MESSAGE);
  }
  return createStreamError(502, 'UPSTREAM_ERROR', UPSTREAM_ERROR_MESSAGE);
}

function mapStreamError(error) {
  if (error && error.name === 'StreamError') return error;
  if (error && error.name === 'TimeoutError') {
    return createStreamError(504, 'UPSTREAM_TIMEOUT', STREAM_TIMEOUT_MESSAGE);
  }
  return createStreamError(502, 'UPSTREAM_ERROR', UPSTREAM_ERROR_MESSAGE);
}

function errorBody(code, message, retryAfter) {
  const error = { code, message };
  if (retryAfter !== undefined) error.retryAfter = retryAfter;
  return JSON.stringify({ error });
}

function errorResponse(status, code, message, retryAfter, extraHeaders) {
  const body = errorBody(code, message, retryAfter);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(new TextEncoder().encode(body).length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (retryAfter !== undefined) headers['Retry-After'] = String(retryAfter);
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) headers[key] = value;
  }
  return new Response(body, { status, headers });
}

function streamErrorResponse(error, extraHeaders) {
  const mapped = mapStreamError(error);
  return errorResponse(mapped.status, mapped.code, mapped.message, mapped.retryAfter, extraHeaders);
}

function notifyStreamError(token, error) {
  const mapped = mapStreamError(error);
  const payload = {
    type: 'mvp-stream-error',
    token,
    status: mapped.status,
    code: mapped.code,
    message: mapped.message,
  };
  if (mapped.retryAfter !== undefined) payload.retryAfter = mapped.retryAfter;
  self.clients
    .matchAll({ includeUncontrolled: true, type: 'window' })
    .then((clients) => {
      for (const client of clients) {
        try {
          client.postMessage(payload);
        } catch {
          // ignore
        }
      }
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Range parsing (verbatim port of src/range.mjs)
// ---------------------------------------------------------------------------

const HUGE_DIGITS = 40;
const HUGE = 10n ** BigInt(HUGE_DIGITS);

function parseDigits(s) {
  if (!/^[0-9]+$/.test(s)) return null;
  const stripped = s.replace(/^0+(?=\d)/, '');
  if (stripped.length > HUGE_DIGITS) return HUGE;
  return BigInt(stripped);
}

function parseRange(header, size) {
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new RangeError('size must be a non-negative safe integer');
  }
  if (header === undefined || header === null) return { kind: 'full' };
  if (typeof header !== 'string') return { kind: 'ignore' };
  const value = header.trim();
  if (value === '') return { kind: 'full' };

  const unit = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*=\s*(.*)$/.exec(value);
  if (!unit) return { kind: 'ignore' };
  if (unit[1].toLowerCase() !== 'bytes') return { kind: 'ignore' };
  const spec = unit[2].trim();
  if (spec === '') return { kind: 'ignore' };
  if (spec.includes(',')) return { kind: 'ignore' };

  const m = /^([0-9]*)-([0-9]*)$/.exec(spec);
  if (!m) return { kind: 'ignore' };
  const startStr = m[1];
  const endStr = m[2];
  if (startStr === '' && endStr === '') return { kind: 'ignore' };

  const total = BigInt(size);
  if (total === 0n) return { kind: 'unsatisfiable' };

  if (startStr === '') {
    // suffix-byte-range-spec: bytes=-suffix
    const suffix = parseDigits(endStr);
    if (suffix === null) return { kind: 'ignore' };
    if (suffix === 0n) return { kind: 'unsatisfiable' };
    const start = suffix >= total ? 0n : total - suffix;
    return toPartial(start, total - 1n);
  }

  const start = parseDigits(startStr);
  if (start === null) return { kind: 'ignore' };
  if (start >= total) return { kind: 'unsatisfiable' };

  if (endStr === '') {
    // open-ended: bytes=start-
    return toPartial(start, total - 1n);
  }

  const rawEnd = parseDigits(endStr);
  if (rawEnd === null) return { kind: 'ignore' };
  if (rawEnd < start) return { kind: 'unsatisfiable' };
  const end = rawEnd >= total ? total - 1n : rawEnd;
  return toPartial(start, end);
}

function toPartial(start, end) {
  return { kind: 'partial', start: Number(start), end: Number(end) };
}

function isOpenEndedRange(header) {
  if (typeof header !== 'string') return false;
  const unit = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*=\s*(.*)$/.exec(header.trim());
  if (!unit || unit[1].toLowerCase() !== 'bytes') return false;
  return /^[0-9]+-$/.test(unit[2].trim());
}

// ---------------------------------------------------------------------------
// AES-CTR decryption and upstream streaming
// ---------------------------------------------------------------------------

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function makeCounter(nonce, blockIndex) {
  const counter = new Uint8Array(16);
  counter.set(nonce, 0);
  let x = BigInt(blockIndex);
  for (let i = 15; i >= 8 && x > 0n; i -= 1) {
    counter[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return counter;
}

function getKeyMaterial(entry) {
  if (!entry.keyPromise) {
    const key = hexToBytes(entry.keyHex);
    const aes = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) aes[i] = key[i] ^ key[16 + i];
    entry.nonce = key.slice(16, 24);
    entry.keyPromise = crypto.subtle.importKey('raw', aes, { name: 'AES-CTR' }, false, ['decrypt']);
    entry.keyPromise.catch(() => {
      entry.keyPromise = null;
    });
  }
  return entry.keyPromise.then((key) => ({ key, nonce: entry.nonce }));
}

async function* decryptedWindow(entry, keyMaterial, start, end, signal) {
  const alignedStart = Math.floor(start / 16) * 16;
  let skip = start - alignedStart;
  let blockIndex = BigInt(alignedStart / 16);
  let remaining = end - start + 1;

  let response;
  try {
    response = await fetch(entry.cdnUrl, {
      method: 'GET',
      headers: { Range: `bytes=${alignedStart}-${end}` },
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw createStreamError(502, 'UPSTREAM_ERROR', UPSTREAM_ERROR_MESSAGE);
  }

  if (response.status !== 206) {
    try {
      if (response.body) await response.body.cancel();
    } catch {
      // ignore
    }
    throw upstreamStatusError(response.status);
  }
  if (!response.body) throw createStreamError(502, 'UPSTREAM_ERROR', NO_DATA_MESSAGE);

  const reader = response.body.getReader();
  let finished = false;
  try {
    let carry = new Uint8Array(0);
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.length === 0) continue;

      let chunk;
      if (carry.length === 0) {
        chunk = value;
      } else {
        chunk = new Uint8Array(carry.length + value.length);
        chunk.set(carry, 0);
        chunk.set(value, carry.length);
        carry = new Uint8Array(0);
      }

      let offset = 0;
      while (remaining > 0 && chunk.length - offset >= 16) {
        let take = Math.min(DECRYPT_CHUNK, chunk.length - offset);
        take -= take % 16;
        if (take <= 0) break;
        const plain = new Uint8Array(
          await crypto.subtle.decrypt(
            { name: 'AES-CTR', counter: makeCounter(keyMaterial.nonce, blockIndex), length: 64 },
            keyMaterial.key,
            chunk.subarray(offset, offset + take)
          )
        );
        blockIndex += BigInt(take / 16);
        offset += take;

        let out = plain;
        if (skip > 0) {
          const drop = Math.min(skip, out.length);
          skip -= drop;
          out = out.subarray(drop);
        }
        if (out.length > remaining) out = out.subarray(0, remaining);
        if (out.length > 0) {
          remaining -= out.length;
          yield out;
        }
      }

      if (remaining <= 0) break;
      carry = offset < chunk.length ? chunk.slice(offset) : new Uint8Array(0);
    }

    if (remaining > 0 && carry.length > 0) {
      // Trailing partial block (file size or range end not a multiple of 16).
      const padded = new Uint8Array(16);
      padded.set(carry.subarray(0, Math.min(carry.length, 16)));
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-CTR', counter: makeCounter(keyMaterial.nonce, blockIndex), length: 64 },
          keyMaterial.key,
          padded
        )
      );
      let out = plain.subarray(0, carry.length);
      if (skip > 0) {
        const drop = Math.min(skip, out.length);
        skip -= drop;
        out = out.subarray(drop);
      }
      if (out.length > remaining) out = out.subarray(0, remaining);
      if (out.length > 0) {
        remaining -= out.length;
        yield out;
      }
    }

    if (remaining > 0) {
      throw createStreamError(502, 'UPSTREAM_ERROR', 'MEGA returned less data than expected.');
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
}

async function* decryptedRange(entry, start, end, signal) {
  let keyMaterial;
  try {
    keyMaterial = await getKeyMaterial(entry);
  } catch {
    throw createStreamError(502, 'UPSTREAM_ERROR', UPSTREAM_ERROR_MESSAGE);
  }
  let windowStart = start;
  while (windowStart <= end) {
    const windowEnd = Math.min(end, windowStart + WINDOW_BYTES - 1);
    yield* decryptedWindow(entry, keyMaterial, windowStart, windowEnd, signal);
    windowStart = windowEnd + 1;
  }
}

function withSwTimeout(promise, ms, onTimeout, makeTimeoutError) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout();
      } catch {
        // ignore
      }
      reject(makeTimeoutError());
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
// Media request handling
// ---------------------------------------------------------------------------

async function handleMediaRequest(event, token) {
  const req = event.request;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', undefined, {
      Allow: 'GET, HEAD',
    });
  }

  let entry = streams.get(token);
  if (!entry) {
    entry = await askClientsForDescriptor(token);
  }
  if (!entry) {
    return errorResponse(404, 'NOT_FOUND', 'This media link is not available.');
  }

  const baseHeaders = {
    'Accept-Ranges': 'bytes',
    'Content-Type': entry.mime,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  const rangeHeader = req.headers.get('range');
  let range;
  try {
    range = parseRange(rangeHeader, entry.size);
  } catch {
    return errorResponse(502, 'UPSTREAM_ERROR', 'MEGA returned an invalid file.');
  }

  if (range.kind === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'Content-Range': `bytes */${entry.size}`, 'Content-Length': '0' },
    });
  }

  const partial = range.kind === 'partial';
  let start = partial ? range.start : 0;
  let end = partial ? range.end : Math.max(0, entry.size - 1);

  // Open-ended byte ranges get bounded 206 windows so playback starts promptly
  // and memory stays flat; the media element asks for the next range after each.
  if (partial && isOpenEndedRange(rangeHeader) && end - start + 1 > WINDOW_BYTES) {
    end = start + WINDOW_BYTES - 1;
  }

  const headers = { ...baseHeaders };
  const status = partial ? 206 : 200;
  if (partial) {
    headers['Content-Range'] = `bytes ${start}-${end}/${entry.size}`;
    headers['Content-Length'] = String(end - start + 1);
  } else {
    headers['Content-Length'] = String(entry.size);
  }

  if (req.method === 'HEAD') {
    return new Response(null, { status, headers });
  }

  if (entry.size === 0) {
    return new Response(null, { status: 200, headers });
  }

  const abort = new AbortController();
  const iterator = decryptedRange(entry, start, end, abort.signal)[Symbol.asyncIterator]();
  const timeoutError = () => createStreamError(504, 'UPSTREAM_TIMEOUT', STREAM_TIMEOUT_MESSAGE);

  let first;
  try {
    first = await withSwTimeout(
      iterator.next(),
      FIRST_BYTE_TIMEOUT_MS,
      () => abort.abort(),
      timeoutError
    );
  } catch (error) {
    abort.abort();
    const mapped = mapStreamError(error);
    notifyStreamError(token, mapped);
    try {
      await iterator.return({ done: true, value: undefined });
    } catch {
      // ignore
    }
    return errorResponse(mapped.status, mapped.code, mapped.message, mapped.retryAfter);
  }

  if (first.done || !first.value || first.value.length === 0) {
    abort.abort();
    const mapped = createStreamError(502, 'UPSTREAM_ERROR', NO_DATA_MESSAGE);
    notifyStreamError(token, mapped);
    return errorResponse(mapped.status, mapped.code, mapped.message);
  }

  let cancelled = false;
  let closed = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(first.value);
    },
    async pull(controller) {
      let next;
      try {
        next = await withSwTimeout(
          iterator.next(),
          STALL_TIMEOUT_MS,
          () => abort.abort(),
          timeoutError
        );
      } catch (error) {
        if (cancelled) return;
        abort.abort();
        const mapped = mapStreamError(error);
        notifyStreamError(token, mapped);
        closed = true;
        try {
          controller.error(new Error(mapped.message));
        } catch {
          // ignore
        }
        return;
      }
      if (cancelled) return;
      if (next.done) {
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore
        }
        return;
      }
      if (next.value && next.value.length > 0) controller.enqueue(next.value);
    },
    cancel() {
      cancelled = true;
      abort.abort();
      if (!closed) {
        try {
          iterator.return({ done: true, value: undefined });
        } catch {
          // ignore
        }
      }
    },
  });

  return new Response(body, { status, headers });
}

// ---------------------------------------------------------------------------
// Lifecycle and message wiring
// ---------------------------------------------------------------------------

self.addEventListener('install', () => {
  // Deliberately no skipWaiting(): a new worker takes over on the next page load.
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type !== 'mvp-register') return;
  const port = event.ports && event.ports[0];
  const ok = registerStream(data.token, data.desc);
  if (port) {
    try {
      port.postMessage({ ok });
    } catch {
      // ignore
    }
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  const match = MEDIA_PATH_RE.exec(url.pathname);
  if (!match) return;
  const token = match[1];
  event.respondWith(handleMediaRequest(event, token));
});
