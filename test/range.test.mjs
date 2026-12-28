import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRange } from '../src/range.mjs';

test('parseRange: missing/empty header is full', () => {
  assert.deepEqual(parseRange(undefined, 100), { kind: 'full' });
  assert.deepEqual(parseRange(null, 100), { kind: 'full' });
  assert.deepEqual(parseRange('', 100), { kind: 'full' });
  assert.deepEqual(parseRange('   ', 100), { kind: 'full' });
  assert.deepEqual(parseRange(undefined, 0), { kind: 'full' });
});

test('parseRange: single byte 0-0', () => {
  assert.deepEqual(parseRange('bytes=0-0', 100), { kind: 'partial', start: 0, end: 0 });
  assert.deepEqual(parseRange('bytes=0-0', 1), { kind: 'partial', start: 0, end: 0 });
});

test('parseRange: open ended', () => {
  assert.deepEqual(parseRange('bytes=0-', 100), { kind: 'partial', start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=42-', 100), { kind: 'partial', start: 42, end: 99 });
  assert.deepEqual(parseRange('bytes=99-', 100), { kind: 'partial', start: 99, end: 99 });
});

test('parseRange: unaligned and multi-boundary slices', () => {
  assert.deepEqual(parseRange('bytes=17-100', 1000), { kind: 'partial', start: 17, end: 100 });
  assert.deepEqual(parseRange('bytes=7-15', 1000), { kind: 'partial', start: 7, end: 15 });
  assert.deepEqual(parseRange('bytes=16-31', 32), { kind: 'partial', start: 16, end: 31 });
});

test('parseRange: clamp end beyond size', () => {
  assert.deepEqual(parseRange('bytes=10-9999', 100), { kind: 'partial', start: 10, end: 99 });
  assert.deepEqual(parseRange('bytes=0-99', 100), { kind: 'partial', start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=0-100', 100), { kind: 'partial', start: 0, end: 99 });
});

test('parseRange: suffix ranges', () => {
  assert.deepEqual(parseRange('bytes=-1', 100), { kind: 'partial', start: 99, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { kind: 'partial', start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-100', 100), { kind: 'partial', start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=-1000', 100), { kind: 'partial', start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=-0', 100), { kind: 'unsatisfiable' });
});

test('parseRange: unsatisfiable', () => {
  assert.deepEqual(parseRange('bytes=100-', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=100-200', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=50-49', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=99999999999999999999999999-', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=99999999999999999999999999-999999999999999999999999999', 100), { kind: 'unsatisfiable' });
});

test('parseRange: huge values handled with exact math', () => {
  assert.deepEqual(parseRange('bytes=0-999999999999999999999999999999999999999999', 100), {
    kind: 'partial',
    start: 0,
    end: 99,
  });
  assert.deepEqual(parseRange('bytes=-999999999999999999999999999999999999999999', 100), {
    kind: 'partial',
    start: 0,
    end: 99,
  });
  assert.deepEqual(
    parseRange('bytes=9007199254740993-9007199254740995', Number.MAX_SAFE_INTEGER),
    { kind: 'unsatisfiable' }
  );
  assert.deepEqual(
    parseRange('bytes=9007199254740990-9007199254740993', Number.MAX_SAFE_INTEGER),
    { kind: 'partial', start: 9007199254740990, end: 9007199254740990 }
  );
});

test('parseRange: malformed and multi-range are ignored', () => {
  for (const bad of [
    'bytes=',
    'bytes=-',
    'bytes=abc-def',
    'bytes=0',
    'bytes=0-1,3-4',
    'bytes=0-1, 3-4',
    'items=0-1',
    'bytes = 0-1-2',
    'bytes=--1',
    'chars=0-1',
    'bytes= 0 - 1',
    'bytes=0-1,',
    'bytes=+0-1',
  ]) {
    assert.deepEqual(parseRange(bad, 100), { kind: 'ignore' }, bad);
  }
  assert.deepEqual(parseRange('bytes=a-b, c-d', 100), { kind: 'ignore' });
});

test('parseRange: empty file semantics', () => {
  assert.deepEqual(parseRange(undefined, 0), { kind: 'full' });
  assert.deepEqual(parseRange('bytes=0-0', 0), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=0-', 0), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=-1', 0), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=-0', 0), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=1-2', 0), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=0-1,2-3', 0), { kind: 'ignore' });
  assert.deepEqual(parseRange('garbage', 0), { kind: 'ignore' });
  assert.deepEqual(parseRange('bytes=abc', 0), { kind: 'ignore' });
});

test('parseRange: case-insensitive unit and surrounding whitespace', () => {
  assert.deepEqual(parseRange('  bytes=0-0  ', 10), { kind: 'partial', start: 0, end: 0 });
  assert.deepEqual(parseRange('BYTES=2-3', 10), { kind: 'partial', start: 2, end: 3 });
});

test('parseRange: rejects invalid sizes', () => {
  assert.throws(() => parseRange('bytes=0-1', -1), RangeError);
  assert.throws(() => parseRange('bytes=0-1', 1.5), RangeError);
  assert.throws(() => parseRange('bytes=0-1', NaN), RangeError);
  assert.throws(() => parseRange('bytes=0-1', '10'), RangeError);
});
