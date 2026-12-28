import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  normalizeMegaLink,
  createGuardedFetch,
  createMegaApi,
  mapMegaError,
} from '../src/mega.mjs';
import { AppError, clampRetryAfter } from '../src/errors.mjs';

const FILE_KEY = crypto.randomBytes(32).toString('base64url');
const FOLDER_KEY = crypto.randomBytes(16).toString('base64url');

function expectAppError(fn, status, code) {
  let thrown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown instanceof AppError, 'expected AppError');
  assert.equal(thrown.status, status);
  assert.equal(thrown.code, code);
  return thrown;
}

test('normalizeMegaLink: new file links', () => {
  assert.equal(
    normalizeMegaLink(`https://mega.nz/file/AbCd1234#${FILE_KEY}`),
    `https://mega.nz/file/AbCd1234#${FILE_KEY}`
  );
  assert.equal(
    normalizeMegaLink(`https://mega.co.nz/file/AbCd1234#${FILE_KEY}`),
    `https://mega.co.nz/file/AbCd1234#${FILE_KEY}`
  );
  // www stripped, query dropped, whitespace trimmed
  assert.equal(
    normalizeMegaLink(`  https://www.mega.nz/file/AbCd1234?x=1&y=2#${FILE_KEY}  `),
    `https://mega.nz/file/AbCd1234#${FILE_KEY}`
  );
  // default port is fine
  assert.equal(
    normalizeMegaLink(`https://mega.nz:443/file/AbCd1234#${FILE_KEY}`),
    `https://mega.nz/file/AbCd1234#${FILE_KEY}`
  );
  // trailing slash normalized
  assert.equal(
    normalizeMegaLink(`https://mega.nz/file/AbCd1234/#${FILE_KEY}`),
    `https://mega.nz/file/AbCd1234#${FILE_KEY}`
  );
});

test('normalizeMegaLink: new folder links and selected file', () => {
  assert.equal(
    normalizeMegaLink(`https://mega.nz/folder/Fold1234#${FOLDER_KEY}`),
    `https://mega.nz/folder/Fold1234#${FOLDER_KEY}`
  );
  assert.equal(
    normalizeMegaLink(`https://www.mega.co.nz/folder/Fold1234#${FOLDER_KEY}/file/File1234`),
    `https://mega.co.nz/folder/Fold1234#${FOLDER_KEY}/file/File1234`
  );
  assert.equal(
    normalizeMegaLink(`mega.nz/folder/Fold1234#${FOLDER_KEY}/file/File1234`),
    `https://mega.nz/folder/Fold1234#${FOLDER_KEY}/file/File1234`
  );
});

test('normalizeMegaLink: legacy links', () => {
  assert.equal(
    normalizeMegaLink(`https://mega.nz/#!AbCd1234!${FILE_KEY}`),
    `https://mega.nz/#!AbCd1234!${FILE_KEY}`
  );
  assert.equal(
    normalizeMegaLink(`https://www.mega.nz/?q=1#!AbCd1234!${FILE_KEY}`),
    `https://mega.nz/#!AbCd1234!${FILE_KEY}`
  );
  assert.equal(
    normalizeMegaLink(`https://mega.nz/#F!Fold1234!${FOLDER_KEY}`),
    `https://mega.nz/#F!Fold1234!${FOLDER_KEY}`
  );
  assert.equal(
    normalizeMegaLink(`https://mega.nz/#F!Fold1234!${FOLDER_KEY}!File1234`),
    `https://mega.nz/#F!Fold1234!${FOLDER_KEY}!File1234`
  );
  assert.equal(
    normalizeMegaLink(`mega.co.nz/#F!Fold1234!${FOLDER_KEY}`),
    `https://mega.co.nz/#F!Fold1234!${FOLDER_KEY}`
  );
});

test('normalizeMegaLink: convenience auto-prefix', () => {
  assert.equal(
    normalizeMegaLink(`mega.nz/file/AbCd1234#${FILE_KEY}`),
    `https://mega.nz/file/AbCd1234#${FILE_KEY}`
  );
  assert.equal(
    normalizeMegaLink(`www.mega.nz/file/AbCd1234#${FILE_KEY}`),
    `https://mega.nz/file/AbCd1234#${FILE_KEY}`
  );
  assert.equal(
    normalizeMegaLink(`www.mega.co.nz/#!AbCd1234!${FILE_KEY}`),
    `https://mega.co.nz/#!AbCd1234!${FILE_KEY}`
  );
  assert.equal(
    normalizeMegaLink(`MEGA.NZ/file/AbCd1234#${FILE_KEY}`),
    `https://mega.nz/file/AbCd1234#${FILE_KEY}`
  );
  // no slash after host is not auto-prefixed
  expectAppError(() => normalizeMegaLink(`mega.nz#!AbCd1234!${FILE_KEY}`), 400, 'INVALID_URL');
});

