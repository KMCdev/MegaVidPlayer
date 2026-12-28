import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFakeMega } from './fake-mega.mjs';
import { createApp } from '../src/app.mjs';
import { createMegaApi } from '../src/mega.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  assert.ok(predicate(), `condition not met within ${timeoutMs}ms`);
}

function rawRequest(port, options = {}) {
  const {
    method = 'GET',
    path: reqPath = '/',
    headers = {},
    body,
    chunked = false,
    timeoutMs = 10000,
  } = options;
  return new Promise((resolve, reject) => {
    const finalHeaders = { ...headers };
    let payload;
    if (body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
      if (
        !chunked &&
        finalHeaders['Content-Length'] === undefined &&
        finalHeaders['content-length'] === undefined
      ) {
        finalHeaders['Content-Length'] = String(payload.length);
      }
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers: finalHeaders, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timeout: ${method} ${reqPath}`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function parseJson(res) {
  return JSON.parse(res.body.toString('utf8'));
}

function postOpen(port, body, options = {}) {
  const { headers = {}, chunked = false } = options;
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return rawRequest(port, {
    method: 'POST',
    path: '/api/open',
    headers: {
      Origin: `http://127.0.0.1:${port}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: payload,
    chunked,
    timeoutMs: options.timeoutMs ?? 10000,
  });
}

function assertSecurityHeaders(res) {
  assert.equal(res.headers['content-security-policy'], CSP);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.headers['access-control-allow-credentials'], undefined);
}

function assertSafeError(res, status, code, options = {}) {
  const { retryAfter, forbidden = [] } = options;
  assert.equal(res.status, status);
  const body = parseJson(res);
  assert.ok(body.error && typeof body.error === 'object');
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, 'string');
  assert.ok(body.error.message.length > 0);
  if (retryAfter !== undefined) {
    assert.equal(body.error.retryAfter, retryAfter);
    assert.equal(res.headers['retry-after'], String(retryAfter));
  }
  const text = res.body.toString('utf8');
  for (const needle of forbidden) {
    if (!needle) continue;
    assert.equal(text.includes(needle), false, `error body leaked ${needle}`);
  }
  assert.equal(text.includes('    at '), false, 'error body leaked a stack trace');
  assert.equal(text.toLowerCase().includes('megajs'), false);
  assertSecurityHeaders(res);
  return body;
}

async function startStack(options = {}) {
  const fake = await createFakeMega();
  const app = createApp({
    api: fake.createApi(),
    forceHttps: false,
    timeoutMs: 2000,
    firstByteTimeoutMs: 2000,
    ...(options.appOptions || {}),
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      app.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      app.off('error', onError);
      resolve();
    };
    app.once('error', onError);
    app.once('listening', onListening);
    app.listen(0, '127.0.0.1');
  });
  const port = app.address().port;
  return {
    fake,
    app,
    port,
    async close() {
      if (typeof app.closeIdleConnections === 'function') app.closeIdleConnections();
      await new Promise((resolve) => app.close(() => resolve()));
      await fake.close();
    },
  };
}

// Read a media response to completion, abort or error so tests can assert on
// the client-visible outcome of mid-stream failures.
function mediaOutcomeRequest(port, reqPath, headers = {}, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const chunks = [];
    let res = null;
    let req = null;
    let settled = false;
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: res ? res.statusCode : 0,
        headers: res ? res.headers : {},
        body: Buffer.concat(chunks),
        complete: Boolean(res && res.complete),
        aborted: Boolean(extra.aborted),
        errored: Boolean(extra.errored),
        errorCode: extra.errorCode ?? null,
      });
    };
    const timer = setTimeout(() => {
      try {
        res?.destroy();
      } catch {
        // ignore
      }
      try {
        req?.destroy();
      } catch {
        // ignore
      }
      finish({ aborted: true, errorCode: 'CLIENT_TIMEOUT' });
    }, timeoutMs);
    timer.unref?.();
    req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: reqPath, headers, agent: false },
      (response) => {
        res = response;
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => finish());
        res.on('aborted', () => finish({ aborted: true }));
        res.on('error', (error) => finish({ errored: true, errorCode: error?.code ?? null }));
        res.on('close', () => finish({ aborted: !res.complete }));
      }
    );
    req.on('error', (error) => {
      finish({ aborted: res !== null, errored: res === null, errorCode: error?.code ?? null });
    });
    req.end();
  });
}

