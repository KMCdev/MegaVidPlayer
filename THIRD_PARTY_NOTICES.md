# Third-Party Notices

MegaVidPlayer bundles the browser assets below under `public/vendor/` and
`website/public/player/vendor/` and uses `megajs` at runtime (in the Node.js
app and, as its browser build, in the hosted player). All third-party
components remain under their own licenses.

## Runtime dependency

### megajs 1.3.10

- License: MIT
- Source: https://github.com/qgustavor/mega (npm package `megajs@1.3.10`)
- Where it ships:
  - Local Node.js app: loaded from `node_modules/` (pinned in
    `package-lock.json`); nothing from megajs is copied into `public/vendor/`.
  - Hosted player: `website/public/player/vendor/megajs/main.browser-es.mjs` —
    the browser ES module build from
    `node_modules/megajs/dist/main.browser-es.mjs`, synced by
    `scripts/sync-player.mjs` and served to the browser at `/player/`.
- Notes: Unofficial JavaScript SDK for MEGA. The upstream project was archived on
  2026-12-16. In the optional local app it runs on the server to resolve share
  links and stream/decrypt media in memory. The hosted player loads the
  browser build (`main.browser-es.mjs`) to resolve share links and decrypt
  file/folder attributes in page memory; the Service Worker then decrypts
  media ranges fetched from MEGA's CDN with WebCrypto (AES-128-CTR). The
  bundle is pinned to the same `megajs@1.3.10` package and is not modified
  (its `sourceMappingURL`-free build is copied verbatim; the sync script
  refuses a bundle that mentions `sourceMappingURL`).
- Known quirks contained by MegaVidPlayer (the package itself is used
  unchanged, pinned at 1.3.10):
  - Non-2xx API responses are surfaced only as
    `Error("Server returned error: <statusText>")`; `src/mega.mjs` (local app)
    and `website/public/player/resolve.js` (hosted player) map that status text
    (429 / 503 / 504 / generic 502) without forwarding raw text.
  - The multi-connection download path has no abort signal for in-flight chunk
    fetches, so stopping a stream cannot cancel a fetch already in progress;
    those fetches are bounded by the per-stream stall timeout and their
    rejections are consumed.
  - Malformed folder listings can leave an unhandled rejection behind; in the
    local app `src/unhandled-rejections.mjs` (installed by `server.mjs`)
    contains it with a fixed log line that never includes URLs, keys, tokens or
    raw errors, and the hosted player's `resolve.js` catches resolution
    failures.
  - `File.download` treats `options.end || null` as absent for `end: 0`, so
    ranges whose last byte is 0 are widened to a non-zero end before reaching
    the library.
  - `File.loadMetadata` sets `this.size = opt.s || 0`, so a missing folder-node
    `s` field becomes `0` and cannot be told apart from a genuine zero-byte
    file; MegaVidPlayer rejects every invalid non-zero size it can still see
    (strings, negatives, fractions, unsafe integers).
- Runtime transitive dependencies resolved in `package-lock.json`:
  - `pumpify@2.0.1` (MIT) with its own transitive dependencies (`duplexify`,
    `pump`, `readable-stream`, `end-of-stream`, `inherits`, `stream-shift`,
    `once`, `wrappy`, `safe-buffer`, `string_decoder`, `util-deprecate`)
  - `stream-skip@1.0.3` (MIT)
- These are the only runtime dependencies; there is no web framework.

## Vendored browser assets

Each player below is vendored under `public/vendor/` for the local app and
copied (with its license file) to `website/public/player/vendor/` by
`scripts/sync-player.mjs` for the hosted player at `/player/`.

### Plyr 3.8.5

- License: MIT (license text vendored at `public/vendor/plyr/LICENSE.md`)
- Source: https://github.com/sampotts/plyr (npm package `plyr@3.8.5`)
- Files:
  - `public/vendor/plyr/plyr.min.js`
  - `public/vendor/plyr/plyr.css`
  - `public/vendor/plyr/plyr.svg`
  - `public/vendor/plyr/LICENSE.md`
  - `public/vendor/plyr/blank.mp4`