test('normalizeMegaLink: rejects password links clearly', () => {
  const e = expectAppError(
    () => normalizeMegaLink('https://mega.nz/#P!AbCd1234!somekey'),
    400,
    'PASSWORD_UNSUPPORTED'
  );
  assert.match(e.message, /password/i);
  expectAppError(
    () => normalizeMegaLink(`mega.nz/file/AbCd1234#P!${FILE_KEY}`),
    400,
    'PASSWORD_UNSUPPORTED'
  );
});

test('normalizeMegaLink: rejects bad schemes, hosts, ports, userinfo', () => {
  const bad = [
    `http://mega.nz/file/AbCd1234#${FILE_KEY}`,
    `ftp://mega.nz/file/AbCd1234#${FILE_KEY}`,
    `javascript:alert(1)//mega.nz/file/AbCd1234#${FILE_KEY}`,
    `https://user:pass@mega.nz/file/AbCd1234#${FILE_KEY}`,
    `https://user@mega.nz/file/AbCd1234#${FILE_KEY}`,
    `https://@mega.nz/file/AbCd1234#${FILE_KEY}`,
    `https://mega.nz:8443/file/AbCd1234#${FILE_KEY}`,
    `https://mega.nz:99999/file/AbCd1234#${FILE_KEY}`,
    `https://mega.nz.evil.com/file/AbCd1234#${FILE_KEY}`,
    `https://mega.co.nz.evil.com/file/AbCd1234#${FILE_KEY}`,
    `https://notmega.nz/file/AbCd1234#${FILE_KEY}`,
    `https://mega.nz.evil.com/#!AbCd1234!${FILE_KEY}`,
    `https://www2.mega.nz/file/AbCd1234#${FILE_KEY}`,
    `https://mega.nz./file/AbCd1234#${FILE_KEY}`,
    'https://example.com/file/AbCd1234#abc',
    `https://mega.nz/file/AbCd1234#${FILE_KEY}\u0000`,
    '',
    '   ',
    'not a url',
    'https://mega.nz/',
    'https://mega.nz',
    'https://mega.nz/file/AbCd1234',
    'https://mega.nz/file/AbCd1234#',
  ];
  for (const input of bad) {
    expectAppError(() => normalizeMegaLink(input), 400, 'INVALID_URL');
  }
  expectAppError(() => normalizeMegaLink(null), 400, 'INVALID_URL');
  expectAppError(() => normalizeMegaLink(undefined), 400, 'INVALID_URL');
  expectAppError(() => normalizeMegaLink(42), 400, 'INVALID_URL');
  expectAppError(() => normalizeMegaLink({ url: 'x' }), 400, 'INVALID_URL');
});

test('normalizeMegaLink: rejects missing, short, long and wrong-type keys', () => {
  const badFileKeys = [
    'abc',
    'A'.repeat(42),
    'A'.repeat(44),
    FILE_KEY + 'A',
    FILE_KEY.slice(0, 21), // folder key on file link
    FILE_KEY.replace(/.$/, '+'),
    FILE_KEY.replace(/.$/, '='),
    '!' + FILE_KEY.slice(1),
    `${FILE_KEY} extra`,
  ];
  for (const key of badFileKeys) {
    expectAppError(() => normalizeMegaLink(`https://mega.nz/file/AbCd1234#${key}`), 400, 'INVALID_KEY');
  }
  // A slash in a new-style file hash is a malformed path suffix.
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/file/AbCd1234#${FILE_KEY.slice(0, -1)}/`),
    400,
    'INVALID_URL'
  );
  // Leading/trailing whitespace is trimmed per spec, so a trailing newline is accepted.
  assert.equal(
    normalizeMegaLink(`https://mega.nz/file/AbCd1234#${FILE_KEY}\n`),
    `https://mega.nz/file/AbCd1234#${FILE_KEY}`
  );
  const badFolderKeys = [
    'abc',
    FOLDER_KEY.slice(0, 21),
    FOLDER_KEY + 'A',
    FOLDER_KEY + 'AAAAAAAAAAAAAAAAAAAAAA',
    FILE_KEY, // file key on folder link
  ];
  for (const key of badFolderKeys) {
    expectAppError(() => normalizeMegaLink(`https://mega.nz/folder/Fold1234#${key}`), 400, 'INVALID_KEY');
  }
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/folder/Fold1234#${FOLDER_KEY}/file/`),
    400,
    'INVALID_URL'
  );
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/file/AbCd1234#${FILE_KEY}/file/Other123`),
    400,
    'INVALID_URL'
  );
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/#!AbCd1234!${FILE_KEY}!Extra1234`),
    400,
    'INVALID_URL'
  );
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/#F!Fold1234!${FOLDER_KEY}!File1234!Extra1234`),
    400,
    'INVALID_URL'
  );
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/#F!Fold1234!${FILE_KEY}`),
    400,
    'INVALID_KEY'
  );
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/#!AbCd1234!${FOLDER_KEY}`),
    400,
    'INVALID_KEY'
  );
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/#F!Bad%20Handle!${FOLDER_KEY}`),
    400,
    'INVALID_URL'
  );
});

