import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenStore, TOKEN_RE, isValidToken } from '../src/tokens.mjs';

function makeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
    },
  };
}

test('token format: 43 base64url chars', () => {
  const clock = makeClock();
  const store = new TokenStore({ now: clock.now, cleanupIntervalMs: 0 });
  const token = store.create({ name: 'a.mp4' });
  assert.equal(token.length, 43);
  assert.match(token, TOKEN_RE);
  assert.equal(isValidToken(token), true);
  assert.equal(isValidToken('short'), false);
  assert.equal(isValidToken(token + 'A'), false);
  assert.equal(isValidToken(null), false);
  assert.equal(isValidToken(123), false);
  assert.equal(store.get(token).name, 'a.mp4');
  store.close();
});

test('unknown, malformed, and expired tokens return null', () => {
  const clock = makeClock();
  const store = new TokenStore({ idleTtlMs: 1000, absoluteTtlMs: 10_000, now: clock.now, cleanupIntervalMs: 0 });
  assert.equal(store.get('nope'), null);
  assert.equal(store.get('../etc/passwd'), null);
  const token = store.create({ name: 'a' });
  assert.notEqual(store.get(token), null);
  clock.advance(999);
  assert.equal(store.sweep(), 0);
  // get() refreshes lastAccess, so age restarts from this access
  assert.notEqual(store.get(token), null);
  clock.advance(1000);
  assert.equal(store.get(token), null);
  assert.equal(store.size, 0);
  store.close();
});

test('idle TTL refreshes on access', () => {
  const clock = makeClock();
  const store = new TokenStore({ idleTtlMs: 1000, absoluteTtlMs: 100_000, now: clock.now, cleanupIntervalMs: 0 });
  const token = store.create({ name: 'a' });
  clock.advance(900);
  assert.notEqual(store.get(token), null);
  clock.advance(900);
  assert.notEqual(store.get(token), null);
  clock.advance(1000);
  assert.equal(store.get(token), null);
  store.close();
});

test('absolute TTL expires even with constant access', () => {
  const clock = makeClock();
  const store = new TokenStore({ idleTtlMs: 1000, absoluteTtlMs: 5000, now: clock.now, cleanupIntervalMs: 0 });
  const token = store.create({ name: 'a' });
  for (let i = 0; i < 4; i++) {
    clock.advance(900);
    assert.notEqual(store.get(token), null);
  }
  clock.advance(1500); // total 5100
  assert.equal(store.get(token), null);
  store.close();
});

test('active token does not idle-expire mid-playback; absolute TTL still applies', () => {
  const clock = makeClock();
  const store = new TokenStore({ idleTtlMs: 1000, absoluteTtlMs: 5000, now: clock.now, cleanupIntervalMs: 0 });
  const token = store.create({ name: 'a' });
  const acq = store.acquire(token);
  assert.equal(acq.ok, true);
  clock.advance(2000); // past idle TTL while active
  assert.equal(store.sweep(), 0);
  assert.equal(store.activeCount, 1);
  assert.equal(store.acquire(token).ok, true);
  clock.advance(3100); // total 5100 -> absolute expired while active
  assert.deepEqual(store.acquire(token), { ok: false, reason: 'not_found' });
  assert.equal(store.get(token), null);
  // Active streams keep their record until release.
  assert.equal(store.size, 1);
  assert.equal(store.release(token), true);
  assert.equal(store.activeCount, 1);
  assert.equal(store.size, 1);
  assert.equal(store.release(token), true);
  assert.equal(store.activeCount, 0);
  assert.equal(store.size, 0);
  store.close();
});

test('release updates lastAccess so idle window restarts', () => {
  const clock = makeClock();
  const store = new TokenStore({ idleTtlMs: 1000, absoluteTtlMs: 100_000, now: clock.now, cleanupIntervalMs: 0 });
  const token = store.create({ name: 'a' });
  assert.equal(store.acquire(token).ok, true);
  clock.advance(5000);
  assert.equal(store.release(token), true);
  clock.advance(999);
  assert.equal(store.sweep(), 0);
  assert.equal(store.size, 1);
  clock.advance(1);
  assert.equal(store.get(token), null);
  store.close();
});

