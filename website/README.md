# MegaVidPlayer — landing page + hosted browser player

Static site for MegaVidPlayer, served with Firebase Hosting at
<https://megavidplayer.web.app/>: the landing page at `/` and the hosted in-browser
player at `/player/` (Hosting site `megavidplayer`, project `robloxaccountcreator`).

## Layout

- `public/index.html` — the landing page (semantic HTML, no inline scripts, no inline styles).
- `public/styles.css` — all styles, design tokens as CSS custom properties.
- `public/app.js` — progressive enhancement only: mobile menu, player-deck shuffle, copy
  commands, scroll reveal. Every section stays readable with JavaScript disabled.
- `public/player/` — the hosted browser player:
  - `index.html`, `styles.css`, `app.js` — player shell, link form, folder browser, player picker.
  - `resolve.js` — link validation, in-browser `megajs` resolution, in-memory stream tokens,
    Service Worker registration and stream-query handling.
  - `sw.js` — Service Worker that proxies `/player/media/<token>` with Range requests and
    decrypts media in memory with WebCrypto (AES-128-CTR).
  - `vendor/{plyr,videojs,artplayer,megajs}/` — pinned player assets and the megajs browser bundle.
- `public/404.html` — not-found page, served automatically by Firebase Hosting.
- `public/favicon.svg`, `public/og.png`, `public/robots.txt` — static assets.
- `firebase.json`, `.firebaserc` — Hosting configuration (headers per path, caching, site/project).

There is no build step at deploy time: the files in `public/` are exactly what ships.
`public/player/` is synced from the repo root by `scripts/sync-player.mjs`
(`node scripts/sync-player.mjs`), which copies the player source files, the pinned vendor
assets from `../public/vendor/` and `node_modules/megajs/dist/main.browser-es.mjs`.

## Local preview

Serve `public/` over HTTP (not `file://`, so module scripts and relative paths behave as
deployed):

```sh
python -m http.server 8080 --directory public
# or: npx --yes serve public -l 8080
```

Then open <http://127.0.0.1:8080/> for the landing page or
<http://127.0.0.1:8080/player/> for the player. Service Workers need a secure context, so
preview `/player/` on `localhost`/`127.0.0.1`, not a LAN IP. Hosting headers such as the CSP
are applied by Firebase, so a plain static server will not show them.

## Deploy

From this `website/` directory, with the Firebase CLI installed and authenticated:

```sh
firebase deploy --only hosting
```

This deploys the Hosting site `megavidplayer` in project `robloxaccountcreator`
(`.firebaserc` sets the default project). The header and cache rules live in `firebase.json`.

## Headers note

Every path gets the shared security headers from `firebase.json` (`nosniff`,
`Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy:
same-origin`).

The landing page (`/`, `/404.html`) ships the strictest policy:
`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`.
Keep it that way for the landing page: no inline `<script>`, no inline `style` attributes, no
inline event handlers, and no external fonts, CDNs, images or analytics. `public/app.js` must
set state through classes, data attributes and `textContent` rather than `innerHTML` or
`element.style`.

The hosted player under `/player/**` has its own, slightly wider CSP: `style-src 'self'
'unsafe-inline'` for the vendored players, `img-src`/`media-src` with `data:`/`blob:`,
`font-src` with `data:`, `connect-src` limited to the MEGA API and storage hosts, and
`worker-src 'self' blob:`. `/player/sw.js` is served with a Service-Worker-only CSP
(`connect-src` limited to MEGA) and `Cache-Control: no-cache`. Player files (`/player/`,
`app.js`, `resolve.js`, `styles.css`, `sw.js`) are served `no-cache`; `/player/vendor/**`
stays cached for 7 days.