test('normalizeMegaLink: rejects oversized and bad-handle paths', () => {
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/file/AbCd1234#${FILE_KEY}` + 'a'.repeat(4100)),
    400,
    'INVALID_URL'
  );
  expectAppError(() => normalizeMegaLink(`https://mega.nz/file/#${FILE_KEY}`), 400, 'INVALID_URL');
  expectAppError(() => normalizeMegaLink(`https://mega.nz/file/a b#${FILE_KEY}`), 400, 'INVALID_URL');
  expectAppError(() => normalizeMegaLink(`https://mega.nz/file/AbCd/Extra#${FILE_KEY}`), 400, 'INVALID_URL');
  expectAppError(() => normalizeMegaLink(`https://mega.nz/other/AbCd1234#${FILE_KEY}`), 400, 'INVALID_URL');
  expectAppError(() => normalizeMegaLink(`https://mega.nz/file/AbCd1234#${FILE_KEY}#extra`), 400, 'INVALID_KEY');
});

test('normalizeMegaLink: control characters in the middle are rejected', () => {
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/file/AbCd\t1234#${FILE_KEY}`),
    400,
    'INVALID_URL'
  );
  expectAppError(
    () => normalizeMegaLink(`https://mega.nz/file/AbCd1234#${FILE_KEY.slice(0, 10)}\r${FILE_KEY.slice(10)}`),
    400,
    'INVALID_URL'
  );
});

// ---------------------------------------------------------------------------
// Guarded fetch
// ---------------------------------------------------------------------------

function makeFetchStub(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

test('guarded fetch: allows trusted MEGA HTTPS hosts and forwards init/signal', async () => {
  const stub = makeFetchStub(async () => new Response('[]', { status: 200 }));
  const guarded = createGuardedFetch({ fetchImpl: stub });
  const signal = new AbortController().signal;

  const urls = [
    'https://mega.nz/file/abc',
    'https://mega.co.nz/#!abc!def',
    'https://g.api.mega.co.nz/cs?id=1',
    'https://gfs302n150.userstorage.mega.co.nz/dl/abc',
    'https://foo.mega.nz/x',
    'https://foo.bar.mega.co.nz/x',
    'https://mega.nz:443/x',
  ];
  for (const u of urls) {
    const res = await guarded(u, { method: 'POST', headers: { 'x-test': '1' }, signal });
    assert.equal(res.status, 200, u);
  }
  assert.equal(stub.calls.length, urls.length);
  const first = stub.calls[0];
  assert.equal(first.init.method, 'POST');
  assert.equal(first.init.headers['x-test'], '1');
  assert.equal(first.init.redirect, 'manual');
  assert.equal(first.init.signal, signal); // non-/cs forwards caller signal as-is
  assert.equal(first.url, 'https://mega.nz/file/abc');
});

test('guarded fetch: rejects untrusted schemes, hosts, ports and userinfo', async () => {
  const stub = makeFetchStub(async () => new Response('x', { status: 200 }));
  const guarded = createGuardedFetch({ fetchImpl: stub });
  const blocked = [
    'http://mega.nz/file/abc',
    'http://g.api.mega.co.nz/cs',
    'https://mega.co.nz.evil.com/cs',
    'https://mega.nz.evil.com/file/abc',
    'https://notmega.co.nz/cs',
    'https://evil-mega.nz/cs',
    'https://mega.nz:8443/file/abc',
    'https://g.api.mega.co.nz:444/cs',
    'https://user@mega.nz/file/abc',
    'https://user:pass@g.api.mega.co.nz/cs',
    'https://mega.nz.attacker.test/x',
    'https://xn--mega-nz.example/x',
    'ftp://mega.nz/x',
    'wss://mega.nz/x',
    'https://mega.co.nz./x',
    'not a url',
    '//mega.nz/x',
    '/relative',
    'https://[::1]/x',
    'https://127.0.0.1/x',
    'https://evil.com/?u=https://mega.nz/',
  ];
  for (const u of blocked) {
    await assert.rejects(() => guarded(u), (err) => {
      assert.equal(err.code, 'GUARD_BLOCKED', u);
      assert.equal(err.message.includes(u), false);
      return true;
    });
  }
  assert.equal(stub.calls.length, 0);
  await assert.rejects(() => guarded(new URL('http://mega.nz/x')), { code: 'GUARD_BLOCKED' });
  await assert.rejects(() => guarded('not a url'), { code: 'GUARD_BLOCKED' });
});

test('guarded fetch: rejects redirect responses and cancels their body', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    let cancelled = false;
    const stub = makeFetchStub(async () => ({
      status,
      headers: new Headers({ location: 'https://evil.example/' }),
      body: {
        cancel() {
          cancelled = true;
          return Promise.resolve();
        },
      },
    }));
    const guarded = createGuardedFetch({ fetchImpl: stub });
    await assert.rejects(() => guarded('https://mega.nz/file/abc'), (err) => {
      assert.equal(err.code, 'GUARD_REDIRECT');
      assert.equal(err.message.includes('evil.example'), false);
      return true;
    });
    assert.equal(cancelled, true);
    assert.equal(stub.calls[0].init.redirect, 'manual');
  }
});