- Notes: npm marks `plyr@3.8.5` as deprecated (security updates only) and points
  users toward Video.js 10 for new projects. It is pinned here for the player
  picker. `blank.mp4` is a tiny H.264 baseline MP4 (32x18, 0.2s) generated
  locally with ffmpeg for Plyr's destroy/reset behavior; the ffmpeg binary is
  not distributed. `//# sourceMappingURL` comments were stripped from the
  copied JS/CSS so browsers do not request missing map files. MegaVidPlayer's
  Node.js engine range (`^22.18.0 || >=24.11.0`) is aligned with the range
  Plyr's own package declares; odd-numbered Node 23.x is excluded.

### Video.js 8.24.1

- License: Apache-2.0 (license text vendored at `public/vendor/videojs/LICENSE`)
- Source: https://github.com/videojs/video.js (npm package `video.js@8.24.1`)
- Files:
  - `public/vendor/videojs/video.min.js`
  - `public/vendor/videojs/video-js.min.css`
  - `public/vendor/videojs/LICENSE`
- Notes: Pinned to 8.24.1 while the current Video.js major line is 10.x
  (used for its 8.x API). The icon font is embedded in `video-js.min.css` as a
  base64 data URI; no separate font file is required. Any
  `sourceMappingURL` comments were stripped from the copied JS/CSS.

### ArtPlayer 5.4.0

- License: MIT (license text vendored at `public/vendor/artplayer/LICENSE`)
- Source: https://github.com/zhw2590582/ArtPlayer (npm package
  `artplayer@5.4.0`)
- Files:
  - `public/vendor/artplayer/artplayer.js`
  - `public/vendor/artplayer/LICENSE`
- Notes: The npm tarball for `artplayer@5.4.0` ships without a LICENSE file; the
  license text in `public/vendor/artplayer/LICENSE` was fetched from the
  official repository at tag `5.4.0`:
  https://raw.githubusercontent.com/zhw2590582/ArtPlayer/5.4.0/LICENSE
  Any `sourceMappingURL` comments were stripped from the copied JS.

## Development-only tools

### @playwright/test 1.66.1

- License: Apache-2.0 (package `@playwright/test`, with `playwright` and
  `playwright-core` as its own dependencies)
- Source: https://github.com/microsoft/playwright (npm package
  `@playwright/test@1.66.1`)
- Used only as a development dependency to run the browser E2E suite in
  `test/e2e/` (`npm run test:e2e`). The suite drives the system-installed Google
  Chrome (`channel: 'chrome'`); no Playwright browser binaries are downloaded or
  bundled. Not included in `public/vendor/` and not required at runtime.

### ffmpeg 8.1.2

- Used at development/vendor time only to generate three tiny committed test
  assets:
  - `public/vendor/plyr/blank.mp4` (Plyr's destroy/reset placeholder, 32x18)
  - `test/fixtures/clip-webm.webm` (4 s, 320x180 VP8 WebM E2E fixture)
  - `test/fixtures/clip-mp4.mp4` (4 s, 320x180 H.264 baseline MP4 E2E fixture,
    faststart)
- ffmpeg itself is not part of this project or its distributed assets, and the
  fixtures contain only generated test patterns. `test/fixtures/` is not
  exposed by the local HTTP server.

## Notes

- License files under `public/vendor/` are not exposed by the local HTTP
  server. Their copies under `website/public/player/vendor/` (plus the megajs
  bundle) are static files of the hosted site and are served with it.
- `npm run vendor` copies the pinned dist files, strips source map references,
  and verifies required files. It reuses an existing `blank.mp4` and ArtPlayer
  `LICENSE` if already present.
- `node scripts/sync-player.mjs` copies the player assets, their license files
  and `node_modules/megajs/dist/main.browser-es.mjs` into
  `website/public/player/` after `npm install` (run `npm run vendor` first if
  the pinned player files changed).
