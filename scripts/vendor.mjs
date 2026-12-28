// Copies pinned player dist assets from node_modules into public/vendor.
// Idempotent: safe to run repeatedly after npm install.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PLAYS = [
  { from: 'node_modules/plyr/dist/plyr.min.js', to: 'vendor/plyr/plyr.min.js', stripMaps: true },
  { from: 'node_modules/plyr/dist/plyr.css', to: 'vendor/plyr/plyr.css', stripMaps: true },
  { from: 'node_modules/plyr/dist/plyr.svg', to: 'vendor/plyr/plyr.svg' },
  { from: 'node_modules/plyr/LICENSE.md', to: 'vendor/plyr/LICENSE.md' },
  {
    from: 'node_modules/video.js/dist/video.min.js',
    to: 'vendor/videojs/video.min.js',
    stripMaps: true,
  },
  {
    from: 'node_modules/video.js/dist/video-js.min.css',
    to: 'vendor/videojs/video-js.min.css',
    stripMaps: true,
  },
  { from: 'node_modules/video.js/LICENSE', to: 'vendor/videojs/LICENSE' },
  {
    from: 'node_modules/artplayer/dist/artplayer.js',
    to: 'vendor/artplayer/artplayer.js',
    stripMaps: true,
  },
];

const ART_PLAYER_LICENSE_URL =
  'https://raw.githubusercontent.com/zhw2590582/ArtPlayer/5.4.0/LICENSE';

// Tiny valid H.264 baseline MP4 (32x18, 0.2s) used as a fallback if ffmpeg is
// unavailable when public/vendor is rebuilt. The file in public/vendor/plyr was
// generated with ffmpeg 8.1.2.
const BLANK_MP4_FALLBACK_BASE64 =
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMtbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAld0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAASAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAAAAABAAAAAAHPbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAACABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABem1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAATpzdGJsAAAAunN0c2QAAAAAAAAAAQAAAKphdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAEgBIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAAMGF2Y0MBQsAe/+EAGGdCwB7ZCX4jARAAAAMAEAAAAwFA8WLkgAEABWjLg8sgAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAZoAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAIAAAQAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAIAAAABAAAAHHN0c3oAAAAAAAAAAAAAAAIAAAKGAAAACgAAABRzdGNvAAAAAAAAAAEAAANdAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2Mi4xMi4xMDIAAAAIZnJlZQAAAphtZGF0AAACcQYF//9t3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMyAwNDgwY2IwIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTAgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MToweDExMSBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49MTAgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAANZYiEDvJigAC+/J114AAAAAZBmjgb5YA=';

const BLANK_MP4_ARGS = [
  '-y',
  '-hide_banner',
  '-loglevel',
  'error',
  '-f',
  'lavfi',
  '-i',
  'color=c=black:s=32x18:r=10:d=0.2',
  '-c:v',
  'libx264',
  '-profile:v',
  'baseline',
  '-level',
  '3.0',
  '-pix_fmt',
  'yuv420p',
  '-movflags',
  '+faststart',
  '-an',
];

function stripSourceMapComments(text) {
  return text
    .replace(/\/\/[#@]\s*sourceMappingURL=[^\r\n]*/g, '')
    .replace(/\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\//g, '');
}

async function copyAsset(entry) {
  const src = path.join(rootDir, entry.from);
  let input;
  try {
    input = await fsp.readFile(src);
  } catch {
    throw new Error(`Missing vendored source ${entry.from}; run npm install first.`);
  }

  let output = input;
  if (entry.stripMaps) {
    const text = input.toString('utf8');
    const stripped = stripSourceMapComments(text);
    if (stripped.includes('sourceMappingURL')) {
      throw new Error(`Could not strip sourceMappingURL from ${entry.from}`);
    }
    if (entry.to.endsWith('video-js.min.css') && !stripped.includes('data:application/font')) {
      throw new Error('Video.js stylesheet is missing its embedded icon font data URI.');
    }
    output = Buffer.from(stripped, 'utf8');
  }

  const dest = path.join(rootDir, 'public', entry.to);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.writeFile(dest, output);
  return output.length;
}

async function ensureBlankMp4() {
  const dest = path.join(rootDir, 'public', 'vendor', 'plyr', 'blank.mp4');
  try {
    const existing = await fsp.stat(dest);
    if (existing.isFile() && existing.size > 100) return existing.size;
  } catch {
    // generate below
  }
  await fsp.mkdir(path.dirname(dest), { recursive: true });

  let generated = false;
  try {
    const result = spawnSync('ffmpeg', [...BLANK_MP4_ARGS, dest], { stdio: 'ignore' });
    if (result.status === 0) {
      const ok = await fsp.stat(dest).catch(() => null);
      generated = !!(ok && ok.isFile() && ok.size > 100);
    }
  } catch {
    generated = false;
  }

  if (!generated) {
    await fsp.writeFile(dest, Buffer.from(BLANK_MP4_FALLBACK_BASE64, 'base64'));
  }
  const finalStat = await fsp.stat(dest);
  return finalStat.size;
}

async function ensureArtPlayerLicense() {
  const dest = path.join(rootDir, 'public', 'vendor', 'artplayer', 'LICENSE');
  try {
    const existing = await fsp.readFile(dest, 'utf8');
    if (existing.includes('MIT License') && existing.length > 100) {
      return { bytes: Buffer.byteLength(existing), source: 'local' };
    }
  } catch {
    // fetch below
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(ART_PLAYER_LICENSE_URL, {
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const text = await response.text();
    if (!text.includes('MIT License') || !text.includes('Harvey Zhao')) {
      throw new Error('unexpected license contents');
    }
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, text, 'utf8');
    return { bytes: Buffer.byteLength(text), source: 'fetched' };
  } catch (error) {
    const reason = error && error.name === 'AbortError' ? 'timeout' : 'network error';
    throw new Error(
      `Could not fetch the ArtPlayer 5.4.0 LICENSE (${reason}). ` +
        `Download ${ART_PLAYER_LICENSE_URL} to public/vendor/artplayer/LICENSE manually.`
    );
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const results = [];
  for (const entry of PLAYS) {
    const bytes = await copyAsset(entry);
    results.push(`copied  ${entry.to} (${bytes} bytes)`);
  }

  const blankBytes = await ensureBlankMp4();
  results.push(`ensured vendor/plyr/blank.mp4 (${blankBytes} bytes)`);

  const license = await ensureArtPlayerLicense();
  results.push(`ensured vendor/artplayer/LICENSE (${license.bytes} bytes, ${license.source})`);

  console.log(results.join('\n'));
  console.log('Vendored assets are up to date under public/vendor/.');
}

await main();
