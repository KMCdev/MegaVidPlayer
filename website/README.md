# MegaVidPlayer — landing page

Static landing page for MegaVidPlayer, served with Firebase Hosting at
<https://megavidplayer.web.app/> (Hosting site `megavidplayer`, project
`robloxaccountcreator`).

## Layout

- `public/index.html` — the landing page (semantic HTML, no inline scripts, no inline styles).
- `public/styles.css` — all styles, design tokens as CSS custom properties.
- `public/app.js` — progressive enhancement only: mobile menu, player-deck shuffle, copy
  commands, scroll reveal. Every section stays readable with JavaScript disabled.
- `public/404.html` — not-found page, served automatically by Firebase Hosting.
- `public/favicon.svg`, `public/og.png`, `public/robots.txt` — static assets.
- `firebase.json`, `.firebaserc` — Hosting configuration (headers, caching, site/project).

There is no build step: the files in `public/` are exactly what ships.

## Local preview

Serve `public/` over HTTP (not `file://`, so module scripts and relative paths behave as
deployed):

```sh
python -m http.server 8080 --directory public
# or: npx --yes serve public -l 8080
```

Then open <http://127.0.0.1:8080/>. Hosting headers such as the CSP are applied by Firebase,
so a plain static server will not show them.

## Deploy

From this `website/` directory, with the Firebase CLI installed and authenticated:

```sh
firebase deploy --only hosting
```

This deploys the Hosting site `megavidplayer` in project `robloxaccountcreator`
(`.firebaserc` sets the default project). The header and cache rules live in `firebase.json`.

## Headers note

The site ships a strict Content Security Policy
(`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`).
Keep it that way: no inline `<script>`, no inline `style` attributes, no inline event handlers,
and no external fonts, CDNs, images or analytics. JavaScript must set state through classes,
data attributes and `textContent` rather than `innerHTML` or `element.style`.
