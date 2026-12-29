// Copies the shared vendor assets, player stylesheet and the megajs browser
// bundle into website/public/player/ so the hosted player ships the exact
// same pinned files as the local app.
//
// The hosted-only source files (index.html, app.js, resolve.js, sw.js) live
// under website/public/player/ and are maintained by hand; this script never
// overwrites them.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const playerDir = path.join(rootDir, 'website', 'public', 'player');

const COPIES = [
  // Player vendor assets, already stripped and pinned under public/vendor.
  { from: 'public/vendor/plyr/plyr.min.js', to: 'vendor/plyr/plyr.min.js' },
  { from: 'public/vendor/plyr/plyr.css', to: 'vendor/plyr/plyr.css' },
  { from: 'public/vendor/plyr/plyr.svg', to: 'vendor/plyr/plyr.svg' },
  { from: 'public/vendor/plyr/blank.mp4', to: 'vendor/plyr/blank.mp4' },
  { from: 'public/vendor/plyr/LICENSE.md', to: 'vendor/plyr/LICENSE.md' },
  { from: 'public/vendor/videojs/video.min.js', to: 'vendor/videojs/video.min.js' },
  { from: 'public/vendor/videojs/video-js.min.css', to: 'vendor/videojs/video-js.min.css' },
  { from: 'public/vendor/videojs/LICENSE', to: 'vendor/videojs/LICENSE' },
  { from: 'public/vendor/artplayer/artplayer.js', to: 'vendor/artplayer/artplayer.js' },
  { from: 'public/vendor/artplayer/LICENSE', to: 'vendor/artplayer/LICENSE' },
  // megajs browser ES module used by the hosted player for in-page resolution.
  {
    from: 'node_modules/megajs/dist/main.browser-es.mjs',
    to: 'vendor/megajs/main.browser-es.mjs',
    text: true,
  },
  // Shared player stylesheet (verbatim copy of the local app stylesheet).
  { from: 'public/styles.css', to: 'styles.css' },
];

async function main() {
  const lines = [];
  for (const entry of COPIES) {
    const src = path.join(rootDir, entry.from);
    let input;
    try {
      input = await fs.readFile(src);
    } catch {
      throw new Error(`Missing source ${entry.from}; run npm install / npm run vendor first.`);
    }
    if (entry.text && input.toString('utf8').includes('sourceMappingURL')) {
      throw new Error(`Unexpected sourceMappingURL in ${entry.from}`);
    }
    const dest = path.join(playerDir, entry.to);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, input);
    lines.push(`copied  ${entry.from} -> website/public/player/${entry.to} (${input.length} bytes)`);
  }
  console.log(lines.join('\n'));
  console.log('Hosted player vendor assets are up to date under website/public/player/.');
}

await main();
