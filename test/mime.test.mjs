import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeMedia, contentDisposition } from '../src/mime.mjs';

test('describeMedia: playable video extensions', () => {
  assert.deepEqual(describeMedia('clip.mp4'), { mime: 'video/mp4', playable: true });
  assert.deepEqual(describeMedia('clip.M4V'), { mime: 'video/mp4', playable: true });
  assert.deepEqual(describeMedia('clip.webm'), { mime: 'video/webm', playable: true });
  assert.deepEqual(describeMedia('clip.ogv'), { mime: 'video/ogg', playable: true });
  assert.deepEqual(describeMedia('clip.WEBM'), { mime: 'video/webm', playable: true });

  const mov = describeMedia('clip.mov');
  assert.equal(mov.mime, 'video/quicktime');
  assert.equal(mov.playable, true);
  assert.match(mov.warning, /QuickTime/i);

  const ogg = describeMedia('clip.ogg');
  assert.equal(ogg.mime, 'video/ogg');
  assert.equal(ogg.playable, true);
  assert.match(ogg.warning, /audio/i);
});

test('describeMedia: recognized unplayable video containers', () => {
  for (const [name, mime] of [
    ['a.mkv', 'video/x-matroska'],
    ['a.avi', 'video/x-msvideo'],
    ['a.wmv', 'video/x-ms-wmv'],
    ['a.flv', 'video/x-flv'],
    ['a.mpg', 'video/mpeg'],
    ['a.mpeg', 'video/mpeg'],
    ['a.ts', 'video/mp2t'],
    ['a.m2ts', 'video/mp2t'],
    ['a.3gp', 'video/3gpp'],
  ]) {
    const info = describeMedia(name);
    assert.ok(info, name);
    assert.equal(info.playable, false, name);
    assert.equal(info.mime, mime, name);
    assert.equal(typeof info.reason, 'string', name);
    assert.ok(info.reason.length > 5, name);
  }
  assert.equal(describeMedia('A.MKV').playable, false);
});

test('describeMedia: non-video and edge names return null', () => {
  for (const name of [
    'notes.txt',
    'image.jpg',
    'song.mp3',
    'archive.zip',
    'noext',
    '.mp4',
    'file.',
    '',
    null,
    undefined,
    'folder.mp4/file',
    'weird.mp4.txt',
  ]) {
    assert.equal(describeMedia(name), null, String(name));
  }
  // Path-like names use the basename.
  assert.deepEqual(describeMedia('dir/sub/clip.mp4'), { mime: 'video/mp4', playable: true });
  assert.deepEqual(describeMedia('dir\\sub\\clip.webm'), { mime: 'video/webm', playable: true });
});

test('contentDisposition: basic formatting', () => {
  const v = contentDisposition('My Video.mp4');
  assert.match(v, /^inline; filename="My Video\.mp4"; filename\*=UTF-8''My%20Video\.mp4$/);
});

test('contentDisposition: strips header injection and unsafe characters', () => {
  const evil = 'evil"\r\nX-Injected: 1\\path/video.mp4';
  const v = contentDisposition(evil);
  assert.equal(/[\r\n]/.test(v), false);
  assert.equal(v.includes('"X-Injected'), false);
  assert.equal(v.split('\r').length, 1);
  assert.equal(v.split('\n').length, 1);
  // Only the two quoting delimiters around the fallback filename remain.
  assert.equal(v.includes('\\'), false);
  const fallback = /filename="([^"]*)"/.exec(v)[1];
  assert.equal(/["\\/\x00-\x1f\x7f]/.test(fallback), false);
  assert.ok(fallback.includes('video.mp4'));
});

test('contentDisposition: unicode and RFC 5987 encoding', () => {
  const v = contentDisposition('日本語 (テスト)*\'.mp4');
  const fallback = /filename="([^"]*)"/.exec(v)[1];
  assert.equal(/[^\x20-\x7e]/.test(fallback), false);
  assert.ok(fallback.endsWith('.mp4'));
  const encoded = /filename\*=UTF-8''(.*)$/.exec(v)[1];
  assert.equal(encoded.includes("'"), false);
  assert.equal(encoded.includes('('), false);
  assert.equal(encoded.includes(')'), false);
  assert.equal(encoded.includes('*'), false);
  assert.equal(decodeURIComponent(encoded), '日本語 (テスト)*\'.mp4');
});

test('contentDisposition: control characters, empty, and long names', () => {
  const ctl = contentDisposition('\u0000\u0001\u001f.mp4');
  assert.equal(/[\x00-\x1f\x7f]/.test(ctl), false);
  const empty = contentDisposition('');
  assert.match(empty, /filename="video"/);
  const long = contentDisposition('a'.repeat(5000) + '.mp4');
  assert.ok(long.length < 2000);
  assert.ok(/filename="[^"]{1,120}"/.test(long));
});

test('contentDisposition: lone surrogates do not throw', () => {
  const v = contentDisposition('bad\ud800name.mp4');
  assert.equal(typeof v, 'string');
  const encoded = /filename\*=UTF-8''(.*)$/.exec(v)[1];
  assert.equal(encoded.includes('%EF%BF%BD'), true);
});
