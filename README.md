# MegaVidPlayer

A browser-based web player for public MEGA video links, with an optional local
Node.js app. Paste a MEGA file or folder link, press **Watch**, and the video
streams straight from MEGA — nothing is downloaded to disk, nothing is
uploaded, and no link or key is saved or logged. In the hosted player
(<https://megavidplayer.web.app/player/>) the link is resolved in the page by a
vendored `megajs` browser bundle and media is fetched, decrypted in memory by a
Service Worker and played in the browser. The optional local app does the same
through a small Node.js server on `127.0.0.1`. Each playback picks one of four
players (Native HTML5, Plyr, Video.js or ArtPlayer) at random, loading only
that player's assets.

Website: <https://megavidplayer.web.app/> · Player: <https://megavidplayer.web.app/player/> · Source: <https://github.com/KMCdev/MegaVidPlayer>

- No accounts, no API keys, no database, no telemetry.
- No bundler or build step: plain HTML, CSS and ES modules, served as static
  files (by the local Node app, or under `/player/` on the website).
- No third-party assets from other origins: no CDNs, remote fonts, analytics or
  third-party images. The landing page makes no external requests; the hosted
  player makes direct HTTPS requests only to MEGA's API and storage hosts.
- Runtime dependencies: `megajs` only (plus its transitive `pumpify` /
  `stream-skip` tree). The local app loads it in Node; the hosted player ships
  the vendored `megajs` browser bundle
  (`website/public/player/vendor/megajs/main.browser-es.mjs`). The three
  third-party players are vendored under `public/vendor/` (and
  `website/public/player/vendor/`) and loaded lazily by the browser.

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for licenses and
dependency notes.

## Quick start

### Hosted player (nothing to install)

Open <https://megavidplayer.web.app/player/>, paste a public MEGA file or
folder link and press **Watch**. The page validates and resolves the link in
your browser with the vendored `megajs` bundle, mints an in-memory token for
each playable item, and a Service Worker (`/player/sw.js`) fetches the
requested byte ranges from MEGA and decrypts them with WebCrypto
(AES-128-CTR). Requires a modern browser (Chrome, Edge, Firefox or Safari) and
a direct HTTPS connection to MEGA.

### Optional local app

Prefer to run it yourself? The Node.js app below is optional.

Requirements: **Node.js 22.18.0+ on the 22.x line or 24.11.0+** (the server
checks this at startup before loading the app or `megajs`; odd-numbered Node
23.x is not supported) and a modern browser. Windows, macOS and Linux are
supported, and the server asks the platform to open the default browser on all
three (`cmd` on Windows, `open` on macOS, `xdg-open` on Linux).

```sh
git clone https://github.com/KMCdev/MegaVidPlayer.git
cd MegaVidPlayer
npm install --omit=dev
npm start
```

Then open <http://127.0.0.1:4173/> if the browser does not open by itself
(the automatic launch is best-effort and only ever receives the validated
loopback URL). The server prints the URL it bound to. On Windows you can instead double-click
`start.bat`, which runs `cd /d "%~dp0"`, checks the runtime dependency tree with
`npm ls --omit=dev --all` and runs `npm install --omit=dev` if it is incomplete,
starts `node server.mjs`, and pauses when the server exits.

Startup behaviour:

- The server binds **only to `127.0.0.1`**. It is not reachable from other
  machines on your network.
- The default port is `4173`. If it is taken, the next 20 ports are tried
  (`4174`–`4193`). Set `PORT=<n>` to prefer another port (`PORT=0` lets the OS
  choose). An invalid `PORT` exits with a message.
- `MEGVID_NO_OPEN=1` or `--no-open` suppresses the automatic browser launch
  (`cmd.exe start` on Windows, `open` on macOS, `xdg-open` on Linux). If the
  launch fails or no opener is installed, open the printed URL yourself.
- `Ctrl+C` shuts the server down cleanly.
- `public/vendor/` is pre-populated, so `npm install --omit=dev` is enough to
  run the app. A full `npm install` is only needed for the tests and
  `npm run vendor`.

## Supported links

Paste a **public** (no-password) MEGA share link:

| Kind | Form |
| --- | --- |
| File (current) | `https://mega.nz/file/<handle>#<key>` |
| Folder (current) | `https://mega.nz/folder/<handle>#<key>` (an optional `#<key>/file/<handle>` selection is honored and opens that selected file directly) |
| File (legacy) | `https://mega.nz/#!<handle>!<key>` |
| Folder (legacy) | `https://mega.nz/#F!<handle>!<key>` (an optional trailing `!<handle>` selection is honored and opens that selected file directly) |

- `mega.co.nz` is accepted as well as `mega.nz`, with or without `www.`.
- A bare `mega.nz/...` or `mega.co.nz/...` string is treated as `https://...`.
- Links must be HTTPS on the default port with no embedded credentials;
  anything else is rejected with a friendly message.
- **Password-protected links are not supported.** A hash starting with `P!` is
  detected before any network access and refused with
  `PASSWORD_UNSUPPORTED`.
- The app never echoes the submitted link or its key back into the page.

Files inside a folder are filtered by extension. Non-video files are skipped.
Video files that browsers cannot play are still listed, but disabled with the
reason shown (`MKV is not playable in browsers.`, and similarly for AVI, WMV,
FLV, MPG/MPEG, TS/M2TS and 3GP). A playable-extension child whose reported size
is not a non-negative safe integer (for example a string, negative, fractional
or absurdly large value) is listed as disabled with `This file has an invalid
size.` and gets no token; a genuine zero-byte file stays playable (HEAD and GET
succeed with `Content-Length: 0`). Note that `megajs` converts a missing `s`
field into `0` before MegaVidPlayer sees it, so a child with no size at all is
indistinguishable from a real zero-byte file. A folder with no playable videos at all
returns `422 NO_PLAYABLE_VIDEOS`. A direct link to a file that is not a
supported video extension returns `415 UNSUPPORTED_MEDIA`.

## Video formats and codecs

Playable containers (decided by filename extension):

| Extension | Content type | Notes |
| --- | --- | --- |
| `mp4`, `m4v` | `video/mp4` | |
| `webm` | `video/webm` | |
| `ogv` | `video/ogg` | |
| `mov` | `video/quicktime` | Playable, with the warning "QuickTime playback varies by browser." |
| `ogg` | `video/ogg` | Playable, with the warning "Ogg files may be audio-only." |

**Codecs matter more than containers.** All four players ultimately drive the
browser's own `<video>` element, so every player has the same decoder support.
A file can be listed as playable and still fail to decode if its codec is
missing — for example H.265/HEVC, AV1 in older browsers, AC-3/DTS audio, or
many `.mov` files. The stage shows a playback error if the browser rejects the
source. For the widest support, remux or transcode to MP4 (H.264 + AAC) or
WebM (VP8/VP9/AV1 + Opus/Vorbis). MegaVidPlayer does not transcode.

> Note: files are identified by extension only; the app does not inspect
> container bytes or codecs.

## Player picker

Four players are available:

| `?player=` id | Label | Player | Vendored assets |
| --- | --- | --- | --- |
| `native` | Native HTML5 | The browser's built-in controls | none |
| `plyr` | Plyr | Plyr 3.8.5 | `plyr.min.js`, `plyr.css`, `plyr.svg`, `blank.mp4` |
| `videojs` | Video.js | Video.js 8.24.1 | `video.min.js`, `video-js.min.css` |
| `artplayer` | ArtPlayer | ArtPlayer 5.4.0 | `artplayer.js` (CSS is bundled in the JS) |

How the choice works:

- **Random by default.** A player is picked uniformly at random immediately
  before every playback: opening a direct file, clicking an entry in a folder,
  or pressing **Shuffle player**. The pick uses `crypto.getRandomValues` with
  rejection sampling, so there is no modulo bias.
- **Shuffle player.** Picks uniformly from the *other three* players, destroys
  the current player, and mounts a fresh player for the same file. Shuffling
  never re-resolves the link (in the local app `/api/open` is called once per
  link; in the hosted player the link is resolved once in the page). The
  player is also re-picked at random for each new folder entry or link.
- **Force a player.** Add `?player=native`, `?player=plyr`, `?player=videojs`
  or `?player=artplayer` to the page URL. A recognised value is used for every
  playback and **disables the Shuffle button**, with a title explaining that
  the URL parameter fixes the player. An unknown value (for example
  `?player=bogus`) is ignored and random selection is used.
- **Lazy loading.** Only the selected player's CSS/JS is fetched, on first
  use: from `/vendor/...` in the local app, from `/player/vendor/...` on the
  website. Loaded assets are cached in memory with a promise, so each script
  is requested at most once per page load. Nothing vendor-related is fetched
  on the landing page, and the native player never fetches vendor assets. Plyr
  is configured with self-hosted `iconUrl` and `blankVideo` so it never
  contacts `cdn.plyr.io`.
- **Safe fallback.** If a vendor script fails to load, times out (15 s), or
  does not define its global, the app falls back to the built-in HTML5 player
  and shows the note `"<Label> couldn't load — using the built-in player."`
  above the stage.
- **Clean remounts.** Every playback gets a brand-new host element and a fresh
  `<video>`; the previous player is destroyed and its DOM removed first. The
  stage exposes `data-player="<id>"` and `data-ready="true"` (set once the
  media reaches `readyState >= 2`, cleared on teardown), plus
  `data-fallback="true"` when the built-in fallback is in use.

## How it works

### Hosted player (`/player/`)

```
Browser tab (/player/index.html + app.js + resolve.js + styles.css)
   ├─ resolves the link in-page   vendored megajs bundle (main.browser-es.mjs)
   ├─ in-memory stream tokens     random 256-bit, per tab, never persisted
   ▼
Service Worker (/player/sw.js) ── GET /player/media/<token> (Range / 206 supported)
   │  decrypts with WebCrypto (AES-128-CTR), streams straight to the <video>
   │  HTTPS outbound to g.api.mega.co.nz and *.userstorage.mega.co.nz / .nz
   ▼
MEGA API + storage
```

1. The page validates the pasted link and resolves it in the browser with the
   vendored `megajs` bundle, decrypting file and folder attributes in memory.
   Each playable item gets an opaque, random 256-bit token held in page memory.
2. When a video is chosen, the page registers the Service Worker and points
   the player at `/player/media/<token>`. The Service Worker reads the stream
   descriptor from the page, fetches the requested byte range from MEGA's CDN
   over HTTPS, decrypts it with WebCrypto (AES-128-CTR) and responds with the
   decrypted bytes. Seeking uses standard `Range` requests (`206 Partial
   Content`); unsatisfiable ranges get `416`.
3. The browser plays the bytes. Nothing is written to disk; there is no
   first-party server in the middle — the site is static files.

Limits in the hosted player are per tab and in memory: tokens live as long as
the tab does, and there are no server-side stream caps. Stalled upstream reads
are aborted after 30 s (same first-byte / stall timeouts as the local app);
folder caps (200 videos, 12 levels, 20,000 nodes) are enforced before listing.
MEGA quota errors surface as `RATE_LIMITED` with a retry hint.

### Optional local app

```
Browser (public/index.html + app.js + styles.css)
   │  same-origin fetch only
   ▼
Local Node server on 127.0.0.1 (src/app.mjs + server.mjs)
   ├─ POST /api/open      validate link → resolve metadata via megajs → issue tokens
   ├─ GET/HEAD /media/:t  stream decrypted bytes from MEGA (Range / 206 supported)
   └─ GET static assets   explicit allowlist: /, /app.js, /styles.css, /favicon.svg, /vendor/...
   │  HTTPS outbound (guarded fetch, MEGA hosts only)
   ▼
MEGA API + storage
```

1. The browser posts the pasted link as `{ "url": "..." }` to `/api/open`.
2. The server validates the link, resolves it with `megajs`, and returns file
   metadata or the folder listing. Each playable item gets an opaque media
   token; unplayable folder items carry a `reason` instead.
3. When a video is chosen, the page mounts the player and points it at
   `/media/<token>`. The server acquires a stream slot, asks `megajs` to
   download the requested byte range, and pipes the decrypted chunks straight
   to the HTTP response. Browser seeking uses standard `Range` requests
   (`206 Partial Content`); unsatisfiable ranges get `416`.
4. The browser plays the bytes. Nothing is written to disk on either side.

`POST /api/open` responses (local app) look like:

```json
{ "kind": "file", "item": { "token": "…", "name": "clip.mp4", "path": "clip.mp4", "size": 1234567, "mime": "video/mp4", "playable": true } }
```

```json
{ "kind": "folder", "folder": { "name": "My folder" }, "items": [ … ], "total": 4 }
```

Folder items include a relative display `path` (for example
`nested/deeper/replay.webm`), `size`, `mime`, `playable`, and either a media
`token`, a `warning` string, or a `reason` string. Error responses are always
`{ "error": { "code": "…", "message": "…", "retryAfter": 60 } }`
(`retryAfter` only where relevant, mirrored in a `Retry-After` header). The UI
maps codes to friendly titles and never displays raw upstream text, HTML or
stack traces.

The hosted player keeps the same item shape and error codes in page memory
(`PlayerError` in `resolve.js`, mapped to friendly messages by
`describeOpenError()`). Service Worker responses for `/player/media/<token>`
use the same `{ "error": { "code", "message", "retryAfter" } }` JSON body and
HTTP statuses (e.g. 404 for an unknown token, 416 for a bad range).

## Privacy and security design

MegaVidPlayer resolves and decrypts public MEGA links inside your browser, with
an optional local Node.js app that does the same through a loopback server.

### Hosted player (default)

- **Static site, no server in the middle.** The landing page and `/player/` are
  static files on Firebase Hosting. There is no first-party API, no upload and
  no account. Links are resolved in the page by the vendored `megajs` browser
  bundle; file and folder attributes are decrypted in memory.
- **Service Worker streaming.** `/player/sw.js` serves `/player/media/<token>`:
  it fetches the requested byte range from MEGA's CDN over HTTPS, decrypts it
  with WebCrypto (AES-128-CTR) and answers the player's `Range` requests
  (`206`; bad ranges `416`). Decrypted bytes go straight to the `<video>`
  element and are never stored.
- **In-memory tokens.** Media URLs use random 256-bit tokens (43-character
  base64url) held only in page and Service Worker memory for the current tab.
  They are not persisted and do not outlive the tab. There are no server-side
  stream caps in the hosted player; the **30 min idle / 12 h absolute** expiry
  and the **6 per token / 32 global** stream caps belong to the optional local
  app.
- **Network destinations.** The player page talks only to its own origin
  (`/player/*`) and over HTTPS to `g.api.mega.co.nz` and
  `*.userstorage.mega.co.nz` / `*.userstorage.mega.nz` — enforced by CSP
  `connect-src`. No CDNs, remote fonts, analytics or third-party images.
- **No browser storage.** Nothing is written to `localStorage`,
  `sessionStorage`, cookies, history or the URL — the pasted link stays in the
  input element.
- **Safe DOM output.** The frontend contains no `innerHTML` usage;
  MEGA-derived names, paths, warnings, reasons and error text are written with
  `textContent`. Links are capped at 4096 characters and validated before any
  network access.
- **Defensive headers.** Every Hosting response carries a strict CSP,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-origin`,
  `Cross-Origin-Opener-Policy: same-origin`, `Permissions-Policy` and HSTS.
  The landing page's CSP is
  `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'
  data:; font-src 'self'; base-uri 'none'; form-action 'none';
  frame-ancestors 'none'`. `/player/**` widens only `style-src` with
  `'unsafe-inline'` (vendored players), allows `data:`/`blob:` images and
  media, adds `connect-src` for MEGA hosts and allows `worker-src 'self'
  blob:`. `/player/sw.js` gets its own Service-Worker CSP limited to MEGA
  hosts and is served `no-cache`.
- **Clean failure.** Fetch errors, MEGA failures, bad ranges and an inactive
  Service Worker all show friendly messages via `describeOpenError()` without
  unhandled rejections. A failed new link never tears down a video that is
  already playing or loaded.

### Optional local app

The Node.js app adds a loopback HTTP server with server-enforced boundaries:

- **Loopback only.** The HTTP server listens on `127.0.0.1` and rejects any
  `Host` header other than `127.0.0.1:<port>` or `localhost:<port>` (bare
  names only on port 80), returning 403. This blocks DNS-rebinding attacks.
- **Same-origin API.** `POST /api/open` requires an `Origin` header exactly
  matching the request's local origin (403 otherwise) and a JSON content type
  (415 otherwise). Responses carry no CORS headers, so other sites cannot read
  them.
- **No disk writes of media or links.** MEGA content is fetched over HTTPS,
  decrypted in memory, and streamed to the browser. Tokens hold `megajs`
  file handles in memory only. Nothing is written to `localStorage`,
  `sessionStorage`, cookies, history or the URL — the pasted link stays in the
  input element.
- **Tokens.** Media URLs use random 256-bit tokens encoded as 43-character
  base64url strings. Token lifetime is **30 minutes idle** (only while no
  stream is active) and **12 hours absolute**, after which `/media/<token>`
  returns 404. Active streams are capped at **6 per token** and **32 globally**
  (429 `TOO_MANY_STREAMS`, `Retry-After: 1`). Tokens are unguessable and
  cannot be used to reach anything other than the file they were minted for.
- **No secret logging.** The server never logs links, keys, tokens or raw
  upstream error messages. Upstream failures are mapped to generic, safe
  messages; server log lines are fixed labels.
- **No external requests from the page.** All assets — including Plyr's icon
  sprite and `blank.mp4` — are served from the local origin. Fonts are system
  fonts. The app page's CSP is:
  `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:;
  connect-src 'self'; base-uri 'none'; form-action 'none';
  frame-ancestors 'none'; object-src 'none'`.
  There is no `unsafe-eval`, no inline `<script>`, and no inline event
  handler. `style-src 'unsafe-inline'` exists only so the vendored players can
  set inline styles (for example progress-bar widths).
- **Safe DOM output.** Folder names are sanitized, and
  `Content-Disposition` values are built without header injection.
- **Defensive headers.** Every response includes CSP, `X-Content-Type-Options:
  nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
  `Cross-Origin-Resource-Policy: same-origin` and `Cache-Control: no-store`.
- **Allowlisted static files and ports.** Only an explicit list of files under
  `public/` is served; there is no directory traversal, no directory listing,
  and license/test/fixture files are not exposed. Outbound MEGA requests are
  restricted to HTTPS hosts under `mega.nz` / `mega.co.nz`, with redirects
  refused.
- **Limited input surface.** Request bodies are capped at 16 KiB (both
  `Content-Length` and chunked bodies), links at 4096 characters, and the JSON
  body must be an object with a string `url`.
- **Clean failure.** Superseded requests, malformed JSON and MEGA failures
  show friendly alerts without unhandled rejections; a failed new link never
  tears down a video that is already playing or loaded.

## Limits

The hosted player and the optional local app enforce the same folder, range
and timeout bounds. Rows marked **local app** apply only to the Node.js
server; the hosted player keeps tokens and streams in the browser tab.

| Limit | Value | Result when exceeded |
| --- | --- | --- |
| Link length | 4096 characters | error (`INVALID_URL`) |
| Videos per folder | 200 entries | `FOLDER_TOO_LARGE` (local app: 413) |
| Folder nesting depth | 12 levels | `FOLDER_TOO_LARGE` (local app: 413) |
| Folder traversal | 20,000 visited nodes | `FOLDER_TOO_LARGE` (local app: 413) |
| Link resolution timeout | 30 s | `UPSTREAM_TIMEOUT` (local app: 504) |
| First decrypted video byte | 30 s | `UPSTREAM_TIMEOUT` (local app: 504) |
| Mid-stream stall | 30 s without stream progress | stream aborted, upstream stopped (local app: response destroyed and slot released) |
| MEGA `/cs` API call | 10 s | upstream error, mapped to a safe message |
| Download chunk retries (local app) | 2 retries per chunk (200 ms, 400 ms backoff) | 502 `UPSTREAM_ERROR` |
| MEGA API `-3` retries | 4 retries inside `megajs` (2/4/8/16 s) | mapped upstream error |
| Concurrent video connections (local app) | 2 per stream | — |
| Large-file chunking (local app, files > 1 MiB) | 256 KiB initial, +256 KiB increments, 1 MiB max | — |
| Hosted stream fetch (Service Worker) | 1 MiB progressive windows, 256 KiB WebCrypto decrypt chunks | — |
| `Retry-After` hint | clamped to 1–3600 s | — |
| Media tokens (hosted) | random 256-bit, in-memory per tab | gone when the tab closes; 404 on unknown token |
| Media tokens (local app) | 30 min idle / 12 h absolute | 404 `NOT_FOUND` |
| Active streams (local app) | 6 per token, 32 global | 429 `TOO_MANY_STREAMS` (`Retry-After: 1`) |
| Request body, `POST /api/open` (local app) | 16 KiB | 413 `PAYLOAD_TOO_LARGE` |
| Local port (local app) | 4173, then 4174–4193 (20 fallbacks) | exits with an error |
| Vendor script load (browser) | 15 s | falls back to Native HTML5 with a note |

### MEGA quota, 509 and rate limits

MEGA sometimes rate-limits downloads or reports exhausted transfer quota.
MegaVidPlayer maps those upstream conditions to clean responses (the same
error codes and messages in the hosted player; HTTP statuses from the local
app):

- Bandwidth/quota limits (including MEGA's `-4` / `ERATELIMIT`-style
  "Bandwidth limit reached" responses and HTTP 509) become
  **429 `RATE_LIMITED`** with `"retryAfter"` in the JSON body and a matching
  `Retry-After` header. The hint comes from MEGA when available and is clamped
  to 1–3600 seconds, defaulting to 60. The UI shows "MEGA's transfer quota is
  busy" plus a "Try again in about …" hint.
- Other MEGA busy conditions become 429 `UPSTREAM_BUSY` (default
  `Retry-After: 30`), unavailable upstreams become 503 `UPSTREAM_UNAVAILABLE`,
  timeouts become 504 `UPSTREAM_TIMEOUT`, and unclassified upstream failures
  become 502 `UPSTREAM_ERROR`.
- Images and raw error text are never forwarded.

### MEGA API HTTP errors and stream failures

`megajs` surfaces a non-2xx API response only as its HTTP status text
(`Server returned error: <statusText>`). MegaVidPlayer maps that safely without
forwarding the text:

| Upstream API response | Local result |
| --- | --- |
| `429 Too Many Requests` | 429 `RATE_LIMITED`, `Retry-After: 60` |
| `503 Service Unavailable` | 503 `UPSTREAM_UNAVAILABLE`, `Retry-After: 5` |
| `504 Gateway Timeout` | 504 `UPSTREAM_TIMEOUT` |
| Any other non-2xx | 502 `UPSTREAM_ERROR` |

These are separate from a CDN `509` (bandwidth limit), which stays 429
`RATE_LIMITED`. `megajs` retries its own `-3` (`EAGAIN` / `Server Too Busy`)
code up to four times with 2/4/8/16 s backoff; download chunk fetches are
retried twice (200 ms, then 400 ms) before failing with 502 `UPSTREAM_ERROR`.

Once a response is committed, a stalled stream (no chunk read or response
write within 30 s), a truncated upstream body, or a failed MAC check destroys
the response socket so the browser sees an interrupted transfer rather than a
hang or corrupted bytes. For full-file downloads the final byte is held back
until `megajs` finishes MAC verification, so a tampered file never completes.
In every case the upstream is stopped and the active-stream slot is released
exactly once.

### Error codes

The HTTP column shows the local app's status codes. The hosted player raises
the same codes from `resolve.js` (`PlayerError`) and Service Worker responses
(404 unknown token, 416 bad range, 429 / 502 / 503 / 504 upstream), and maps
them to the same friendly titles.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_URL`, `INVALID_KEY`, `PASSWORD_UNSUPPORTED`, `INVALID_JSON`, `INVALID_REQUEST`, `BAD_REQUEST` | Bad input |
| 403 | `FORBIDDEN` | Bad `Host`, cross-origin `POST /api/open`, or MEGA denied access |
| 404 | `NOT_FOUND` | Unknown/expired token or item not found at MEGA |
| 405 | `METHOD_NOT_ALLOWED` | Wrong HTTP method |
| 413 | `PAYLOAD_TOO_LARGE`, `FOLDER_TOO_LARGE` | Body or folder exceeds a cap |
| 415 | `UNSUPPORTED_MEDIA_TYPE`, `UNSUPPORTED_MEDIA` | Wrong request content type or non-playable file |
| 422 | `NO_PLAYABLE_VIDEOS` | Folder contains no playable videos |
| 429 | `RATE_LIMITED`, `UPSTREAM_BUSY`, `TOO_MANY_STREAMS` | MEGA quota/busy or local stream caps |
| 500 | `INTERNAL_ERROR` | Unexpected local failure (generic message) |
| 502 / 503 / 504 | `UPSTREAM_ERROR`, `UPSTREAM_UNAVAILABLE`, `UPSTREAM_TIMEOUT` | Upstream failure/timeout |

## Project structure

```
MegaVidPlayer/
├─ server.mjs                 Entrypoint: Node version gate before loading the app,
│                             loopback bind, port fallback, browser open, graceful shutdown
├─ src/
│  ├─ app.mjs                 HTTP app: routes, Host/Origin checks, static allowlist,
│  │                          /api/open, /media/:token, headers/CSP, body & stream caps
│  ├─ mega.mjs                Link normalization, guarded upstream fetch, megajs
│  │                          resolution (files/folders), error mapping, range streaming,
│  │                          stall timeout and MAC-gated completion
│  ├─ tokens.mjs              In-memory media token store (TTLs, active caps, sweep)
│  ├─ mime.mjs                Extension → playable/unsupported media + safe
│  │                          Content-Disposition
│  ├─ range.mjs               Single-range HTTP Range parser
│  ├─ errors.mjs              Safe AppError type + Retry-After clamping
│  ├─ node-version.mjs        Supported Node.js range check (22.18+ / 24.11+)
│  ├─ open-browser.mjs        Cross-platform loopback browser launch (cmd/open/xdg-open)
│  └─ unhandled-rejections.mjs  Fixed-message containment for megajs rejections
├─ public/
│  ├─ index.html              Landing, link form, status/alert regions, folder panel,
│  │                          viewer panel, stage, feature cards, footer
│  ├─ styles.css              Dark glassy theme, responsive layout, 16:9 stage,
│  │                          focus-visible, reduced-motion support
│  ├─ app.js                  Controller: form/loading/abort, folder browser, random
│  │                          player picker, lazy vendor loader, four player adapters
│  ├─ favicon.svg             Local favicon
│  └─ vendor/                 Pinned local player assets + license files
│     ├─ plyr/                plyr.min.js, plyr.css, plyr.svg, blank.mp4, LICENSE.md
│     ├─ videojs/             video.min.js, video-js.min.css, LICENSE
│     └─ artplayer/           artplayer.js, LICENSE
├─ scripts/
│  ├─ vendor.mjs              Rebuild public/vendor from pinned devDependencies
│  └─ sync-player.mjs         Sync player files, vendor assets and megajs browser
│                             bundle into website/public/player/
├─ test/
│  ├─ fake-mega.mjs           In-process fake MEGA API + encrypted storage for tests
│  ├─ *.test.mjs              Unit and integration tests (node:test)
│  ├─ fixtures/               clip-webm.webm, clip-mp4.mp4 (4 s, 320×180 test clips)
│  └─ e2e/
│     ├─ helpers.mjs          Fake-MEGA + real-app harness, telemetry monitor, UI helpers
│     └─ players.spec.mjs     Playwright browser E2E spec (24 tests)
├─ playwright.config.mjs      E2E config: system Chrome, 1 worker, headless, 1280×900
├─ start.bat                  Windows launcher (checks runtime deps, installs if incomplete)
├─ package.json               Scripts and pinned dependencies
├─ package-lock.json
├─ website/                   Static site (Firebase Hosting site "megavidplayer")
│  ├─ public/                 Landing + hosted player
│  │  ├─ index.html, styles.css, app.js  Landing page (strict CSP, no inline script/style)
│  │  ├─ 404.html, favicon.svg, og.png, robots.txt
│  │  └─ player/              Hosted browser player at /player/
│  │     ├─ index.html, app.js, resolve.js, sw.js, styles.css
│  │     └─ vendor/           plyr/, videojs/, artplayer/, megajs/main.browser-es.mjs
│  ├─ firebase.json           Hosting headers (landing CSP, /player/** CSP, sw.js CSP),
│  │                          cache rules, cleanUrls, trailingSlash
│  ├─ .firebaserc             Default Firebase project (robloxaccountcreator)
│  └─ README.md               Layout, preview, headers and deploy notes
├─ THIRD_PARTY_NOTICES.md     Licenses and dependency notes
└─ README.md
```

## Testing

```sh
npm test            # node --test  — unit & integration tests (no network)
npm run test:e2e    # playwright test — browser E2E with system Chrome
```

### `npm test`

Runs Node's built-in test runner against the backend and frontend assets. It
uses the in-process fake MEGA server (`test/fake-mega.mjs`), which implements
the MEGA API and encrypted storage the same way `megajs` expects, so no
network access or real MEGA account is needed.

Coverage includes link normalization, the guarded HTTPS fetch, `megajs` error
mapping (including API HTTP status text), the Node.js version and browser
launch helpers, HTTP open/media behavior (tiny files down to 1 byte, ranges,
suffixes, HEAD and 416, production `forceHttps` over a rewritten HTTPS CDN,
mid-stream stalls, truncated bodies, MAC-tampered downloads, API-level
429/503/504/500/502 mapping, download retry recovery/exhaustion and `-3`
recovery, folder sizes, aborted `/api/open` requests minting no tokens), token
limits, the static allowlist and child-process checks for the rootless-folder
containment handler, the Node version gate and the `server.mjs` entrypoint.

Because Node 24's `node --test` discovers every `.mjs` file under `test/`,
including `test/fake-mega.mjs` and `test/e2e/`, the helper modules and the
Playwright spec are side-effect-free under `node:test` (registrations are
wrapped in `if (!process.env.NODE_TEST_CONTEXT)`). As a result `npm test`
reports **100 passing entries**: 97 real tests plus 3 empty passing module
entries (`test/fake-mega.mjs`, `test/e2e/helpers.mjs` and
`test/e2e/players.spec.mjs`). No Playwright tests run during `npm test`, and
nothing is downloaded.

### `npm run test:e2e`

Runs the Playwright spec against the real `createApp` server plus the fake
MEGA gateway started on ephemeral loopback ports. Requirements and behaviour:

- **System Chrome only.** Playwright is a dev dependency; no Playwright
  browser binaries are downloaded or required. The config uses
  `channel: 'chrome'`, headless mode, one worker, a 1280×900 viewport and
  `--autoplay-policy=no-user-gesture-required`. It probes standard Chrome
  install paths as an executable fallback; set `MEGVID_CHROME_PATH` to point
  at a specific Chrome executable if yours lives elsewhere.
- The 24 tests cover: landing content, inline-script/handler audit and clean
  network telemetry; phone-width layout (390×844) for landing and folder
  views; each of the four players forced via `?player=` with WebM (play,
  seek to ~2 s, switch files, remount/teardown proof, local-only requests,
  lazy vendor loading, storage untouched, 16:9 stage filled); the same four
  with MP4; random mode with repeated Shuffle rounds (every adjacent pick
  differs, still plays, `/api/open` happens once); unknown `?player=` values;
  missing vendor global fallback; folder browsing (nested relative paths,
  sizes, disabled unsupported file, selection highlight, playback); invalid
  link; password link; MEGA quota `-4` → 429 + `Retry-After: 60`; a failing
  new link leaving current playback intact; legacy file/folder links; network
  failure, non-JSON 502 and malformed JSON with recovery; loading state,
  superseded requests and clearing the input during a pending open; item
  warning notes.
- The MP4 tests check
  `video.canPlayType('video/mp4; codecs="avc1.42E01E"')` and are reported as
  **skipped** if the installed Chrome lacks H.264 support. WebM tests do not
  skip.
- Fixtures live in `test/fixtures/` and are not served by the app. They were
  generated with ffmpeg (4 s, 320×180 test patterns).

The E2E suite runs sequentially and takes roughly a minute on a typical
machine. `test-results/` and `playwright-report/` are ignored by git.

### Rebuilding the vendored player assets

```sh
npm install        # full install, including devDependencies
npm run vendor
```

`scripts/vendor.mjs` copies the pinned Plyr, Video.js and ArtPlayer `dist`
files from `node_modules` into `public/vendor/`, strips
`sourceMappingURL` comments (so browsers never request missing source maps),
verifies required files, ensures `public/vendor/plyr/blank.mp4` exists
(generating it with `ffmpeg` if available, otherwise writing a small embedded
fallback), and ensures the ArtPlayer license file exists (fetching the pinned
tag's `LICENSE` from GitHub only if it is missing locally). It is idempotent
and needs network access only when the ArtPlayer license file is absent.
Normal use of the app never needs `npm run vendor`.

The hosted player's copies under `website/public/player/` are generated:

```sh
npm install                       # provides node_modules/megajs/dist/main.browser-es.mjs
node scripts/sync-player.mjs
```

`scripts/sync-player.mjs` copies the shared stylesheet, the pinned player
assets + licenses and `node_modules/megajs/dist/main.browser-es.mjs` into
`website/public/player/` (`vendor/megajs/main.browser-es.mjs`), refusing a
bundle that still mentions `sourceMappingURL`. It never touches the hosted-only
source files (`index.html`, `app.js`, `resolve.js`, `sw.js`). Run it after
`npm run vendor` or a dependency bump, then redeploy the site.

## Troubleshooting

Most rows below concern the optional local Node app. The hosted player needs no
install — if it fails, check the browser supports Service Workers and that
direct HTTPS access to MEGA is available.

| Symptom | What to check |
| --- | --- |
| `MegaVidPlayer requires Node.js 22.18.0+ (22.x) or 24.11.0+` | Upgrade Node.js; `node --version` must be 22.18.0 or newer on 22.x, or 24.11.0+. Node 23.x is not supported. |
| `MegaVidPlayer could not start on 127.0.0.1 (…)` | Another process holds all of ports 4173–4193. Set `PORT` to a free port. |
| Browser did not open | Automatic launch is best-effort (`cmd` on Windows, `open` on macOS, `xdg-open` on Linux) and is skipped with `MEGVID_NO_OPEN=1` or `--no-open`. Open the printed `http://127.0.0.1:<port>/` URL manually. |
| Video stops mid-stream | If MEGA sends nothing for 30 s the response is aborted and the slot released; retry or seek again. Truncated or tampered upstream data is also aborted rather than delivered as complete. |
| `Password-protected MEGA links are not supported` | Remove the password from the share (or use a public link). Password links are rejected by design. |
| `That link key isn't valid` / malformed link | Copy the full share link including the `#…` key; keys must be 32 bytes (file) or 16 bytes (folder) in base64url. |
| `MEGA's transfer quota is busy` (429) | MEGA throttled the download. Wait for the hint shown (the `Retry-After` value, typically 60 s) before retrying. |
| `Too many simultaneous streams` (429) | Close other playing tabs or wait a moment; caps are 6 active streams per token and 32 across the server. |
| Video area shows a playback error | The browser cannot decode that codec. Try MP4 (H.264/AAC) or WebM (VP8/VP9). All players share browser codec support. |
| `This folder is too large to list` (413) | Folders are limited to 200 video entries, nesting depth 12, and 20,000 visited nodes. Share a subfolder or use direct links. |
| `That file isn't a playable video` (415) | Direct links must point to a playable video extension. Inside folders, unsupported videos are listed but disabled with a reason. |
| Token expired / `This media link is not available` (404) | Tokens expire after 30 minutes idle or 12 hours; resubmit the link. |
| `npm test` shows 100 passes including `test\e2e\…` | Expected: Node's runner discovers the helper and E2E files and they are no-ops under `node:test` (97 real tests + 3 empty module entries). |
| Playwright cannot find Chrome | Install Google Chrome, or set `MEGVID_CHROME_PATH` to `chrome.exe` (or the Chrome binary) before running `npm run test:e2e`. |
| E2E MP4 tests are skipped | The installed Chrome reports no H.264 decoder. WebM tests still run; this is reported as skipped, not failed. |
| Video stalls behind a corporate proxy or firewall | The server needs direct outbound HTTPS access to MEGA hosts. Node's built-in `fetch` does not read `HTTP_PROXY`/`HTTPS_PROXY` by default, so proxy-only networks may block link resolution and playback. |

## Dependency notes and warnings

- **`megajs` 1.3.10 (MIT)** — the only runtime dependency (with transitive
  `pumpify` / `stream-skip` and their small stream helpers). The upstream
  repository was **archived on 2026-12-16**; the package is pinned and used
  unchanged. In the optional local app it runs on the server to resolve links
  and stream/decrypt media in memory. The hosted player ships its browser
  build as `website/public/player/vendor/megajs/main.browser-es.mjs` (synced
  from `node_modules/megajs/dist/main.browser-es.mjs`) to resolve links in the
  page; both are the same pinned 1.3.10 package. Because the library is
  unmaintained upstream, treat it as a frozen component. Known quirks are
  contained in `src/mega.mjs` and `src/unhandled-rejections.mjs`: non-2xx API
  responses expose only the status text, the multi-connection download path
  can leave in-flight chunk fetches running after the stream is stopped, and
  malformed folder listings can leave an unhandled rejection behind (the
  server contains it with a fixed log line so the process stays up; the hosted
  player routes resolution through `resolve.js`, which catches and maps
  failures).
- **Plyr 3.8.5 (MIT)** — marked **deprecated on npm** (security updates only;
  upstream points new projects at Video.js 10). Pinned here as one of the
  picker's players. Its icon sprite (`plyr.svg`) and `blank.mp4` are vendored
  locally so Plyr makes no requests to `cdn.plyr.io`.
- **Video.js 8.24.1 (Apache-2.0)** — pinned to the 8.x line while the current
  major line is 10.x, because the adapter targets the 8.x API. The icon font
  is embedded as a data URI inside the vendored CSS.
- **ArtPlayer 5.4.0 (MIT)** — the npm tarball ships without a `LICENSE` file,
  so `public/vendor/artplayer/LICENSE` was fetched from the official
  repository at tag `5.4.0` (see `scripts/vendor.mjs` and
  `THIRD_PARTY_NOTICES.md`).
- **`@playwright/test` 1.66.1 (Apache-2.0)** — development-only, used by
  `npm run test:e2e` with system Chrome. Not required at runtime.
- **ffmpeg 8.1.2** — used only at development time to generate
  `public/vendor/plyr/blank.mp4` and the two 4-second test fixtures. Not
  distributed with the app and not required to run it.
- **No bundler or framework** — the browser loads hand-written HTML/CSS/JS and
  the pinned vendor files directly: from the local server in the Node app, or
  from the static files under `website/public/` on the website.

## Legal and terms of use

MegaVidPlayer is an unofficial tool. It is **not affiliated with, endorsed by,
or connected to MEGA** (Mega Limited) or to the authors of Plyr, Video.js or
ArtPlayer. "MEGA" is used only to describe compatibility.

- Use it only with public share links that you are entitled to access and
  view, and respect copyright and the rights of content owners.
- Your use of MEGA's service through this tool is still subject to
  [MEGA's Terms of Service](https://mega.io/terms) and acceptable-use policies.
  MegaVidPlayer does not bypass passwords, access controls or DRM; it only
  resolves links whose decryption key is already present in the public link.
- MEGA may rate-limit, throttle or block traffic at any time; the app surfaces
  those responses as friendly errors rather than working around them.
- The software is provided "as is", without warranty of any kind. See the
  license files under `public/vendor/` and `THIRD_PARTY_NOTICES.md` for
  third-party terms.
