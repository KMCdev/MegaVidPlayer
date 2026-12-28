import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSupportedNode } from '../src/node-version.mjs';

test('isSupportedNode: accepts 22.18+, 24.11+ and newer even majors', () => {
  for (const version of [
    '22.18.0',
    '22.18.1',
    '22.19.0',
    '22.99.0',
    '24.11.0',
    '24.11.1',
    '24.15.0',
    '24.99.9',
    '25.0.0',
    '26.0.0',
    'v24.15.0',
  ]) {
    assert.equal(isSupportedNode(version), true, version);
  }
});

test('isSupportedNode: rejects old 22, every 23.x, old 24 and older majors', () => {
  for (const version of [
    '22.17.9',
    '22.17.0',
    '23.0.0',
    '23.5.0',
    '23.11.1',
    '24.0.0',
    '24.10.9',
    '21.99.0',
    '20.18.0',
    '18.20.0',
    '16.20.0',
  ]) {
    assert.equal(isSupportedNode(version), false, version);
  }
});

test('isSupportedNode: rejects malformed and non-string values', () => {
  for (const version of [
    '',
    '24',
    '24.15',
    '24.15.0-rc.1',
    'v24.15',
    '24.15.0.1',
    'abc',
    null,
    undefined,
    24,
    {},
    ['24.15.0'],
  ]) {
    assert.equal(isSupportedNode(version), false, String(version));
  }
  assert.equal(isSupportedNode(' 24.15.0 '), true);
});
