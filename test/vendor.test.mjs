import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicPath = (...parts) => path.join(ROOT, 'public', ...parts);

const REQUIRED_FILES = [
  ['index.html', 100],
  ['favicon.svg', 100],
  ['vendor/plyr/plyr.min.js', 50_000],
  ['vendor/plyr/plyr.css', 10_000],
  ['vendor/plyr/plyr.svg', 1_000],
  ['vendor/plyr/blank.mp4', 500],
  ['vendor/plyr/LICENSE.md', 500],
  ['vendor/videojs/video.min.js', 100_000],
  ['vendor/videojs/video-js.min.css', 20_000],
  ['vendor/videojs/LICENSE', 500],
  ['vendor/artplayer/artplayer.js', 50_000],
  ['vendor/artplayer/LICENSE', 500],
];

test('required public and vendored files exist with non-trivial sizes', () => {
  for (const [rel, minBytes] of REQUIRED_FILES) {
    const full = publicPath(rel);
    const stat = fs.statSync(full);
    assert.equal(stat.isFile(), true, `${rel} should be a file`);
    assert.ok(stat.size >= minBytes, `${rel} is ${stat.size} bytes, expected >= ${minBytes}`);
  }
});

test('vendored JS/CSS carry no sourceMappingURL comments and Video.js embeds its font', () => {
  const jsCss = [
    'vendor/plyr/plyr.min.js',
    'vendor/plyr/plyr.css',
    'vendor/videojs/video.min.js',
    'vendor/videojs/video-js.min.css',
    'vendor/artplayer/artplayer.js',
  ];
  for (const rel of jsCss) {
    const text = fs.readFileSync(publicPath(rel), 'utf8');
    assert.equal(text.includes('sourceMappingURL'), false, `${rel} still references a source map`);
  }
  const videoJsCss = fs.readFileSync(publicPath('vendor/videojs/video-js.min.css'), 'utf8');
  assert.match(videoJsCss, /url\(data:application\/font-woff[^)]*base64,/);
});

test('blank.mp4 is a tiny valid MP4 and bundled license files are present', () => {
  const mp4 = fs.readFileSync(publicPath('vendor/plyr/blank.mp4'));
  assert.ok(mp4.length > 500 && mp4.length < 100_000);
  assert.equal(mp4.subarray(4, 8).toString('ascii'), 'ftyp');
  assert.ok(mp4.includes(Buffer.from('moov')));
  assert.ok(mp4.includes(Buffer.from('mdat')));

  const plyrLicense = fs.readFileSync(publicPath('vendor/plyr/LICENSE.md'), 'utf8');
  assert.match(plyrLicense, /MIT/);
  const videoJsLicense = fs.readFileSync(publicPath('vendor/videojs/LICENSE'), 'utf8');
  assert.match(videoJsLicense, /Apache License/);
  const artLicense = fs.readFileSync(publicPath('vendor/artplayer/LICENSE'), 'utf8');
  assert.match(artLicense, /MIT License/);
  assert.match(artLicense, /Harvey Zhao/);

  const html = fs.readFileSync(publicPath('index.html'), 'utf8');
  assert.match(html, /MegaVidPlayer/);
});