test('per-token active cap of 6', () => {
  const store = new TokenStore({ now: makeClock().now, cleanupIntervalMs: 0 });
  const token = store.create({ name: 'a' });
  for (let i = 0; i < 6; i++) assert.equal(store.acquire(token).ok, true);
  assert.deepEqual(store.acquire(token), { ok: false, reason: 'token_limit' });
  assert.equal(store.activeCount, 6);
  assert.equal(store.release(token), true);
  assert.equal(store.acquire(token).ok, true);
  store.close();
});

test('global active cap of 32 across tokens', () => {
  const store = new TokenStore({ now: makeClock().now, cleanupIntervalMs: 0 });
  const tokens = Array.from({ length: 6 }, (_, i) => store.create({ name: `f${i}` }));
  let acquired = 0;
  for (const token of tokens) {
    for (let i = 0; i < 6; i++) {
      if (store.acquire(token).ok) acquired += 1;
    }
  }
  assert.equal(acquired, 32);
  assert.equal(store.activeCount, 32);
  const t0 = tokens[0];
  // tokens[5] has 2 active (<6) but the global cap is full
  assert.deepEqual(store.acquire(tokens[5]), { ok: false, reason: 'global_limit' });
  // releasing one frees both per-token and global slots
  assert.equal(store.release(t0), true);
  assert.equal(store.activeCount, 31);
  const res = store.acquire(tokens[5]);
  assert.equal(res.ok, true);
  assert.equal(store.activeCount, 32);
  // tokens[0] now has 5 (<6) while the global cap is full again
  assert.deepEqual(store.acquire(t0), { ok: false, reason: 'global_limit' });
  // tokens[5] now has 3 active; releasing never drops below zero
  assert.equal(store.release(tokens[5]), true);
  assert.equal(store.release(tokens[5]), true);
  assert.equal(store.release(tokens[5]), true);
  assert.equal(store.release(tokens[5]), false);
  assert.equal(store.activeCount, 29);
  assert.equal(store.release('x'.repeat(43)), false);
  store.close();
});

test('acquire enforces per-token limit before global limit', () => {
  const store = new TokenStore({ maxActivePerToken: 1, maxActiveGlobal: 1, now: makeClock().now, cleanupIntervalMs: 0 });
  const a = store.create({ name: 'a' });
  const b = store.create({ name: 'b' });
  assert.equal(store.acquire(a).ok, true);
  assert.deepEqual(store.acquire(a), { ok: false, reason: 'token_limit' });
  assert.deepEqual(store.acquire(b), { ok: false, reason: 'global_limit' });
  assert.deepEqual(store.acquire('x'.repeat(43)), { ok: false, reason: 'not_found' });
  assert.deepEqual(store.acquire('bad'), { ok: false, reason: 'not_found' });
  store.close();
});

test('sweep removes only inactive expired tokens', () => {
  const clock = makeClock();
  const store = new TokenStore({ idleTtlMs: 1000, absoluteTtlMs: 5000, now: clock.now, cleanupIntervalMs: 0 });
  const idle = store.create({ name: 'idle' });
  const active = store.create({ name: 'active' });
  assert.equal(store.acquire(active).ok, true);
  clock.advance(2000);
  assert.equal(store.sweep(), 1);
  assert.equal(store.get(idle), null);
  assert.notEqual(store.get(active), null);
  assert.equal(store.size, 1);
  store.close();
});

test('cleanup interval runs automatically and does not keep the event loop alive', async () => {
  const clock = makeClock();
  const store = new TokenStore({ idleTtlMs: 1000, absoluteTtlMs: 5000, now: clock.now, cleanupIntervalMs: 10 });
  store.create({ name: 'a' });
  clock.advance(5000);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(store.size, 0);
  store.close();
});

test('custom TTLs and caps are honored; entries are retained by reference', () => {
  const store = new TokenStore({
    idleTtlMs: 50,
    absoluteTtlMs: 200,
    maxActivePerToken: 2,
    maxActiveGlobal: 3,
    now: makeClock().now,
    cleanupIntervalMs: 0,
  });
  const entry = { marker: Symbol('m') };
  const t = store.create(entry);
  assert.equal(store.get(t), entry);
  assert.equal(store.acquire(t).entry, entry);
  assert.equal(store.acquire(t).ok, true);
  assert.equal(store.acquire(t).ok, false);
  store.close();
});