test('guarded fetch: non-redirect status codes pass through', async () => {
  const stub = makeFetchStub(async () => new Response('err', { status: 509 }));
  const guarded = createGuardedFetch({ fetchImpl: stub });
  const res = await guarded('https://gfs.userstorage.mega.co.nz/dl/x');
  assert.equal(res.status, 509);
});

test('guarded fetch: /cs gets a timeout signal; downloads do not', async () => {
  // API /cs request times out quickly
  const slowStub = makeFetchStub(
    (url, init) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response('[]', { status: 200 })), 500);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        });
      })
  );
  const apiGuarded = createGuardedFetch({ fetchImpl: slowStub, apiTimeoutMs: 30 });
  await assert.rejects(() => apiGuarded('https://g.api.mega.co.nz/cs?id=1', { method: 'POST' }), (err) => {
    assert.equal(err.name, 'TimeoutError');
    return true;
  });
  // same timeout applied to any trusted /cs path
  await assert.rejects(() => apiGuarded('https://mega.nz/cs?id=2'), { name: 'TimeoutError' });

  // a download URL is not timed out by apiTimeoutMs
  const slowDownloadStub = makeFetchStub(
    () => new Promise((resolve) => setTimeout(() => resolve(new Response('data', { status: 200 })), 80))
  );
  const dlGuarded = createGuardedFetch({ fetchImpl: slowDownloadStub, apiTimeoutMs: 20 });
  const res = await dlGuarded('https://gfs.userstorage.mega.co.nz/dl/0-1');
  assert.equal(res.status, 200);

  // the caller's signal is still forwarded and combined for /cs
  const controller = new AbortController();
  controller.abort(new Error('caller aborted'));
  const stub2 = makeFetchStub(async (url, init) => {
    assert.ok(init.signal);
    throw init.signal.reason ?? new DOMException('Aborted', 'AbortError');
  });
  const guarded2 = createGuardedFetch({ fetchImpl: stub2, apiTimeoutMs: 10_000 });
  await assert.rejects(() => guarded2('https://g.api.mega.co.nz/cs', { signal: controller.signal }));
  // and the caller's signal is forwarded identity-preserved for downloads
  const controller2 = new AbortController();
  const stub3 = makeFetchStub(async (url, init) => {
    assert.equal(init.signal, controller2.signal);
    return new Response('ok', { status: 200 });
  });
  const guarded3 = createGuardedFetch({ fetchImpl: stub3, apiTimeoutMs: 10_000 });
  await guarded3('https://gfs.userstorage.mega.co.nz/dl/0-1', { signal: controller2.signal });
});