// A fetch implementation for the real guarded HTTPS pipeline: the guarded
// fetch only ever sees trusted HTTPS MEGA URLs, and this test double routes
// them to the local fake while rewriting the fake's download URLs to the
// production CDN hostname. Any other URL is recorded and rejected.
function createRewritingFetch(fake) {
  const fakeOrigin = fake.baseUrl;
  const cdnOrigin = 'https://s1.userstorage.mega.co.nz';
  const seen = [];
  async function fetchImpl(input, init) {
    const url = new URL(String(input));
    seen.push(url.href);
    if (url.origin === 'https://g.api.mega.co.nz' && url.pathname === '/cs') {
      const local = await fetch(`${fakeOrigin}/cs${url.search}`, init);
      const text = await local.text();
      if (local.status !== 200) {
        return new Response(text, {
          status: local.status,
          statusText: local.statusText,
          headers: { 'content-type': 'application/json' },
        });
      }
      const parsed = JSON.parse(text);
      for (const entry of parsed) {
        if (
          entry &&
          typeof entry === 'object' &&
          typeof entry.g === 'string' &&
          entry.g.startsWith(`${fakeOrigin}/dl/`)
        ) {
          entry.g = `${cdnOrigin}/dl/${entry.g.slice(`${fakeOrigin}/dl/`.length)}`;
        }
      }
      return new Response(JSON.stringify(parsed), {
        status: 200,
        statusText: local.statusText,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.origin === cdnOrigin && url.pathname.startsWith('/dl/')) {
      return fetch(`${fakeOrigin}${url.pathname}${url.search}`, init);
    }
    throw new Error(`unexpected host ${url.host}`);
  }
  return { fetchImpl, seen };
}

// ---------------------------------------------------------------------------
// Direct files, ranges, HEAD, empty files
// ---------------------------------------------------------------------------

test('direct file: open, full download, ranges, 416 and multi-range fallback', async () => {
  const ctx = await startStack();
  try {
    const data = crypto.randomBytes(100_000);
    const file = await ctx.fake.addFile({ name: 'Clip Test.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    assert.equal(open.status, 200);
    assertSecurityHeaders(open);
    const openJson = parseJson(open);
    assert.equal(openJson.kind, 'file');
    const item = openJson.item;
    assert.deepEqual(Object.keys(item).sort(), [
      'mime',
      'name',
      'path',
      'playable',
      'size',
      'token',
    ]);
    assert.match(item.token, TOKEN_RE);
    assert.equal(item.name, 'Clip Test.mp4');
    assert.equal(item.path, 'Clip Test.mp4');
    assert.equal(item.size, data.length);
    assert.equal(item.mime, 'video/mp4');
    assert.equal(item.playable, true);

    const token = item.token;
    const mediaPath = `/media/${token}`;
    const disposition =
      "inline; filename=\"Clip Test.mp4\"; filename*=UTF-8''Clip%20Test.mp4";

    const full = await rawRequest(ctx.port, { path: mediaPath });
    assert.equal(full.status, 200);
    assert.equal(full.body.length, data.length);
    assert.ok(full.body.equals(data));
    assert.equal(full.headers['content-type'], 'video/mp4');
    assert.equal(full.headers['content-length'], String(data.length));
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.equal(full.headers['content-range'], undefined);
    assert.equal(full.headers['content-disposition'], disposition);
    assertSecurityHeaders(full);

    const rangeCases = [
      ['bytes=0-0', 0, 0],
      ['bytes=17-100', 17, 100],
      ['bytes=15-32', 15, 32],
      ['bytes=-100', 99_900, 99_999],
      ['bytes=-1', 99_999, 99_999],
      ['bytes=50000-', 50_000, 99_999],
      ['bytes=99999-', 99_999, 99_999],
      ['bytes=0-99999', 0, 99_999],
      ['bytes=0-999999999999', 0, 99_999],
    ];
    for (const [header, start, end] of rangeCases) {
      const res = await rawRequest(ctx.port, { path: mediaPath, headers: { Range: header } });
      assert.equal(res.status, 206, header);
      assert.ok(res.body.equals(data.subarray(start, end + 1)), header);
      assert.equal(res.headers['content-range'], `bytes ${start}-${end}/${data.length}`, header);
      assert.equal(res.headers['content-length'], String(end - start + 1), header);
      assert.equal(res.headers['content-type'], 'video/mp4', header);
      assert.equal(res.headers['accept-ranges'], 'bytes', header);
      assert.equal(res.headers['content-disposition'], disposition, header);
      assertSecurityHeaders(res);
    }

    for (const header of [
      'bytes=100000-',
      'bytes=100000-200000',
      'bytes=200000-100000',
      'bytes=50-49',
      'bytes=-0',
      'bytes=999999999999999999999999-',
    ]) {
      const res = await rawRequest(ctx.port, { path: mediaPath, headers: { Range: header } });
      assert.equal(res.status, 416, header);
      assert.equal(res.headers['content-range'], `bytes */${data.length}`, header);
      assert.equal(res.headers['content-length'], '0', header);
      assert.equal(res.body.length, 0, header);
      assertSecurityHeaders(res);
    }

    for (const header of [
      'bytes=0-1,5-6',
      'bytes=0-1, 5-6',
      'items=0-1',
      'bytes=abc',
      'bytes=',
      'bytes=-',
      'bytes=0-1,',
    ]) {
      const res = await rawRequest(ctx.port, { path: mediaPath, headers: { Range: header } });
      assert.equal(res.status, 200, header);
      assert.ok(res.body.equals(data), header);
      assert.equal(res.headers['content-length'], String(data.length), header);
      assert.equal(res.headers['content-range'], undefined, header);
    }

    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('HEAD media mirrors GET status and headers without contacting MEGA', async () => {
  const ctx = await startStack();
  try {
    const data = crypto.randomBytes(50_000);
    const file = await ctx.fake.addFile({ name: 'head.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    const token = parseJson(open).item.token;
    const mediaPath = `/media/${token}`;
    ctx.fake.requestLog.length = 0;

    const full = await rawRequest(ctx.port, { method: 'HEAD', path: mediaPath });
    assert.equal(full.status, 200);
    assert.equal(full.body.length, 0);
    assert.equal(full.headers['content-length'], String(data.length));
    assert.equal(full.headers['content-type'], 'video/mp4');
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.equal(full.headers['content-range'], undefined);
    assertSecurityHeaders(full);

    const partial = await rawRequest(ctx.port, {
      method: 'HEAD',
      path: mediaPath,
      headers: { Range: 'bytes=10-19' },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.body.length, 0);
    assert.equal(partial.headers['content-range'], `bytes 10-19/${data.length}`);
    assert.equal(partial.headers['content-length'], '10');
    assertSecurityHeaders(partial);

    const suffix = await rawRequest(ctx.port, {
      method: 'HEAD',
      path: mediaPath,
      headers: { Range: 'bytes=-5' },
    });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers['content-range'], `bytes 49995-49999/${data.length}`);
    assert.equal(suffix.headers['content-length'], '5');
    assert.equal(suffix.body.length, 0);

    const unsatisfiable = await rawRequest(ctx.port, {
      method: 'HEAD',
      path: mediaPath,
      headers: { Range: 'bytes=50000-' },
    });
    assert.equal(unsatisfiable.status, 416);
    assert.equal(unsatisfiable.headers['content-range'], `bytes */${data.length}`);
    assert.equal(unsatisfiable.headers['content-length'], '0');
    assert.equal(unsatisfiable.body.length, 0);
    assertSecurityHeaders(unsatisfiable);

    const ignored = await rawRequest(ctx.port, {
      method: 'HEAD',
      path: mediaPath,
      headers: { Range: 'bytes=0-1,2-3' },
    });
    assert.equal(ignored.status, 200);
    assert.equal(ignored.headers['content-length'], String(data.length));
    assert.equal(ignored.body.length, 0);

    assert.equal(ctx.fake.requestLog.length, 0, 'HEAD must not request anything from MEGA');
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('empty file: GET, HEAD, ranges and malformed Range never touch upstream', async () => {
  const ctx = await startStack();
  try {
    const file = await ctx.fake.addFile({ name: 'empty.mp4', data: Buffer.alloc(0) });
    const open = await postOpen(ctx.port, { url: file.link });
    assert.equal(open.status, 200);
    const item = parseJson(open).item;
    assert.equal(item.size, 0);
    const mediaPath = `/media/${item.token}`;
    ctx.fake.requestLog.length = 0;

    const full = await rawRequest(ctx.port, { path: mediaPath });
    assert.equal(full.status, 200);
    assert.equal(full.headers['content-length'], '0');
    assert.equal(full.headers['content-type'], 'video/mp4');
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.equal(full.body.length, 0);
    assertSecurityHeaders(full);

    for (const header of ['bytes=0-0', 'bytes=0-', 'bytes=-1', 'bytes=1-2']) {
      const res = await rawRequest(ctx.port, { path: mediaPath, headers: { Range: header } });
      assert.equal(res.status, 416, header);
      assert.equal(res.headers['content-range'], 'bytes */0', header);
      assert.equal(res.body.length, 0, header);
      assertSecurityHeaders(res);
    }

    for (const header of ['garbage', 'bytes=0-1,2-3']) {
      const res = await rawRequest(ctx.port, { path: mediaPath, headers: { Range: header } });
      assert.equal(res.status, 200, header);
      assert.equal(res.headers['content-length'], '0', header);
      assert.equal(res.body.length, 0, header);
    }

    const headFull = await rawRequest(ctx.port, { method: 'HEAD', path: mediaPath });
    assert.equal(headFull.status, 200);
    assert.equal(headFull.headers['content-length'], '0');
    assert.equal(headFull.body.length, 0);

    const headBad = await rawRequest(ctx.port, {
      method: 'HEAD',
      path: mediaPath,
      headers: { Range: 'bytes=0-0' },
    });
    assert.equal(headBad.status, 416);
    assert.equal(headBad.headers['content-range'], 'bytes */0');
    assert.equal(headBad.body.length, 0);

    assert.equal(ctx.fake.requestLog.length, 0, 'empty file must not touch upstream');
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('large file uses multiple upstream connections and exact byte limiter', async () => {
  const ctx = await startStack();
  try {
    const data = Buffer.allocUnsafe(1_400_000);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + 7) & 0xff;
    const file = await ctx.fake.addFile({ name: 'big.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    const token = parseJson(open).item.token;
    const mediaPath = `/media/${token}`;

    ctx.fake.requestLog.length = 0;
    const full = await rawRequest(ctx.port, { path: mediaPath, timeoutMs: 15000 });
    assert.equal(full.status, 200);
    assert.equal(full.body.length, data.length);
    assert.ok(full.body.equals(data));
    const fullDownloads = ctx.fake.requestLog.filter((entry) => entry.kind === 'download');
    assert.ok(fullDownloads.length >= 2, `expected multiple downloads, got ${fullDownloads.length}`);
    assert.equal(fullDownloads[0].start, 0);
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    ctx.fake.requestLog.length = 0;
    const start = 100_003;
    const end = 1_250_000;
    const partial = await rawRequest(ctx.port, {
      path: mediaPath,
      headers: { Range: `bytes=${start}-${end}` },
      timeoutMs: 15000,
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers['content-range'], `bytes ${start}-${end}/${data.length}`);
    assert.equal(partial.headers['content-length'], String(end - start + 1));
    assert.ok(partial.body.equals(data.subarray(start, end + 1)));
    const partialDownloads = ctx.fake.requestLog.filter((entry) => entry.kind === 'download');
    assert.ok(partialDownloads.length >= 2);
    assert.equal(partialDownloads[0].start, start - (start % 16));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

test('upstream resolution errors map to safe status codes and Retry-After', async () => {
  const ctx = await startStack();
  try {
    const wrongFile = await ctx.fake.addFile({ name: 'wrong.mp4', data: Buffer.from('secret-data') });
    const wrongKey = crypto.randomBytes(32).toString('base64url');
    const wrongUrl = `https://mega.nz/file/${wrongFile.handle}#${wrongKey}`;
    assertSafeError(await postOpen(ctx.port, { url: wrongUrl }), 400, 'INVALID_KEY', {
      forbidden: [wrongFile.handle, wrongKey, 'secret-data', 'mega.nz', 'secret-data'],
    });

    const missingFile = await ctx.fake.addFile({ name: 'missing.mp4', data: Buffer.from('gone') });
    ctx.fake.removeFile(missingFile.handle);
    assertSafeError(await postOpen(ctx.port, { url: missingFile.link }), 404, 'NOT_FOUND', {
      forbidden: [missingFile.handle, missingFile.key, 'mega.nz'],
    });

    const blockedFile = await ctx.fake.addFile({ name: 'blocked.mp4', data: Buffer.from('blocked') });
    ctx.fake.setApiError(blockedFile.handle, -16);
    assertSafeError(await postOpen(ctx.port, { url: blockedFile.link }), 403, 'FORBIDDEN', {
      forbidden: [blockedFile.handle, blockedFile.key, 'mega.nz'],
    });

    const accessFile = await ctx.fake.addFile({ name: 'access.mp4', data: Buffer.from('access') });
    ctx.fake.setApiError(accessFile.handle, -11);
    assertSafeError(await postOpen(ctx.port, { url: accessFile.link }), 403, 'FORBIDDEN');

    for (const [megaCode, expectedCode, retryAfter] of [
      [-17, 'RATE_LIMITED', 60],
      [-4, 'RATE_LIMITED', 60],
      [-18, 'UPSTREAM_UNAVAILABLE', 5],
      [-6, 'UPSTREAM_BUSY', 30],
    ]) {
      const file = await ctx.fake.addFile({ name: `err${megaCode}.mp4`, data: Buffer.from('err') });
      ctx.fake.setApiError(file.handle, megaCode);
      const status = expectedCode === 'UPSTREAM_UNAVAILABLE' ? 503 : 429;
      const res = await postOpen(ctx.port, { url: file.link });
      assertSafeError(res, status, expectedCode, {
        retryAfter,
        forbidden: [file.handle, file.key, 'mega.nz'],
      });
    }

    const secretFolder = await ctx.fake.addFolder({
      name: 'Secret Folder',
      children: [{ name: 'hidden.mp4', data: Buffer.from('hidden') }],
    });
    const wrongFolderKey = crypto.randomBytes(16).toString('base64url');
    const wrongFolderUrl = `https://mega.nz/folder/${secretFolder.handle}#${wrongFolderKey}`;
    assertSafeError(await postOpen(ctx.port, { url: wrongFolderUrl }), 400, 'INVALID_KEY', {
      forbidden: [secretFolder.handle, wrongFolderKey, 'hidden.mp4', 'mega.nz'],
    });

    const invalidLinks = [
      ['not a link', 'INVALID_URL'],
      [`http://mega.nz/file/${wrongFile.handle}#${wrongFile.key}`, 'INVALID_URL'],
      ['https://example.com/file/AbCd#whatever', 'INVALID_URL'],
      ['https://mega.nz/#P!AbCd1234!secretkey', 'PASSWORD_UNSUPPORTED'],
      ['https://mega.nz/folder/AbCd1234#short', 'INVALID_KEY'],
      ['https://mega.nz/file/AbCd1234#short', 'INVALID_KEY'],
    ];
    const logBefore = ctx.fake.requestLog.length;
    for (const [url, code] of invalidLinks) {
      const res = await postOpen(ctx.port, { url });
      assertSafeError(res, 400, code, {
        forbidden: [url, 'secretkey', 'whatever', 'AbCd1234'],
      });
    }
    assert.equal(ctx.fake.requestLog.length, logBefore, 'invalid links must not reach MEGA');
  } finally {
    await ctx.close();
  }
});

test('download-time 509 maps to 429 Retry-After and leaves the token usable', async () => {
  const ctx = await startStack();
  try {
    const data = crypto.randomBytes(120_000);
    const file = await ctx.fake.addFile({ name: 'quota.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    const token = parseJson(open).item.token;

    ctx.fake.setDownloadBehavior(file.handle, {
      status: 509,
      headers: { 'x-mega-time-left': '45' },
    });
    const res = await rawRequest(ctx.port, { path: `/media/${token}` });
    assertSafeError(res, 429, 'RATE_LIMITED', {
      retryAfter: 45,
      forbidden: [file.handle, token, file.key, 'mega.nz'],
    });
    assert.match(res.headers['content-type'], /^application\/json/);
    assert.equal(res.headers['content-disposition'], undefined);
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    ctx.fake.setDownloadBehavior(file.handle, null);
    const retry = await rawRequest(ctx.port, { path: `/media/${token}` });
    assert.equal(retry.status, 200);
    assert.ok(retry.body.equals(data));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('first-byte timeout returns 504, releases capacity and keeps the server alive', async () => {
  const ctx = await startStack({ appOptions: { firstByteTimeoutMs: 120 } });
  try {
    const data = crypto.randomBytes(50_000);
    const file = await ctx.fake.addFile({ name: 'stall.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    const token = parseJson(open).item.token;

    ctx.fake.setDownloadBehavior(file.handle, { hang: true });
    const started = Date.now();
    const res = await rawRequest(ctx.port, { path: `/media/${token}`, timeoutMs: 5000 });
    const elapsed = Date.now() - started;
    assertSafeError(res, 504, 'UPSTREAM_TIMEOUT', {
      forbidden: [file.handle, token, file.key, 'mega.nz'],
    });
    assert.ok(elapsed >= 100 && elapsed < 3000, `elapsed=${elapsed}`);
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    const home = await rawRequest(ctx.port, { path: '/' });
    assert.equal(home.status, 200);

    ctx.fake.setDownloadBehavior(file.handle, null);
    const retry = await rawRequest(ctx.port, { path: `/media/${token}`, timeoutMs: 5000 });
    assert.equal(retry.status, 200);
    assert.ok(retry.body.equals(data));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Folders and selected links
// ---------------------------------------------------------------------------

test('folder links list nested playable and unplayable videos with working tokens', async () => {
  const ctx = await startStack();
  try {
    const rootBytes = crypto.randomBytes(1234);
    const ep1Bytes = crypto.randomBytes(5000);
    const ep2Bytes = crypto.randomBytes(300);
    const folder = await ctx.fake.addFolder({
      name: 'Series Folder',
      children: [
        { name: 'root.mp4', data: rootBytes },
        { name: 'readme.txt', data: Buffer.from('ignore me') },
        {
          name: 'nested',
          children: [
            { name: 'ep1.webm', data: ep1Bytes },
            { name: 'movie.mkv', data: Buffer.from('mkv-bytes') },
            {
              name: 'deep',
              children: [
                { name: 'ep2.mov', data: ep2Bytes },
                { name: 'song.mp3', data: Buffer.from('mp3') },
              ],
            },
          ],
        },
      ],
    });

    const res = await postOpen(ctx.port, { url: folder.link });
    assert.equal(res.status, 200);
    assertSecurityHeaders(res);
    const json = parseJson(res);
    assert.equal(json.kind, 'folder');
    assert.equal(json.folder.name, 'Series Folder');
    assert.equal(json.total, 4);
    assert.equal(json.items.length, 4);

    const byPath = new Map(json.items.map((item) => [item.path, item]));
    assert.deepEqual([...byPath.keys()].sort(), [
      'nested/deep/ep2.mov',
      'nested/ep1.webm',
      'nested/movie.mkv',
      'root.mp4',
    ]);
    for (const item of json.items) {
      assert.equal(item.path.includes('\\'), false);
      assert.equal(Object.hasOwn(item, 'file'), false);
      assert.equal(Object.hasOwn(item, 'handle'), false);
    }

    const root = byPath.get('root.mp4');
    assert.equal(root.name, 'root.mp4');
    assert.equal(root.playable, true);
    assert.equal(root.mime, 'video/mp4');
    assert.equal(root.size, rootBytes.length);
    assert.match(root.token, TOKEN_RE);
    assert.equal(Object.hasOwn(root, 'warning'), false);
    assert.equal(Object.hasOwn(root, 'reason'), false);

    const ep1 = byPath.get('nested/ep1.webm');
    assert.equal(ep1.name, 'ep1.webm');
    assert.equal(ep1.path, 'nested/ep1.webm');
    assert.equal(ep1.playable, true);
    assert.equal(ep1.mime, 'video/webm');
    assert.equal(ep1.size, ep1Bytes.length);
    assert.match(ep1.token, TOKEN_RE);

    const ep2 = byPath.get('nested/deep/ep2.mov');
    assert.equal(ep2.playable, true);
    assert.equal(ep2.mime, 'video/quicktime');
    assert.match(ep2.warning, /QuickTime/i);
    assert.equal(ep2.size, ep2Bytes.length);
    assert.match(ep2.token, TOKEN_RE);

    const mkv = byPath.get('nested/movie.mkv');
    assert.equal(mkv.playable, false);
    assert.equal(mkv.mime, 'video/x-matroska');
    assert.equal(mkv.size, 9);
    assert.equal(typeof mkv.reason, 'string');
    assert.ok(mkv.reason.length > 5);
    assert.equal(Object.hasOwn(mkv, 'token'), false);

    const text = res.body.toString('utf8');
    assert.equal(text.includes(folder.handle), false);
    assert.equal(text.includes(folder.key), false);

    const rootMedia = await rawRequest(ctx.port, { path: `/media/${root.token}` });
    assert.equal(rootMedia.status, 200);
    assert.ok(rootMedia.body.equals(rootBytes));
    assert.equal(
      rootMedia.headers['content-disposition'],
      "inline; filename=\"root.mp4\"; filename*=UTF-8''root.mp4"
    );

    const ep1Range = await rawRequest(ctx.port, {
      path: `/media/${ep1.token}`,
      headers: { Range: 'bytes=10-109' },
    });
    assert.equal(ep1Range.status, 206);
    assert.equal(ep1Range.headers['content-range'], `bytes 10-109/${ep1Bytes.length}`);
    assert.ok(ep1Range.body.equals(ep1Bytes.subarray(10, 110)));

    const ep2Media = await rawRequest(ctx.port, { path: `/media/${ep2.token}` });
    assert.equal(ep2Media.status, 200);
    assert.ok(ep2Media.body.equals(ep2Bytes));
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    const legacyRes = await postOpen(ctx.port, { url: folder.legacyLink });
    assert.equal(legacyRes.status, 200);
    const legacyJson = parseJson(legacyRes);
    assert.equal(legacyJson.kind, 'folder');
    assert.equal(legacyJson.folder.name, 'Series Folder');
    assert.equal(legacyJson.total, 4);
  } finally {
    await ctx.close();
  }
});

test('folder selected-file links (new and legacy) resolve and stream as files', async () => {
  const ctx = await startStack();
  try {
    const ep1Bytes = crypto.randomBytes(777);
    const folder = await ctx.fake.addFolder({
      name: 'Pick',
      children: [
        {
          name: 'nested',
          children: [
            { name: 'ep1.webm', data: ep1Bytes },
            { name: 'other.mp4', data: Buffer.from('other') },
          ],
        },
      ],
    });
    const selected = folder.selectedLink('nested/ep1.webm');
    for (const [label, url] of [
      ['new', selected.link],
      ['legacy', selected.legacyLink],
    ]) {
      const res = await postOpen(ctx.port, { url });
      assert.equal(res.status, 200, label);
      const json = parseJson(res);
      assert.equal(json.kind, 'file', label);
      assert.equal(json.item.name, 'ep1.webm', label);
      assert.equal(json.item.path, 'ep1.webm', label);
      assert.equal(json.item.size, ep1Bytes.length, label);
      assert.equal(json.item.mime, 'video/webm', label);
      assert.equal(json.item.playable, true, label);
      assert.match(json.item.token, TOKEN_RE, label);
      const media = await rawRequest(ctx.port, { path: `/media/${json.item.token}` });
      assert.equal(media.status, 200, label);
      assert.ok(media.body.equals(ep1Bytes), label);
    }
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('aborted /api/open requests do not mint tokens after metadata resolves', async () => {
  const ctx = await startStack();
  try {
    const file = await ctx.fake.addFile({ name: 'aborted.webm', data: crypto.randomBytes(256) });
    const folder = await ctx.fake.addFolder({
      name: 'Aborted Folder',
      children: [{ name: 'inside.mp4', data: crypto.randomBytes(128) }],
    });

    function startOpenRequest(url) {
      const payload = Buffer.from(JSON.stringify({ url }));
      const req = http.request({
        host: '127.0.0.1',
        port: ctx.port,
        method: 'POST',
        path: '/api/open',
        agent: false,
        headers: {
          Origin: `http://127.0.0.1:${ctx.port}`,
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
        },
      });
      req.on('error', () => {
        // Expected: the client socket is destroyed while /api/open is pending.
      });
      req.end(payload);
      return req;
    }

    for (const { label, url, handle } of [
      { label: 'direct file', url: file.link, handle: file.handle },
      { label: 'folder', url: folder.link, handle: folder.handle },
    ]) {
      const hold = ctx.fake.holdApi(handle);
      const req = startOpenRequest(url);
      await hold.started;
      req.destroy();
      // Let the local server observe the client close before metadata returns.
      await sleep(50);
      hold.release();

      await waitFor(
        () =>
          ctx.fake.requestLog.some(
            (entry) => entry.kind === 'api' && entry.handle === handle && entry.status === 'ok'
          ),
        3000
      );
      await sleep(150);
      assert.equal(ctx.app.tokenStore.size, 0, `${label}: aborted open must not mint tokens`);
      const home = await rawRequest(ctx.port, { path: '/' });
      assert.equal(home.status, 200, `${label}: server should stay responsive`);
    }

    // Normal opens are unaffected after the aborted requests.
    const opened = await postOpen(ctx.port, { url: file.link });
    assert.equal(opened.status, 200);
    const json = parseJson(opened);
    assert.equal(json.kind, 'file');
    assert.match(json.item.token, TOKEN_RE);
    assert.equal(ctx.app.tokenStore.size, 1);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Rejections: unsupported media, empty folders, folder limits
// ---------------------------------------------------------------------------

test('direct non-video links return 415 and folders without videos return 422', async () => {
  const ctx = await startStack();
  try {
    for (const name of ['notes.txt', 'movie.mkv', 'archive.zip']) {
      const file = await ctx.fake.addFile({ name, data: Buffer.from('not a streamable video') });
      const res = await postOpen(ctx.port, { url: file.link });
      assertSafeError(res, 415, 'UNSUPPORTED_MEDIA', {
        forbidden: [file.handle, file.key, name, 'mega.nz'],
      });
    }

    const textOnly = await ctx.fake.addFolder({
      name: 'Docs',
      children: [
        { name: 'readme.txt', data: Buffer.from('hello') },
        { name: 'cover.jpg', data: Buffer.from('jpeg') },
      ],
    });
    assertSafeError(await postOpen(ctx.port, { url: textOnly.link }), 422, 'NO_PLAYABLE_VIDEOS', {
      forbidden: [textOnly.handle, textOnly.key, 'readme.txt', 'cover.jpg', 'mega.nz'],
    });

    const mkvOnly = await ctx.fake.addFolder({
      name: 'MKVs',
      children: [
        { name: 'season', children: [{ name: 'episode.mkv', data: Buffer.from('mkv') }] },
      ],
    });
    assertSafeError(await postOpen(ctx.port, { url: mkvOnly.link }), 422, 'NO_PLAYABLE_VIDEOS', {
      forbidden: [mkvOnly.handle, mkvOnly.key, 'episode.mkv', 'mega.nz'],
    });

    assert.equal(ctx.app.tokenStore.size, 0, 'rejected opens must not create tokens');
  } finally {
    await ctx.close();
  }
});

test('folder limits reject more than 200 videos and nesting beyond depth 12 with 413', async () => {
  const ctx = await startStack();
  try {
    const many = await ctx.fake.addFolder({
      name: 'Too Many',
      children: Array.from({ length: 201 }, (_, i) => ({
        name: `v${i}.mp4`,
        data: Buffer.from([i & 0xff]),
      })),
    });
    assertSafeError(await postOpen(ctx.port, { url: many.link }), 413, 'FOLDER_TOO_LARGE', {
      forbidden: [many.handle, many.key, 'v0.mp4', 'mega.nz'],
    });

    let nested = { name: 'leaf', children: [{ name: 'deep.mp4', data: Buffer.from('deep') }] };
    for (let i = 13; i >= 0; i -= 1) {
      nested = { name: `level${i}`, children: [nested] };
    }
    const deep = await ctx.fake.addFolder({ name: 'Too Deep', children: [nested] });
    assertSafeError(await postOpen(ctx.port, { url: deep.link }), 413, 'FOLDER_TOO_LARGE', {
      forbidden: [deep.handle, deep.key, 'level13', 'deep.mp4', 'mega.nz'],
    });

    assert.equal(ctx.app.tokenStore.size, 0, 'rejected folders must not create tokens');
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Concurrency and client disconnect
// ---------------------------------------------------------------------------

function startRawMediaRequest(port, mediaPath) {
  const req = http.request(
    { host: '127.0.0.1', port, path: mediaPath, method: 'GET', agent: false },
    (res) => {
      res.on('data', () => {});
      res.on('error', () => {});
    }
  );
  req.on('error', () => {});
  req.end();
  return req;
}

test('per-token and global concurrency limits return 429 and release on abort', async () => {
  const ctx = await startStack({
    appOptions: { maxActivePerToken: 1, maxActiveGlobal: 1 },
  });
  try {
    const a = await ctx.fake.addFile({ name: 'a.mp4', data: crypto.randomBytes(4096) });
    const b = await ctx.fake.addFile({ name: 'b.mp4', data: crypto.randomBytes(4096) });
    const tokenA = parseJson(await postOpen(ctx.port, { url: a.link })).item.token;
    const tokenB = parseJson(await postOpen(ctx.port, { url: b.link })).item.token;

    ctx.fake.setDownloadBehavior(a.handle, { hang: true });
    const first = startRawMediaRequest(ctx.port, `/media/${tokenA}`);
    await waitFor(() => ctx.app.tokenStore.activeCount === 1, 3000);

    const limitedSame = await rawRequest(ctx.port, { path: `/media/${tokenA}` });
    assertSafeError(limitedSame, 429, 'TOO_MANY_STREAMS', {
      retryAfter: 1,
      forbidden: [tokenA, a.handle, a.key],
    });
    const limitedOther = await rawRequest(ctx.port, { path: `/media/${tokenB}` });
    assertSafeError(limitedOther, 429, 'TOO_MANY_STREAMS', {
      retryAfter: 1,
      forbidden: [tokenB, b.handle, b.key],
    });

    first.destroy();
    await waitFor(() => ctx.app.tokenStore.activeCount === 0, 3000);

    ctx.fake.setDownloadBehavior(a.handle, null);
    const okB = await rawRequest(ctx.port, { path: `/media/${tokenB}` });
    assert.equal(okB.status, 200);
    assert.equal(okB.body.length, 4096);
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('client disconnect mid-stream releases capacity and stops upstream promptly', async () => {
  const ctx = await startStack({ appOptions: { firstByteTimeoutMs: 5000 } });
  try {
    // Large enough that megajs's in-flight chunks (128K + 256K + 384K for its
    // default ramp) do not cover the whole file, so early stop is observable.
    const data = crypto.randomBytes(950_000);
    const file = await ctx.fake.addFile({ name: 'slow.mp4', data });
    const token = parseJson(await postOpen(ctx.port, { url: file.link })).item.token;

    ctx.fake.setThrottle({ chunkSize: 8192, delayMs: 20 });
    ctx.fake.stats.downloadBytesSent = 0;
    let sawData = false;
    let clientReq;
    await new Promise((resolve, reject) => {
      clientReq = http.request(
        { host: '127.0.0.1', port: ctx.port, path: `/media/${token}`, agent: false },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.once('data', () => {
            sawData = true;
            clientReq.destroy();
            res.destroy();
          });
          res.on('error', () => {});
        }
      );
      clientReq.on('error', () => {});
      clientReq.on('close', resolve);
      clientReq.end();
      setTimeout(() => reject(new Error('client request did not close')), 5000).unref?.();
    });

    assert.equal(sawData, true, 'should receive at least one media chunk before disconnecting');
    await waitFor(() => ctx.app.tokenStore.activeCount === 0, 3000);
    await waitFor(() => ctx.fake.stats.activeDownloads === 0, 5000);
    assert.ok(
      ctx.fake.stats.downloadBytesSent < data.length,
      `upstream should stop early, sent ${ctx.fake.stats.downloadBytesSent} of ${data.length}`
    );

    ctx.fake.setThrottle(null);
    const full = await rawRequest(ctx.port, { path: `/media/${token}`, timeoutMs: 10000 });
    assert.equal(full.status, 200);
    assert.ok(full.body.equals(data));
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    const home = await rawRequest(ctx.port, { path: '/' });
    assert.equal(home.status, 200);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Security: Host allowlist, Origin, JSON validation, body cap
// ---------------------------------------------------------------------------

test('Host allowlist rejects foreign hosts on every route', async () => {
  const ctx = await startStack();
  try {
    const file = await ctx.fake.addFile({ name: 'host.mp4', data: Buffer.from('host-data') });
    const token = parseJson(await postOpen(ctx.port, { url: file.link })).item.token;
    const logCount = ctx.fake.requestLog.length;
    const port = ctx.port;

    const localhostHome = await rawRequest(port, {
      path: '/',
      headers: { Host: `localhost:${port}` },
    });
    assert.equal(localhostHome.status, 200);

    const localhostMedia = await rawRequest(port, {
      path: `/media/${token}`,
      headers: { Host: `localhost:${port}` },
    });
    assert.equal(localhostMedia.status, 200);
    assert.equal(localhostMedia.body.toString(), 'host-data');
    const logAfterAllowed = ctx.fake.requestLog.length;
    assert.ok(logAfterAllowed > logCount, 'allowed media GET should have contacted MEGA');

    const badHosts = [
      'evil.example',
      `evil.example:${port}`,
      `127.0.0.1:${port + 1}`,
      `localhost.evil.example:${port}`,
      `127.0.0.1.evil.example:${port}`,
      `localhost:${port + 1}`,
      '127.0.0.1',
      'localhost',
      '127.0.0.1:0',
      '',
    ];
    for (const host of badHosts) {
      if (host === '') continue; // Node's client cannot send an empty Host header
      for (const reqPath of ['/', `/media/${token}`, '/api/open', '/vendor/plyr/plyr.min.js']) {
        const res = await rawRequest(port, { path: reqPath, headers: { Host: host } });
        assertSafeError(res, 403, 'FORBIDDEN');
      }
    }
    assert.equal(ctx.fake.requestLog.length, logAfterAllowed, 'bad Host requests must not reach MEGA');
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('POST /api/open enforces same-origin, JSON content type and strict body schema', async () => {
  const ctx = await startStack();
  try {
    const file = await ctx.fake.addFile({ name: 'origin.mp4', data: Buffer.from('origin-data') });
    const port = ctx.port;
    const goodOrigin = `http://127.0.0.1:${port}`;
    const linkBody = JSON.stringify({ url: file.link });
    const logCount = ctx.fake.requestLog.length;

    const postJson = (headers, body) =>
      rawRequest(port, {
        method: 'POST',
        path: '/api/open',
        headers: { 'Content-Type': 'application/json', Origin: goodOrigin, ...headers },
        body,
      });

    // Origin failures
    const badOriginHeaders = [
      { Origin: undefined },
      { Origin: 'null' },
      { Origin: `http://localhost:${port}` },
      { Origin: `http://127.0.0.1:${port + 1}` },
      { Origin: `https://127.0.0.1:${port}` },
      { Origin: `${goodOrigin}/` },
      { Origin: `http://127.0.0.1.evil.example:${port}` },
    ];
    for (const override of badOriginHeaders) {
      const headers = { ...override };
      if (headers.Origin === undefined) delete headers.Origin;
      const res = await rawRequest(port, {
        method: 'POST',
        path: '/api/open',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: linkBody,
      });
      assertSafeError(res, 403, 'FORBIDDEN', { forbidden: [file.link, file.key, file.handle] });
    }

    // Same-origin check is tied to the Host header actually used
    const localhostOrigin = `http://localhost:${port}`;
    const mismatched = await rawRequest(port, {
      method: 'POST',
      path: '/api/open',
      headers: {
        Host: `localhost:${port}`,
        Origin: goodOrigin,
        'Content-Type': 'application/json',
      },
      body: linkBody,
    });
    assertSafeError(mismatched, 403, 'FORBIDDEN');

    // Content-Type failures
    for (const contentType of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'application/jsonp']) {
      const headers = { Origin: goodOrigin };
      if (contentType !== undefined) headers['Content-Type'] = contentType;
      const res = await rawRequest(port, {
        method: 'POST',
        path: '/api/open',
        headers,
        body: linkBody,
      });
      assertSafeError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', { forbidden: [file.link, file.key] });
    }

    // Method failures
    const getOpen = await rawRequest(port, {
      path: '/api/open',
      headers: { Origin: goodOrigin },
    });
    assertSafeError(getOpen, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(getOpen.headers.allow, 'POST');
    const deleteOpen = await rawRequest(port, {
      method: 'DELETE',
      path: '/api/open',
      headers: { Origin: goodOrigin },
    });
    assertSafeError(deleteOpen, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(deleteOpen.headers.allow, 'POST');

    // Body/schema failures
    const longUrl = `https://mega.nz/file/${'A'.repeat(4100)}#short`;
    const badBodies = [
      ['{bad', 400, 'INVALID_JSON', '{bad'],
      ['', 400, 'INVALID_JSON', null],
      ['[]', 400, 'INVALID_REQUEST', '[]'],
      ['null', 400, 'INVALID_REQUEST', 'null'],
      ['"text"', 400, 'INVALID_REQUEST', '"text"'],
      ['123', 400, 'INVALID_REQUEST', '123'],
      ['{}', 400, 'INVALID_URL', null],
      [JSON.stringify({ url: 123 }), 400, 'INVALID_URL', null],
      [JSON.stringify({ url: null }), 400, 'INVALID_URL', null],
      [JSON.stringify({ url: ['x'] }), 400, 'INVALID_URL', null],
      [JSON.stringify({ url: longUrl }), 400, 'INVALID_URL', longUrl],
    ];
    for (const [body, status, code, secret] of badBodies) {
      const res = await postJson({}, body);
      assertSafeError(res, status, code, { forbidden: secret ? [secret] : [] });
    }

    assert.equal(
      ctx.fake.requestLog.length,
      logCount,
      'rejected /api/open requests must never contact MEGA'
    );

    // Accepted variants keep working
    const accepted = await postJson({}, linkBody);
    assert.equal(accepted.status, 200);
    assert.equal(parseJson(accepted).kind, 'file');

    const charset = await postJson({ 'Content-Type': 'application/json; charset=utf-8' }, linkBody);
    assert.equal(charset.status, 200);

    const uppercase = await postJson({ 'Content-Type': 'APPLICATION/JSON;charset=UTF-8' }, linkBody);
    assert.equal(uppercase.status, 200);

    const localhostOk = await rawRequest(port, {
      method: 'POST',
      path: '/api/open',
      headers: {
        Host: `localhost:${port}`,
        Origin: localhostOrigin,
        'Content-Type': 'application/json',
      },
      body: linkBody,
    });
    assert.equal(localhostOk.status, 200);
  } finally {
    await ctx.close();
  }
});

test('request body cap: 16 KiB accepted, larger declared or chunked bodies get 413', async () => {
  const ctx = await startStack();
  try {
    const file = await ctx.fake.addFile({ name: 'cap.mp4', data: Buffer.from('cap-data') });
    const port = ctx.port;
    const headers = {
      Origin: `http://127.0.0.1:${port}`,
      'Content-Type': 'application/json',
    };
    const base = JSON.stringify({ url: file.link });

    // Exactly 16 KiB (padded with JSON whitespace) is accepted.
    const exact = base + ' '.repeat(16 * 1024 - Buffer.byteLength(base));
    assert.equal(Buffer.byteLength(exact), 16 * 1024);
    const ok = await rawRequest(port, { method: 'POST', path: '/api/open', headers, body: exact });
    assert.equal(ok.status, 200);
    assert.equal(parseJson(ok).kind, 'file');

    // One byte over, declared via Content-Length.
    const over = JSON.stringify({ url: file.link, pad: 'x'.repeat(17 * 1024) });
    const declared = await rawRequest(port, {
      method: 'POST',
      path: '/api/open',
      headers,
      body: over,
    });
    assertSafeError(declared, 413, 'PAYLOAD_TOO_LARGE', { forbidden: [file.key] });

    // Huge declared Content-Length is rejected from headers alone.
    const hugeDeclared = await rawRequest(port, {
      method: 'POST',
      path: '/api/open',
      headers: { ...headers, 'Content-Length': '99999999' },
      timeoutMs: 3000,
    });
    assertSafeError(hugeDeclared, 413, 'PAYLOAD_TOO_LARGE');

    // Chunked body without Content-Length is capped while streaming.
    const chunked = await rawRequest(port, {
      method: 'POST',
      path: '/api/open',
      headers,
      body: over,
      chunked: true,
    });
    assertSafeError(chunked, 413, 'PAYLOAD_TOO_LARGE', { forbidden: [file.key] });

    // Server still healthy afterwards.
    const home = await rawRequest(port, { path: '/' });
    assert.equal(home.status, 200);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Media token route mechanics and token TTL over HTTP
// ---------------------------------------------------------------------------

test('media route: method handling, malformed tokens and unknown tokens', async () => {
  const ctx = await startStack();
  try {
    const file = await ctx.fake.addFile({ name: 'methods.mp4', data: Buffer.from('methods-data') });
    const token = parseJson(await postOpen(ctx.port, { url: file.link })).item.token;
    const logCount = ctx.fake.requestLog.length;

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const res = await rawRequest(ctx.port, { method, path: `/media/${token}` });
      assertSafeError(res, 405, 'METHOD_NOT_ALLOWED', { forbidden: [token] });
      assert.equal(res.headers.allow, 'GET, HEAD', method);
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    }

    const badPaths = [
      '/media',
      '/media/',
      `/media/${'A'.repeat(42)}`,
      `/media/${'A'.repeat(44)}`,
      `/media/${'A'.repeat(43)}/extra`,
      `/media/${'!'.repeat(43)}`,
      `/media/${'A'.repeat(20)}%2F${'B'.repeat(22)}`,
      `/media/${'%41'.repeat(43)}`,
      `/media/${'A'.repeat(43)}`,
    ];
    for (const reqPath of badPaths) {
      const res = await rawRequest(ctx.port, { path: reqPath });
      assertSafeError(res, 404, 'NOT_FOUND', {
        forbidden: [token, 'A'.repeat(43)],
      });
    }

    assert.equal(ctx.fake.requestLog.length, logCount, 'bad media requests must not contact MEGA');
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    const stillWorks = await rawRequest(ctx.port, { path: `/media/${token}` });
    assert.equal(stillWorks.status, 200);
    assert.equal(stillWorks.body.toString(), 'methods-data');
  } finally {
    await ctx.close();
  }
});

test('tokens expire over HTTP: idle expiry and absolute expiry return 404', async () => {
  const baseTime = 1_000_000;
  let now = baseTime;
  const ctx = await startStack({
    appOptions: {
      now: () => now,
      idleTtlMs: 1000,
      absoluteTtlMs: 5000,
      cleanupIntervalMs: 0,
    },
  });
  try {
    const fileA = await ctx.fake.addFile({ name: 'a.mp4', data: Buffer.from('a-data') });
    const fileB = await ctx.fake.addFile({ name: 'b.mp4', data: Buffer.from('b-data') });
    const tokenA = parseJson(await postOpen(ctx.port, { url: fileA.link })).item.token;
    const tokenB = parseJson(await postOpen(ctx.port, { url: fileB.link })).item.token;

    // Touch only A; B is left untouched.
    now = baseTime + 600;
    assert.equal((await rawRequest(ctx.port, { path: `/media/${tokenA}` })).status, 200);

    // At +1200ms, B has been idle for 1200ms (expired); A for only 600ms.
    now = baseTime + 1200;
    const expiredB = await rawRequest(ctx.port, { path: `/media/${tokenB}` });
    assertSafeError(expiredB, 404, 'NOT_FOUND', { forbidden: [tokenB, fileB.handle, fileB.key] });
    assert.equal((await rawRequest(ctx.port, { path: `/media/${tokenA}` })).status, 200);

    for (const t of [1800, 2400, 3000, 3600, 4200, 4800]) {
      now = baseTime + t;
      const res = await rawRequest(ctx.port, { path: `/media/${tokenA}` });
      assert.equal(res.status, 200, `token A should be alive at +${t}ms`);
    }

    // Past the absolute TTL even though the token was just used.
    now = baseTime + 5100;
    const expiredA = await rawRequest(ctx.port, { path: `/media/${tokenA}` });
    assertSafeError(expiredA, 404, 'NOT_FOUND', { forbidden: [tokenA, fileA.handle, fileA.key] });

    // HEAD does not bypass expiry either.
    const headExpired = await rawRequest(ctx.port, { method: 'HEAD', path: `/media/${tokenA}` });
    assert.equal(headExpired.status, 404);
    assert.equal(headExpired.body.length, 0);
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Static allowlist and security headers
// ---------------------------------------------------------------------------

test('static files: explicit allowlist, no traversal, no license/secret exposure, no CORS', async () => {
  const ctx = await startStack();
  try {
    const allowed = [
      ['/', 'text/html; charset=utf-8', ['megavidplayer']],
      ['/favicon.svg', 'image/svg+xml', ['<svg']],
      ['/vendor/plyr/plyr.min.js', 'text/javascript; charset=utf-8', ['plyr']],
      ['/vendor/plyr/plyr.css', 'text/css; charset=utf-8', ['plyr']],
      ['/vendor/plyr/plyr.svg', 'image/svg+xml', ['<svg']],
      ['/vendor/plyr/blank.mp4', 'video/mp4', ['ftyp']],
      ['/vendor/videojs/video.min.js', 'text/javascript; charset=utf-8', ['videojs']],
      ['/vendor/videojs/video-js.min.css', 'text/css; charset=utf-8', ['data:application/font']],
      ['/vendor/artplayer/artplayer.js', 'text/javascript; charset=utf-8', ['artplayer']],
    ];
    for (const [reqPath, contentType, needles] of allowed) {
      const res = await rawRequest(ctx.port, { path: reqPath });
      assert.equal(res.status, 200, reqPath);
      assert.equal(res.headers['content-type'], contentType, reqPath);
      assert.equal(Number(res.headers['content-length']), res.body.length, reqPath);
      assert.ok(res.body.length > 200, `${reqPath} should not be empty`);
      assertSecurityHeaders(res);
      const text = res.body.toString('utf8').toLowerCase();
      for (const needle of needles) {
        assert.ok(text.includes(needle), `${reqPath} should include ${needle}`);
      }
      const head = await rawRequest(ctx.port, { method: 'HEAD', path: reqPath });
      assert.equal(head.status, 200, reqPath);
      assert.equal(head.headers['content-type'], contentType, reqPath);
      assert.equal(head.headers['content-length'], String(res.body.length), reqPath);
      assert.equal(head.body.length, 0, reqPath);
      assertSecurityHeaders(head);
    }

    // fmt: the first allowed item length check uses bytes; confirm index is small HTML placeholder
    const home = await rawRequest(ctx.port, { path: '/' });
    assert.match(home.headers['content-security-policy'], /default-src 'none'/);
    assert.match(home.headers['content-security-policy'], /frame-ancestors 'none'/);

    const blocked = [
      '/vendor/plyr/LICENSE.md',
      '/vendor/plyr/LICENSE',
      '/vendor/videojs/LICENSE',
      '/vendor/artplayer/LICENSE',
      '/package.json',
      '/package-lock.json',
      '/server.mjs',
      '/src/app.mjs',
      '/THIRD_PARTY_NOTICES.md',
      '/public/index.html',
      '/index.html',
      '/vendor/',
      '/vendor/plyr/',
      '/vendor/../package.json',
      '/vendor/%2e%2e/package.json',
      '/vendor/plyr/../../server.mjs',
      '/..%2fpackage.json',
      '/%2e%2e/package.json',
      '/vendor/plyr/blank.mp4/..%2f..%2fpackage.json',
      '/api',
      '/api/open/extra',
      '/does-not-exist',
    ];
    for (const reqPath of blocked) {
      const res = await rawRequest(ctx.port, { path: reqPath });
      assertSafeError(res, 404, 'NOT_FOUND');
      const text = res.body.toString('utf8');
      assert.equal(text.includes('dependencies'), false, reqPath);
      assert.equal(text.includes('createApp'), false, reqPath);
      assert.equal(text.includes('MIT License'), false, reqPath);
    }

    const headMissing = await rawRequest(ctx.port, { method: 'HEAD', path: '/vendor/plyr/LICENSE.md' });
    assert.equal(headMissing.status, 404);
    assert.equal(headMissing.body.length, 0);
    assertSecurityHeaders(headMissing);

    const postHome = await rawRequest(ctx.port, { method: 'POST', path: '/', body: 'x=1' });
    assertSafeError(postHome, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(postHome.headers.allow, 'GET, HEAD');

    const putAsset = await rawRequest(ctx.port, { method: 'PUT', path: '/vendor/plyr/plyr.min.js' });
    assertSafeError(putAsset, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(putAsset.headers.allow, 'GET, HEAD');

    const encodedTraversal = await rawRequest(ctx.port, { path: '/vendor/plyr/%2e%2e/%2e%2e/package.json' });
    assertSafeError(encodedTraversal, 404, 'NOT_FOUND');
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Tiny files, production HTTPS path, stalls, truncation, tampering, retries
// ---------------------------------------------------------------------------

test('one-byte and two-byte files: full, ranges, suffix, HEAD and 416 over HTTP', async () => {
  const ctx = await startStack();
  try {
    const oneData = Buffer.from([0x41]);
    const twoData = Buffer.from([0x42, 0x43]);
    const one = await ctx.fake.addFile({ name: 'one.mp4', data: oneData });
    const two = await ctx.fake.addFile({ name: 'two.mp4', data: twoData });

    const openOne = await postOpen(ctx.port, { url: one.link });
    assert.equal(openOne.status, 200);
    const oneItem = parseJson(openOne).item;
    assert.equal(oneItem.size, 1);
    assert.match(oneItem.token, TOKEN_RE);
    const openTwo = await postOpen(ctx.port, { url: two.link });
    assert.equal(openTwo.status, 200);
    const twoItem = parseJson(openTwo).item;
    assert.equal(twoItem.size, 2);
    assert.match(twoItem.token, TOKEN_RE);
    const onePath = `/media/${oneItem.token}`;
    const twoPath = `/media/${twoItem.token}`;

    assert.equal(ctx.app.tokenStore.activeCount, 0);
    ctx.fake.requestLog.length = 0;

    const expectMedia = async (reqPath, headers, status, body, extra = {}) => {
      const res = await rawRequest(ctx.port, { path: reqPath, headers });
      assert.equal(res.status, status);
      assert.ok(res.body.equals(body), `body mismatch for ${reqPath} ${JSON.stringify(headers)}`);
      assertSecurityHeaders(res);
      for (const [name, value] of Object.entries(extra.headers || {})) {
        assert.equal(res.headers[name], value);
      }
      return res;
    };

    await expectMedia(onePath, {}, 200, oneData, {
      headers: { 'content-length': '1', 'content-range': undefined },
    });
    await expectMedia(onePath, { Range: 'bytes=0-0' }, 206, oneData, {
      headers: { 'content-length': '1', 'content-range': 'bytes 0-0/1' },
    });
    await expectMedia(onePath, { Range: 'bytes=-1' }, 206, oneData, {
      headers: { 'content-length': '1', 'content-range': 'bytes 0-0/1' },
    });
    await expectMedia(onePath, { Range: 'bytes=0-' }, 206, oneData, {
      headers: { 'content-length': '1', 'content-range': 'bytes 0-0/1' },
    });
    await expectMedia(onePath, { Range: 'bytes=0-5' }, 206, oneData, {
      headers: { 'content-length': '1', 'content-range': 'bytes 0-0/1' },
    });

    await expectMedia(twoPath, {}, 200, twoData, {
      headers: { 'content-length': '2', 'content-range': undefined },
    });
    await expectMedia(twoPath, { Range: 'bytes=0-0' }, 206, twoData.subarray(0, 1), {
      headers: { 'content-length': '1', 'content-range': 'bytes 0-0/2' },
    });
    await expectMedia(twoPath, { Range: 'bytes=1-1' }, 206, twoData.subarray(1, 2), {
      headers: { 'content-length': '1', 'content-range': 'bytes 1-1/2' },
    });
    await expectMedia(twoPath, { Range: 'bytes=1-' }, 206, twoData.subarray(1, 2), {
      headers: { 'content-length': '1', 'content-range': 'bytes 1-1/2' },
    });
    await expectMedia(twoPath, { Range: 'bytes=-2' }, 206, twoData, {
      headers: { 'content-length': '2', 'content-range': 'bytes 0-1/2' },
    });
    await expectMedia(twoPath, { Range: 'bytes=-1' }, 206, twoData.subarray(1, 2), {
      headers: { 'content-length': '1', 'content-range': 'bytes 1-1/2' },
    });
    await expectMedia(twoPath, { Range: 'bytes=0-5' }, 206, twoData, {
      headers: { 'content-length': '2', 'content-range': 'bytes 0-1/2' },
    });

    const unsatOne = await rawRequest(ctx.port, { path: onePath, headers: { Range: 'bytes=1-1' } });
    assert.equal(unsatOne.status, 416);
    assert.equal(unsatOne.headers['content-range'], 'bytes */1');
    assert.equal(unsatOne.body.length, 0);
    assertSecurityHeaders(unsatOne);

    const unsatTwo = await rawRequest(ctx.port, { path: twoPath, headers: { Range: 'bytes=2-' } });
    assert.equal(unsatTwo.status, 416);
    assert.equal(unsatTwo.headers['content-range'], 'bytes */2');

    const unsatZeroSuffix = await rawRequest(ctx.port, { path: twoPath, headers: { Range: 'bytes=-0' } });
    assert.equal(unsatZeroSuffix.status, 416);
    assert.equal(unsatZeroSuffix.headers['content-range'], 'bytes */2');

    const headFull = await rawRequest(ctx.port, { method: 'HEAD', path: onePath });
    assert.equal(headFull.status, 200);
    assert.equal(headFull.headers['content-length'], '1');
    assert.equal(headFull.body.length, 0);
    const headRange = await rawRequest(ctx.port, { method: 'HEAD', path: twoPath, headers: { Range: 'bytes=0-0' } });
    assert.equal(headRange.status, 206);
    assert.equal(headRange.headers['content-length'], '1');
    assert.equal(headRange.headers['content-range'], 'bytes 0-0/2');

    // The end:0 workaround must never produce an inverted upstream range.
    const downloads = ctx.fake.requestLog.filter((entry) => entry.kind === 'download');
    assert.ok(downloads.length > 0, 'expected upstream download requests');
    for (const entry of downloads) {
      assert.equal(entry.status, 200);
      assert.ok(entry.start <= entry.end, `inverted upstream range ${entry.start}-${entry.end}`);
    }
    assert.equal(ctx.fake.stats.activeDownloads, 0);
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('production guarded HTTPS path: default forceHttps streams full and partial ranges over rewritten HTTPS', async () => {
  const fake = await createFakeMega();
  const { fetchImpl, seen } = createRewritingFetch(fake);
  const api = createMegaApi({ fetchImpl, apiTimeoutMs: 2000 });
  const app = createApp({
    api,
    timeoutMs: 2000,
    firstByteTimeoutMs: 2000,
    stallTimeoutMs: 2000,
  });
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', resolve);
  });
  const port = app.address().port;
  try {
    const data = Buffer.allocUnsafe(400_000);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 17 + 3) & 0xff;
    const file = await fake.addFile({ name: 'Guarded Clip.mp4', data });
    const open = await postOpen(port, { url: file.link });
    assert.equal(open.status, 200);
    const item = parseJson(open).item;
    assert.equal(item.size, data.length);
    const mediaPath = `/media/${item.token}`;

    fake.requestLog.length = 0;
    seen.length = 0;

    const full = await rawRequest(port, { path: mediaPath, timeoutMs: 15000 });
    assert.equal(full.status, 200);
    assert.equal(full.headers['content-length'], String(data.length));
    assert.equal(full.body.length, data.length);
    assert.ok(full.body.equals(data));
    assert.equal(app.tokenStore.activeCount, 0);

    const gRequests = fake.requestLog.filter(
      (entry) => entry.kind === 'api' && entry.action === 'g' && entry.download === true
    );
    assert.ok(gRequests.length >= 1, 'expected download URL API request');
    for (const entry of gRequests) {
      assert.equal(entry.ssl, 2, 'forceHttps default must request ssl:2 CDN URLs');
    }

    // Partial range starting unaligned: upstream must align down to 100000.
    fake.requestLog.length = 0;
    const partial = await rawRequest(port, {
      path: mediaPath,
      headers: { Range: 'bytes=100003-250000' },
      timeoutMs: 15000,
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers['content-range'], `bytes 100003-250000/${data.length}`);
    assert.ok(partial.body.equals(data.subarray(100003, 250001)));
    const partialDownloads = fake.requestLog.filter((entry) => entry.kind === 'download');
    assert.ok(partialDownloads.length >= 1);
    assert.equal(partialDownloads[0].start, 100000);
    const partialG = fake.requestLog.filter(
      (entry) => entry.kind === 'api' && entry.action === 'g' && entry.download === true
    );
    assert.ok(partialG.length >= 1 && partialG.every((entry) => entry.ssl === 2));

    const suffix = await rawRequest(port, {
      path: mediaPath,
      headers: { Range: 'bytes=-500' },
      timeoutMs: 15000,
    });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers['content-range'], `bytes 399500-399999/${data.length}`);
    assert.ok(suffix.body.equals(data.subarray(399500)));

    // Every URL the production pipeline touched was a trusted HTTPS MEGA host.
    assert.ok(seen.length > 0);
    for (const href of seen) {
      const url = new URL(href);
      assert.equal(url.protocol, 'https:');
      assert.ok(
        url.hostname === 'g.api.mega.co.nz' || url.hostname === 's1.userstorage.mega.co.nz',
        `unexpected host ${url.hostname}`
      );
    }
    assert.ok(seen.some((href) => href.startsWith('https://g.api.mega.co.nz/cs')));
    assert.ok(seen.some((href) => href.startsWith('https://s1.userstorage.mega.co.nz/dl/')));

    // Guard still blocks an untrusted CDN host returned by the API.
    fake.setDownloadUrlOverride(file.handle, `https://cdn.evil.example/dl/${file.handle}`);
    seen.length = 0;
    const blockedHost = await rawRequest(port, { path: mediaPath, timeoutMs: 15000 });
    assertSafeError(blockedHost, 502, 'UPSTREAM_ERROR', {
      forbidden: [file.handle, file.key, 'evil.example', 'Blocked upstream URL'],
    });
    assert.equal(seen.some((href) => href.includes('evil.example')), false);
    fake.setDownloadUrlOverride(file.handle, null);

    // Guard still rejects CDN redirects (no redirect following, no leak).
    fake.setDownloadBehavior(file.handle, {
      status: 302,
      headers: { location: 'https://evil.example/steal' },
    });
    seen.length = 0;
    const blockedRedirect = await rawRequest(port, { path: mediaPath, timeoutMs: 15000 });
    assertSafeError(blockedRedirect, 502, 'UPSTREAM_ERROR', {
      forbidden: [file.handle, file.key, 'evil.example', 'Blocked upstream redirect'],
    });
    assert.equal(seen.some((href) => href.includes('evil.example')), false);
    fake.setDownloadBehavior(file.handle, null);

    // The server and token stay healthy after both guard rejections.
    assert.equal(app.tokenStore.activeCount, 0);
    const home = await rawRequest(port, { path: '/' });
    assert.equal(home.status, 200);
    const retry = await rawRequest(port, { path: mediaPath, timeoutMs: 15000 });
    assert.equal(retry.status, 200);
    assert.ok(retry.body.equals(data));
    assert.equal(app.tokenStore.activeCount, 0);
  } finally {
    if (typeof app.closeIdleConnections === 'function') app.closeIdleConnections();
    await new Promise((resolve) => app.close(() => resolve()));
    await fake.close();
  }
});

test('mid-stream stall aborts the response, stops upstream and releases the slot', async () => {
  const ctx = await startStack({ appOptions: { firstByteTimeoutMs: 3000, stallTimeoutMs: 100 } });
  try {
    const data = Buffer.allocUnsafe(500 * 1024);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 13 + 5) & 0xff;
    const file = await ctx.fake.addFile({ name: 'stall.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    assert.equal(open.status, 200);
    const token = parseJson(open).item.token;
    const mediaPath = `/media/${token}`;

    ctx.fake.setThrottle({ chunkSize: 32 * 1024, delayMs: 50 });
    ctx.fake.requestLog.length = 0;

    const started = Date.now();
    const outcome = await mediaOutcomeRequest(ctx.port, mediaPath, {}, 8000);
    const elapsed = Date.now() - started;

    assert.equal(outcome.status, 200);
    assert.equal(outcome.headers['content-length'], String(data.length));
    assert.equal(outcome.complete, false, 'stalled response must not complete');
    assert.ok(outcome.aborted || outcome.errored, 'client should see an aborted transfer');
    assert.ok(
      outcome.body.length >= 128 * 1024,
      `expected at least the first chunk, got ${outcome.body.length}`
    );
    assert.ok(outcome.body.length < data.length, `expected a partial body, got ${outcome.body.length}`);
    assert.ok(outcome.body.equals(data.subarray(0, outcome.body.length)), 'partial body must match prefix');
    assert.ok(elapsed >= 100 && elapsed < 4000, `unexpected stall abort timing: ${elapsed}ms`);

    assert.equal(ctx.app.tokenStore.activeCount, 0, 'stalled stream must release its slot');
    const downloadsAtAbort = ctx.fake.requestLog.filter((entry) => entry.kind === 'download').length;
    await waitFor(
      () => ctx.fake.stats.activeDownloads === 0 && ctx.fake.stats.activeRequests === 0,
      5000
    );
    await sleep(150);
    const downloadsLater = ctx.fake.requestLog.filter((entry) => entry.kind === 'download').length;
    assert.equal(downloadsLater, downloadsAtAbort, 'no new upstream downloads after abort');

    const home = await rawRequest(ctx.port, { path: '/' });
    assert.equal(home.status, 200);

    ctx.fake.setThrottle(null);
    const retry = await rawRequest(ctx.port, { path: mediaPath, timeoutMs: 15000 });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.length, data.length);
    assert.ok(retry.body.equals(data));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('upstream truncation destroys the response instead of ending cleanly', async () => {
  const ctx = await startStack({ appOptions: { firstByteTimeoutMs: 3000, stallTimeoutMs: 3000 } });
  try {
    const data = crypto.randomBytes(300 * 1024);
    const file = await ctx.fake.addFile({ name: 'trunc.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    const token = parseJson(open).item.token;
    const mediaPath = `/media/${token}`;

    // Request 1 (first chunk) succeeds; request 2 and its retries truncate.
    ctx.fake.setDownloadBehavior(file.handle, { truncateBody: 64 * 1024, fromRequest: 2 });
    ctx.fake.requestLog.length = 0;

    const outcome = await mediaOutcomeRequest(ctx.port, mediaPath, {}, 8000);
    assert.equal(outcome.status, 200);
    assert.equal(outcome.headers['content-length'], String(data.length));
    assert.equal(outcome.complete, false, 'truncated response must not complete');
    assert.ok(outcome.aborted || outcome.errored, 'client should see an aborted transfer');
    assert.ok(outcome.body.length >= 128 * 1024, `got ${outcome.body.length}`);
    assert.ok(outcome.body.length < data.length, `got ${outcome.body.length}`);
    assert.ok(outcome.body.equals(data.subarray(0, outcome.body.length)));
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    await waitFor(
      () => ctx.fake.stats.activeDownloads === 0 && ctx.fake.stats.activeRequests === 0,
      5000
    );
    const truncations = ctx.fake.requestLog.filter(
      (entry) => entry.kind === 'download' && entry.status === 'truncated'
    );
    assert.ok(truncations.length >= 2, `expected truncated retries, got ${truncations.length}`);

    const home = await rawRequest(ctx.port, { path: '/' });
    assert.equal(home.status, 200);

    ctx.fake.setDownloadBehavior(file.handle, null);
    const retry = await rawRequest(ctx.port, { path: mediaPath, timeoutMs: 15000 });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.length, data.length);
    assert.ok(retry.body.equals(data));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('MAC-tampered full download aborts the response and releases the slot', async () => {
  const ctx = await startStack({ appOptions: { firstByteTimeoutMs: 3000, stallTimeoutMs: 3000 } });
  try {
    const data = crypto.randomBytes(200 * 1024);
    const file = await ctx.fake.addFile({ name: 'tamper.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    const token = parseJson(open).item.token;
    const mediaPath = `/media/${token}`;

    ctx.fake.setDownloadBehavior(file.handle, { tamperFull: true });
    ctx.fake.requestLog.length = 0;

    const outcome = await mediaOutcomeRequest(ctx.port, mediaPath, {}, 8000);
    assert.equal(outcome.status, 200);
    assert.equal(outcome.headers['content-length'], String(data.length));
    assert.equal(outcome.complete, false, 'tampered download must not complete');
    assert.ok(outcome.aborted || outcome.errored, 'client should see an aborted transfer');
    assert.ok(outcome.body.length < data.length, 'tampered download must not deliver all bytes');
    assert.ok(outcome.body.equals(data.subarray(0, outcome.body.length)));
    assert.ok(
      ctx.fake.requestLog.some((entry) => entry.kind === 'download' && entry.tampered === true),
      'expected a tampered upstream chunk'
    );
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    await waitFor(
      () => ctx.fake.stats.activeDownloads === 0 && ctx.fake.stats.activeRequests === 0,
      5000
    );
    const home = await rawRequest(ctx.port, { path: '/' });
    assert.equal(home.status, 200);

    ctx.fake.setDownloadBehavior(file.handle, null);
    const retry = await rawRequest(ctx.port, { path: mediaPath, timeoutMs: 15000 });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.length, data.length);
    assert.ok(retry.body.equals(data));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('folder children with invalid sizes become unplayable; genuine zero-byte files stay playable', async () => {
  const ctx = await startStack();
  try {
    const goodBytes = crypto.randomBytes(777);
    const folder = await ctx.fake.addFolder({
      name: 'Sizes',
      children: [
        { name: 'good.mp4', data: goodBytes },
        { name: 'zero.mp4', data: Buffer.alloc(0) },
        { name: 'string.mp4', data: Buffer.from('x'), rawSize: 'not-a-number' },
        { name: 'negative.mp4', data: Buffer.from('x'), rawSize: -12 },
        { name: 'fractional.mp4', data: Buffer.from('x'), rawSize: 12.5 },
        { name: 'huge.mp4', data: Buffer.from('x'), rawSize: 1e100 },
        { name: 'bad-mkv.mkv', data: Buffer.from('x'), rawSize: 'nope' },
        { name: 'notes.txt', data: Buffer.from('ignore') },
      ],
    });
    const res = await postOpen(ctx.port, { url: folder.link });
    assert.equal(res.status, 200);
    const json = parseJson(res);
    assert.equal(json.kind, 'folder');
    assert.equal(json.items.length, 7);
    assert.equal(json.total, 7);

    const byName = new Map(json.items.map((item) => [item.name, item]));
    const good = byName.get('good.mp4');
    const zero = byName.get('zero.mp4');
    assert.equal(good.playable, true);
    assert.equal(good.size, goodBytes.length);
    assert.match(good.token, TOKEN_RE);
    assert.equal(zero.playable, true);
    assert.equal(zero.size, 0);
    assert.equal(zero.mime, 'video/mp4');
    assert.match(zero.token, TOKEN_RE);

    for (const name of ['string.mp4', 'negative.mp4', 'fractional.mp4', 'huge.mp4']) {
      const item = byName.get(name);
      assert.ok(item, `missing ${name}`);
      assert.equal(item.playable, false, name);
      assert.equal(item.size, 0, name);
      assert.equal(item.mime, 'video/mp4', name);
      assert.match(item.reason, /invalid size/i, name);
      assert.equal(item.token, undefined, `${name} must not get a token`);
      assert.deepEqual(Object.keys(item).sort(), ['mime', 'name', 'path', 'playable', 'reason', 'size']);
    }

    const mkv = byName.get('bad-mkv.mkv');
    assert.equal(mkv.playable, false);
    assert.equal(mkv.size, 0);
    assert.equal(mkv.mime, 'video/x-matroska');
    assert.match(mkv.reason, /not playable/i);
    assert.equal(mkv.token, undefined);
    assert.equal(byName.has('notes.txt'), false);

    assert.equal(ctx.app.tokenStore.size, 2, 'only playable children get tokens');
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    // Genuine zero-byte file: served locally without touching upstream.
    ctx.fake.requestLog.length = 0;
    const zeroPath = `/media/${zero.token}`;
    const zeroFull = await rawRequest(ctx.port, { path: zeroPath });
    assert.equal(zeroFull.status, 200);
    assert.equal(zeroFull.headers['content-length'], '0');
    assert.equal(zeroFull.headers['accept-ranges'], 'bytes');
    assert.equal(zeroFull.body.length, 0);
    assertSecurityHeaders(zeroFull);
    const zeroRange = await rawRequest(ctx.port, { path: zeroPath, headers: { Range: 'bytes=0-0' } });
    assert.equal(zeroRange.status, 416);
    assert.equal(zeroRange.headers['content-range'], 'bytes */0');
    const zeroHead = await rawRequest(ctx.port, { method: 'HEAD', path: zeroPath });
    assert.equal(zeroHead.status, 200);
    assert.equal(zeroHead.headers['content-length'], '0');
    assert.equal(ctx.fake.requestLog.filter((entry) => entry.kind === 'download').length, 0);

    const goodFull = await rawRequest(ctx.port, { path: `/media/${good.token}`, timeoutMs: 15000 });
    assert.equal(goodFull.status, 200);
    assert.equal(goodFull.body.length, goodBytes.length);
    assert.ok(goodFull.body.equals(goodBytes));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('API-level HTTP errors map to distinct safe statuses and Retry-After', async () => {
  const ctx = await startStack();
  try {
    const file = await ctx.fake.addFile({ name: 'api.mp4', data: Buffer.from('api-bytes') });
    const cases = [
      {
        status: 429,
        statusText: 'Too Many Requests',
        expected: 429,
        code: 'RATE_LIMITED',
        retryAfter: 60,
      },
      {
        status: 503,
        statusText: 'Service Unavailable',
        expected: 503,
        code: 'UPSTREAM_UNAVAILABLE',
        retryAfter: 5,
      },
      {
        status: 504,
        statusText: 'Gateway Timeout',
        expected: 504,
        code: 'UPSTREAM_TIMEOUT',
        retryAfter: undefined,
      },
      {
        status: 500,
        statusText: 'Internal Server Error',
        expected: 502,
        code: 'UPSTREAM_ERROR',
        retryAfter: undefined,
      },
      {
        status: 502,
        statusText: 'Bad Gateway',
        expected: 502,
        code: 'UPSTREAM_ERROR',
        retryAfter: undefined,
      },
    ];
    for (const c of cases) {
      ctx.fake.requestLog.length = 0;
      ctx.fake.setApiHttpError(file.handle, {
        status: c.status,
        statusText: c.statusText,
        times: 1,
      });
      const res = await postOpen(ctx.port, { url: file.link });
      assertSafeError(res, c.expected, c.code, {
        retryAfter: c.retryAfter,
        forbidden: [file.handle, file.key, c.statusText, 'Server returned error', 'mega.nz'],
      });
      if (c.retryAfter === undefined) {
        assert.equal(res.headers['retry-after'], undefined);
      }
      const apiEntries = ctx.fake.requestLog.filter(
        (entry) => entry.kind === 'api' && entry.httpError === true
      );
      assert.equal(apiEntries.length, 1, `${c.status} ${c.statusText}`);
      assert.equal(apiEntries[0].status, c.status);
      assert.equal(apiEntries[0].handle, file.handle);
    }
    assert.equal(ctx.app.tokenStore.size, 0, 'failed opens must not create tokens');

    // Folder listing API errors take the same mapping.
    const folder = await ctx.fake.addFolder({
      name: 'ApiFolder',
      children: [{ name: 'a.mp4', data: Buffer.from('a') }],
    });
    ctx.fake.setApiHttpError(folder.handle, {
      status: 429,
      statusText: 'Too Many Requests',
      times: 1,
    });
    assertSafeError(await postOpen(ctx.port, { url: folder.link }), 429, 'RATE_LIMITED', {
      retryAfter: 60,
      forbidden: [folder.handle, folder.key, 'Too Many Requests', 'Server returned error'],
    });
    assert.equal(ctx.app.tokenStore.size, 0);

    // Clearing the injected error restores normal behavior.
    ctx.fake.setApiHttpError(file.handle, null);
    const ok = await postOpen(ctx.port, { url: file.link });
    assert.equal(ok.status, 200);
    assert.equal(ctx.app.tokenStore.size, 1);
  } finally {
    await ctx.close();
  }
});

test('download retries recover from one upstream reset and give up safely after exhaustion', async () => {
  const ctx = await startStack({ appOptions: { firstByteTimeoutMs: 3000, stallTimeoutMs: 3000 } });
  try {
    const data = crypto.randomBytes(20_000);
    const file = await ctx.fake.addFile({ name: 'retry.mp4', data });
    const open = await postOpen(ctx.port, { url: file.link });
    const token = parseJson(open).item.token;
    const mediaPath = `/media/${token}`;

    // First /dl/ request is destroyed; the scheduled retry succeeds.
    ctx.fake.setDownloadBehavior(file.handle, { destroy: true, toRequest: 1 });
    ctx.fake.requestLog.length = 0;
    const recovered = await rawRequest(ctx.port, { path: mediaPath, timeoutMs: 8000 });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.length, data.length);
    assert.ok(recovered.body.equals(data));
    let downloads = ctx.fake.requestLog.filter((entry) => entry.kind === 'download');
    assert.equal(downloads.length, 2);
    assert.equal(downloads[0].status, 'destroy');
    assert.equal(downloads[1].status, 200);
    assert.equal(ctx.app.tokenStore.activeCount, 0);

    // Every attempt destroyed: initial request + 2 retries, then a safe 502.
    ctx.fake.setDownloadBehavior(file.handle, { destroy: true });
    ctx.fake.requestLog.length = 0;
    const failed = await rawRequest(ctx.port, { path: mediaPath, timeoutMs: 8000 });
    assertSafeError(failed, 502, 'UPSTREAM_ERROR', { forbidden: [file.handle, file.key] });
    downloads = ctx.fake.requestLog.filter((entry) => entry.kind === 'download');
    assert.equal(downloads.length, 3);
    assert.ok(downloads.every((entry) => entry.status === 'destroy'));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
    await waitFor(() => ctx.fake.stats.activeRequests === 0, 5000);

    // Clearing the fault makes the same token usable again.
    ctx.fake.setDownloadBehavior(file.handle, null);
    const again = await rawRequest(ctx.port, { path: mediaPath, timeoutMs: 8000 });
    assert.equal(again.status, 200);
    assert.ok(again.body.equals(data));
    assert.equal(ctx.app.tokenStore.activeCount, 0);
  } finally {
    await ctx.close();
  }
});

test('megajs API retries Server Too Busy (-3) responses and recovers', async () => {
  const ctx = await startStack({ appOptions: { timeoutMs: 5000 } });
  try {
    const file = await ctx.fake.addFile({ name: 'busy.mp4', data: Buffer.from('busy-bytes') });
    ctx.fake.requestLog.length = 0;
    ctx.fake.setApiHttpError(file.handle, {
      status: 503,
      statusText: 'Server Too Busy',
      times: 1,
    });

    const started = Date.now();
    const open = await postOpen(ctx.port, { url: file.link }, { timeoutMs: 8000 });
    const elapsed = Date.now() - started;
    assert.equal(open.status, 200);
    const item = parseJson(open).item;
    assert.equal(item.playable, true);
    assert.ok(elapsed >= 1900, `megajs should back off before retrying (elapsed ${elapsed}ms)`);
    const apiEntries = ctx.fake.requestLog.filter((entry) => entry.kind === 'api');
    assert.equal(apiEntries.length, 2);
    assert.equal(apiEntries[0].httpError, true);
    assert.equal(apiEntries[0].status, 503);
    assert.equal(apiEntries[1].httpError, undefined);
    assert.equal(ctx.app.tokenStore.size, 1);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// Child-process checks: rootless folder containment and server.mjs entrypoint
// ---------------------------------------------------------------------------

function runChildProcess(script, extraArgs = [], timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...extraArgs, '--input-type=module', '-e', script], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`child timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function buildRootlessScript(contain) {
  const fakeUrl = pathToFileURL(path.join(ROOT, 'test', 'fake-mega.mjs')).href;
  const appUrl = pathToFileURL(path.join(ROOT, 'src', 'app.mjs')).href;
  const containmentUrl = pathToFileURL(path.join(ROOT, 'src', 'unhandled-rejections.mjs')).href;
  const lines = [
    "import http from 'node:http';",
    `const { createFakeMega } = await import(${JSON.stringify(fakeUrl)});`,
    `const { createApp } = await import(${JSON.stringify(appUrl)});`,
  ];
  if (contain) {
    lines.push(
      `const { installUnhandledRejectionHandler } = await import(${JSON.stringify(containmentUrl)});`,
      'installUnhandledRejectionHandler();'
    );
  }
  lines.push(
    'const fake = await createFakeMega();',
    'try {',
    "  const folder = await fake.addFolder({ name: 'Broken', children: [{ name: 'ep1.mp4', data: Buffer.from('abc') }] });",
    '  fake.setFolderRootless(folder.handle, true);',
    '  const app = createApp({ api: fake.createApi(), forceHttps: false, timeoutMs: 200, firstByteTimeoutMs: 1000 });',
    "  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));",
    '  const port = app.address().port;',
    "  const body = JSON.stringify({ url: folder.link });",
    '  const open = await new Promise((resolve, reject) => {',
    "    const req = http.request({ host: '127.0.0.1', port, path: '/api/open', method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:' + port, 'Content-Length': Buffer.byteLength(body) } }, (res) => {",
    '      const chunks = [];',
    "      res.on('data', (c) => chunks.push(c));",
    "      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));",
    '    });',
    "    req.on('error', reject);",
    '    req.end(body);',
    '  });',
    '  const home = await new Promise((resolve, reject) => {',
    "    http.get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);",
    '  });',
    "  console.log('RESULT ' + JSON.stringify({ status: open.status, code: JSON.parse(open.text).error.code, home }));",
    '  if (app.closeIdleConnections) app.closeIdleConnections();',
    '  await new Promise((resolve) => app.close(resolve));',
    '} finally {',
    '  await fake.close();',
    '}'
  );
  return lines.join('\n');
}

test('rootless folder listing yields 504 inside a child process that stays alive', async () => {
  // Normal Node flags (no --unhandled-rejections=warn): the shipped handler
  // module that server.mjs installs contains the megajs rejection so the
  // process stays alive and keeps serving requests.
  const contained = await runChildProcess(buildRootlessScript(true), []);
  assert.equal(
    contained.code,
    0,
    `child should exit cleanly\nstdout:\n${contained.stdout}\nstderr:\n${contained.stderr}`
  );
  assert.match(contained.stdout, /RESULT \{"status":504,"code":"UPSTREAM_TIMEOUT","home":200\}/);
  assert.match(
    contained.stderr,
    /MegaVidPlayer: ignored an unexpected internal asynchronous error\./
  );

  // Without the containment handler the megajs unhandled rejection kills the
  // process under the default Node unhandled-rejection mode; this documents
  // why server.mjs installs its containment handler at startup.
  const strict = await runChildProcess(buildRootlessScript(false), []);
  assert.notEqual(strict.code, 0, 'without containment the child should fail');
});

test('server.mjs exits with the friendly Node version message before loading the app', () => {
  const preload =
    "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'22.17.0'})";
  const result = spawnSync(process.execPath, ['--import', preload, 'server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, MEGVID_NO_OPEN: '1', PORT: '0' },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr.trim(),
    'MegaVidPlayer requires Node.js 22.18.0+ (22.x) or 24.11.0+ (found 22.17.0).'
  );
});

test('server.mjs entrypoint: loopback bind, busy-port fallback, static assets, bad Host', async () => {
  async function bindBlockerWithRoom() {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = http.createServer((req, res) => {
        res.writeHead(200);
        res.end('blocker');
      });
      await new Promise((resolve, reject) => {
        candidate.once('error', reject);
        candidate.listen(0, '127.0.0.1', () => {
          candidate.off('error', reject);
          resolve();
        });
      });
      if (candidate.address().port <= 65515) return candidate;
      await new Promise((resolve) => candidate.close(() => resolve()));
    }
    throw new Error('could not allocate a blocker port with fallback room');
  }
  const blocker = await bindBlockerWithRoom();
  const busyPort = blocker.address().port;

  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, MEGVID_NO_OPEN: '1', PORT: String(busyPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  let port = 0;
  try {
    const deadline = Date.now() + 10000;
    let match = null;
    while (Date.now() < deadline) {
      match = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
      if (match) break;
      if (child.exitCode !== null || child.signalCode !== null) break;
      await sleep(25);
    }
    assert.ok(
      match,
      `server.mjs did not report a URL (exit=${child.exitCode}, signal=${child.signalCode})\nstdout:\n${stdout}\nstderr:\n${stderr}`
    );
    port = Number(match[1]);
    assert.notEqual(port, busyPort, 'should fall back to another port');
    assert.ok(port > busyPort && port <= busyPort + 20, `fallback port ${port} out of range`);

    const home = await rawRequest(port, { path: '/' });
    assert.equal(home.status, 200);
    assert.match(home.body.toString('utf8'), /MegaVidPlayer/);
    assertSecurityHeaders(home);

    const plyr = await rawRequest(port, { path: '/vendor/plyr/plyr.min.js' });
    assert.equal(plyr.status, 200);
    assert.ok(plyr.body.length > 50_000);
    assertSecurityHeaders(plyr);

    const badHost = await rawRequest(port, { path: '/', headers: { Host: 'evil.example' } });
    assertSafeError(badHost, 403, 'FORBIDDEN');

    const badHostVendor = await rawRequest(port, {
      path: '/vendor/plyr/plyr.min.js',
      headers: { Host: 'evil.example' },
    });
    assertSafeError(badHostVendor, 403, 'FORBIDDEN');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (typeof blocker.closeAllConnections === 'function') blocker.closeAllConnections();
    await new Promise((resolve) => blocker.close(() => resolve()));
  }
});