test('createMegaApi: uses guarded fetch and production gateway', async () => {
  const calls = [];
  const stub = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify([{ s: 1, at: 'x' }]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const api = createMegaApi({ fetchImpl: stub, apiTimeoutMs: 5000 });
  assert.equal(api.gateway, 'https://g.api.mega.co.nz/');
  const resp = await api.request({ a: 'g', p: 'abc' });
  assert.deepEqual(resp, { s: 1, at: 'x' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/g\.api\.mega\.co\.nz\/cs\?id=\d+$/);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.ok(calls[0].init.signal);
  assert.ok(api.listenerCount('error') >= 1);
});

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

function assertMapped(err, status, code, retryAfter) {
  const mapped = mapMegaError(err);
  assert.ok(mapped instanceof AppError);
  assert.equal(mapped.status, status);
  assert.equal(mapped.code, code);
  if (retryAfter !== undefined) assert.equal(mapped.retryAfter, retryAfter);
  const serialized = JSON.stringify(mapped.toBody());
  for (const secret of ['SECRET_URL', 'SECRET_KEY', 'hg.handle', 'internal stack']) {
    assert.equal(serialized.includes(secret), false);
  }
  return mapped;
}

test('mapMegaError: MEGA API codes map to safe statuses', () => {
  assertMapped(new Error('ENOENT (-9): Object not found SECRET_URL'), 404, 'NOT_FOUND');
  assertMapped(new Error('EBLOCKED (-16): User blocked SECRET_URL'), 403, 'FORBIDDEN');
  assertMapped(new Error('EACCESS (-11): Access violation SECRET_URL'), 403, 'FORBIDDEN');
  assertMapped(new Error('EKEY (-14): A decryption operation failed'), 400, 'INVALID_KEY');
  assertMapped(new Error('EINTERNAL (-1): SECRET_URL'), 502, 'UPSTREAM_ERROR');
  assertMapped(new Error('EARGS (-2): SECRET_KEY'), 502, 'UPSTREAM_ERROR');
  assertMapped(new Error('ETOOERR (-400): SECRET_KEY'), 502, 'UPSTREAM_ERROR');
});

test('mapMegaError: quota and rate limit errors map to 429 with Retry-After', () => {
  for (const code of ['ERATELIMIT (-4)', 'EOVERQUOTA (-17)', 'EGOINGOVERQUOTA (-24)', 'ESHAREROVERQUOTA (-401)']) {
    assertMapped(new Error(`${code}: SECRET_URL`), 429, 'RATE_LIMITED', 60);
  }
  const bw = new Error('Bandwidth limit reached: 123 seconds until it resets');
  bw.timeLimit = '123';
  assertMapped(bw, 429, 'RATE_LIMITED', 123);
  const bwNoTime = new Error('Bandwidth limit reached: null seconds until it resets');
  assertMapped(bwNoTime, 429, 'RATE_LIMITED', 60);
  const bwFromMsg = new Error('Bandwidth limit reached: 45 seconds until it resets');
  assertMapped(bwFromMsg, 429, 'RATE_LIMITED', 45);
  assertMapped(new Error('MEGA returned a 509 status code'), 429, 'RATE_LIMITED', 60);
  const status509 = new Error('MEGA returned a 509 status code');
  status509.timeLimit = '99999';
  assertMapped(status509, 429, 'RATE_LIMITED', 3600);
  const weird = new Error('MEGA returned a 509 status code');
  weird.timeLimit = 'soon';
  assertMapped(weird, 429, 'RATE_LIMITED', 60);
  const negative = new Error('Bandwidth limit reached: -5 seconds');
  negative.timeLimit = '-5';
  assertMapped(negative, 429, 'RATE_LIMITED', 1);
  assertMapped(new Error('MEGA returned a 429 status code'), 429, 'RATE_LIMITED', 60);
});

test('mapMegaError: transient/busy errors include Retry-After', () => {
  assertMapped(new Error('EAGAIN (-3): Retried 4 times.'), 503, 'UPSTREAM_UNAVAILABLE', 5);
  assertMapped(new Error('ETEMPUNAVAIL (-18): SECRET_URL'), 503, 'UPSTREAM_UNAVAILABLE', 5);
  assertMapped(new Error('ETOOMANY (-6): SECRET_URL'), 429, 'UPSTREAM_BUSY', 30);
  assertMapped(new Error('ETOOMANYCONNECTIONS (-19)'), 429, 'UPSTREAM_BUSY', 30);
  assertMapped(new Error('MEGA returned a 503 status code'), 503, 'UPSTREAM_UNAVAILABLE', 5);
});

test('mapMegaError: megajs API HTTP statusText errors map to safe statuses', () => {
  assertMapped(new Error('Server returned error: Too Many Requests SECRET_URL'), 429, 'RATE_LIMITED', 60);
  assertMapped(
    new Error('Server returned error: Service Unavailable SECRET_URL'),
    503,
    'UPSTREAM_UNAVAILABLE',
    5
  );
  assertMapped(new Error('Server returned error: Gateway Timeout SECRET_URL'), 504, 'UPSTREAM_TIMEOUT');
  assertMapped(new Error('Server returned error: Gateway Time-out SECRET_URL'), 504, 'UPSTREAM_TIMEOUT');
  assertMapped(
    new Error('Server returned error: Internal Server Error SECRET_URL'),
    502,
    'UPSTREAM_ERROR'
  );
  assertMapped(new Error('Server returned error: Bad Gateway SECRET_URL'), 502, 'UPSTREAM_ERROR');
  assertMapped(new Error('Server returned error: '), 502, 'UPSTREAM_ERROR');
  assertMapped(new Error('MEGA returned a 504 status code'), 504, 'UPSTREAM_TIMEOUT');
  assertMapped(new Error('MEGA returned a 502 status code'), 502, 'UPSTREAM_ERROR');
  const mapped = assertMapped(
    new Error('Server returned error: Service Unavailable'),
    503,
    'UPSTREAM_UNAVAILABLE',
    5
  );
  assert.equal(mapped.retryAfter, 5);
});

test('mapMegaError: key/decrypt/format errors map to 400', () => {
  assertMapped(new Error('Attributes could not be decrypted with provided key.'), 400, 'INVALID_KEY');
  assertMapped(new Error('Wrong key length. Key must be 128bit.'), 400, 'INVALID_KEY');
  assertMapped(new Error('MAC verification failed'), 400, 'INVALID_KEY');
  assertMapped(new Error("Can't download: key isn't defined"), 400, 'INVALID_KEY');
  assertMapped(new Error('Invalid URL: wrong hostname'), 400, 'INVALID_URL');
  assertMapped(new Error('Invalid argument: "SECRET_KEY"'), 400, 'INVALID_URL');
  assertMapped(new Error('Node (file or folder) not found in folder'), 404, 'NOT_FOUND');
});

test('mapMegaError: timeout and network errors', () => {
  const t = new Error('SECRET_URL timed out');
  t.name = 'TimeoutError';
  assertMapped(t, 504, 'UPSTREAM_TIMEOUT');
  const abort = new Error('aborted SECRET_URL');
  abort.name = 'AbortError';
  assertMapped(abort, 502, 'UPSTREAM_ERROR');
  const undici = new TypeError('fetch failed');
  undici.cause = new Error('connect ECONNREFUSED SECRET_URL');
  assertMapped(undici, 502, 'UPSTREAM_ERROR');
  const guard = new Error('Blocked upstream URL SECRET_URL');
  guard.code = 'GUARD_BLOCKED';
  assertMapped(guard, 502, 'UPSTREAM_ERROR');
  assertMapped(null, 502, 'UPSTREAM_ERROR');
  assertMapped({ message: 'weird SECRET_URL' }, 502, 'UPSTREAM_ERROR');
  assertMapped(new Error('Server returned error: Internal SECRET_URL'), 502, 'UPSTREAM_ERROR');
  assertMapped(new Error('Empty response'), 502, 'UPSTREAM_ERROR');
});

test('mapMegaError: AppError passes through unchanged', () => {
  const original = new AppError(422, 'NO_PLAYABLE_VIDEOS', 'safe');
  assert.equal(mapMegaError(original), original);
});

test('clampRetryAfter', () => {
  assert.equal(clampRetryAfter(undefined, 60), 60);
  assert.equal(clampRetryAfter(null, 60), 60);
  assert.equal(clampRetryAfter('', 60), 60);
  assert.equal(clampRetryAfter('abc', 60), 60);
  assert.equal(clampRetryAfter(0, 60), 1);
  assert.equal(clampRetryAfter(-10, 60), 1);
  assert.equal(clampRetryAfter(12.6, 60), 13);
  assert.equal(clampRetryAfter('45', 60), 45);
  assert.equal(clampRetryAfter(1e9, 60), 3600);
  assert.equal(clampRetryAfter(Infinity, 60), 60);
});
