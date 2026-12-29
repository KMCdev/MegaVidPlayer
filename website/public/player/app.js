// MegaVidPlayer browser controller: link form, folder browser and the four
// player adapters. Everything that comes from MEGA (names, paths, reasons,
// error messages) is written with textContent — never as HTML.

import { ensureStream, handleStreamQuery, resolveLink } from './resolve.js';

// Keep the document URL on the Service Worker's /player/ scope even if the page
// was opened without the trailing slash.
if (location.pathname === '/player') {
  location.replace('/player/' + location.search + location.hash);
}

const PLAYERS = [
  { id: 'native', label: 'Native HTML5' },
  { id: 'plyr', label: 'Plyr' },
  { id: 'videojs', label: 'Video.js' },
  { id: 'artplayer', label: 'ArtPlayer' },
];
const PLAYER_IDS = new Set(PLAYERS.map((player) => player.id));
const PLAYER_LABEL = Object.fromEntries(PLAYERS.map((player) => [player.id, player.label]));

const MAX_FOLDER_ITEMS = 200;
const ASSET_TIMEOUT_MS = 15_000;

// Each adapter's vendored assets, loaded lazily and only when chosen.
const VENDOR = {
  plyr: {
    label: 'Plyr',
    css: ['/player/vendor/plyr/plyr.css'],
    js: '/player/vendor/plyr/plyr.min.js',
    globalName: 'Plyr',
  },
  videojs: {
    label: 'Video.js',
    css: ['/player/vendor/videojs/video-js.min.css'],
    js: '/player/vendor/videojs/video.min.js',
    globalName: 'videojs',
  },
  artplayer: {
    label: 'ArtPlayer',
    css: [],
    js: '/player/vendor/artplayer/artplayer.js',
    globalName: 'Artplayer',
  },
};

const ERROR_TITLES = {
  INVALID_URL: "That link doesn't look right",
  INVALID_KEY: "That link key isn't valid",
  PASSWORD_UNSUPPORTED: "Password-protected links aren't supported",
  NOT_FOUND: "MEGA couldn't find that file or folder",
  FORBIDDEN: 'MEGA blocked access to that link',
  UNSUPPORTED_MEDIA: "That file isn't a playable video",
  NO_PLAYABLE_VIDEOS: 'No playable videos in this folder',
  FOLDER_TOO_LARGE: 'This folder is too large to list',
  RATE_LIMITED: "MEGA's transfer quota is busy",
  UPSTREAM_BUSY: 'MEGA is busy right now',
  UPSTREAM_UNAVAILABLE: 'MEGA is temporarily unavailable',
  UPSTREAM_TIMEOUT: 'MEGA took too long to respond',
  UPSTREAM_ERROR: "Couldn't complete the request to MEGA",
  TOO_MANY_STREAMS: 'Too many streams at once',
  INTERNAL_ERROR: 'Something went wrong in the player',
};

const MIME_LABELS = {
  'video/mp4': 'MP4',
  'video/webm': 'WebM',
  'video/ogg': 'Ogg',
  'video/quicktime': 'MOV',
  'video/x-matroska': 'MKV',
  'video/x-msvideo': 'AVI',
  'video/x-ms-wmv': 'WMV',
  'video/x-flv': 'FLV',
  'video/mpeg': 'MPEG',
  'video/mp2t': 'MPEG-TS',
  'video/3gpp': '3GP',
};

const dom = {
  body: document.body,
  openForm: document.getElementById('open-form'),
  linkInput: document.getElementById('mega-link'),
  watchButton: document.getElementById('watch-button'),
  watchLabel: document.getElementById('watch-label'),
  statusRegion: document.getElementById('status-region'),
  statusText: document.getElementById('status-text'),
  errorRegion: document.getElementById('error-region'),
  errorTitle: document.getElementById('error-title'),
  errorText: document.getElementById('error-text'),
  result: document.getElementById('result'),
  folderPanel: document.getElementById('folder-panel'),
  folderName: document.getElementById('folder-name'),
  folderMeta: document.getElementById('folder-meta'),
  folderNote: document.getElementById('folder-note'),
  folderList: document.getElementById('folder-list'),
  viewerPanel: document.getElementById('viewer-panel'),
  viewerEyebrow: document.getElementById('viewer-eyebrow'),
  viewerName: document.getElementById('viewer-name'),
  viewerPath: document.getElementById('viewer-path'),
  viewerSize: document.getElementById('viewer-size'),
  viewerFormat: document.getElementById('viewer-format'),
  playerName: document.getElementById('player-name'),
  shuffleButton: document.getElementById('shuffle-button'),
  stage: document.getElementById('stage'),
  stageNote: document.getElementById('stage-note'),
  playbackError: document.getElementById('playback-error'),
  playbackErrorText: document.getElementById('playback-error-text'),
  landing: document.getElementById('landing'),
};

const state = {
  forcedPlayer: readForcedPlayer(),
  folder: null, // { name, items }
  selectedIndex: -1,
  activeItem: null,
  activeSource: null, // 'file' | 'folder'
  requestedPlayerId: null,
  currentPlayerId: null,
  handle: null,
  requestSeq: 0,
  abortController: null,
  loading: false,
  playbackGeneration: 0,
  playbackAbort: null,
  streamError: null,
};

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function readForcedPlayer() {
  let raw = null;
  try {
    raw = new URLSearchParams(window.location.search).get('player');
  } catch {
    raw = null;
  }
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return PLAYER_IDS.has(value) ? value : null;
}

// Uniform random index in [0, count) using rejection sampling.
function randomIndex(count) {
  const range = 0x1_0000_0000;
  const limit = range - (range % count);
  const buffer = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    if (buffer[0] < limit) return buffer[0] % count;
  }
}

function pickRandomPlayer() {
  return PLAYERS[randomIndex(PLAYERS.length)].id;
}

function pickShufflePlayer(currentId) {
  const others = PLAYERS.filter((player) => player.id !== currentId);
  if (others.length === 0) return pickRandomPlayer();
  return others[randomIndex(others.length)].id;
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'Unknown size';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = -1;
  do {
    value /= 1024;
    index += 1;
  } while (value >= 1024 && index < units.length - 1);
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[index]}`;
}

function formatLabel(item) {
  const mime = typeof item.mime === 'string' ? item.mime.trim().toLowerCase() : '';
  if (MIME_LABELS[mime]) return MIME_LABELS[mime];
  const name = typeof item.name === 'string' ? item.name : '';
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toUpperCase().slice(0, 10);
  }
  if (mime.startsWith('video/')) return mime.slice(7).toUpperCase().slice(0, 10);
  return 'Video';
}

function formatRetry(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 60) {
    const secs = Math.max(1, Math.round(value));
    return `about ${secs} second${secs === 1 ? '' : 's'}`;
  }
  const minutes = Math.max(1, Math.round(value / 60));
  return `about ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function mediaUrl(token) {
  return `/player/media/${encodeURIComponent(token)}`;
}

// ---------------------------------------------------------------------------
// Alerts, status and other small UI updates
// ---------------------------------------------------------------------------

function showError({ title, message, code }) {
  dom.errorTitle.textContent = title;
  dom.errorText.textContent = message;
  if (code) dom.errorRegion.dataset.code = code;
  else delete dom.errorRegion.dataset.code;
  dom.errorRegion.hidden = false;
}

function clearError() {
  dom.errorRegion.hidden = true;
  dom.errorTitle.textContent = '';
  dom.errorText.textContent = '';
  delete dom.errorRegion.dataset.code;
}

function unexpectedResponseError() {
  return {
    title: 'Unexpected response',
    message: 'MegaVidPlayer received a response it could not read. Please try again.',
    code: 'UNEXPECTED_RESPONSE',
  };
}

function describeOpenError(status, apiError) {
  const code = apiError && typeof apiError.code === 'string' ? apiError.code : '';
  const title = ERROR_TITLES[code] || "That link couldn't be opened";
  let message =
    apiError && typeof apiError.message === 'string' && apiError.message.trim()
      ? apiError.message.trim()
      : '';
  if (!message) {
    if (status === 429) {
      message = 'MEGA is limiting requests right now. Please wait a moment and try again.';
    } else if (status >= 500) {
      message = 'The player hit an unexpected problem. Please try again.';
    } else {
      message = 'The request was not accepted. Check the link and try again.';
    }
  }
  let retryAfter = apiError && Number(apiError.retryAfter);
  if (!Number.isFinite(retryAfter) || retryAfter <= 0) retryAfter = null;
  if (retryAfter || status === 429) {
    const hint = formatRetry(retryAfter || 60);
    if (hint) message = `${message} Try again in ${hint}.`;
  }
  return { title, message, code: code || undefined };
}

function setStatus(text) {
  dom.statusText.textContent = text;
  dom.statusRegion.hidden = !text;
}

function setLoading(loading) {
  state.loading = loading;
  dom.watchButton.disabled = loading;
  dom.watchLabel.textContent = loading ? 'Reading…' : 'Watch';
  if (loading) {
    dom.openForm.setAttribute('aria-busy', 'true');
    setStatus('Reading MEGA link…');
  } else {
    dom.openForm.removeAttribute('aria-busy');
    setStatus('');
  }
}

function showPlaybackError(message) {
  dom.playbackErrorText.textContent = message;
  dom.playbackError.hidden = false;
}

function clearPlaybackError() {
  dom.playbackError.hidden = true;
  dom.playbackErrorText.textContent = '';
}

function updateStageNote(item, requestedId, fellBack) {
  const parts = [];
  if (item && typeof item.warning === 'string' && item.warning.trim()) {
    parts.push(item.warning.trim());
  }
  if (fellBack && requestedId && VENDOR[requestedId]) {
    parts.push(`${VENDOR[requestedId].label} couldn't load — using the built-in player.`);
  }
  dom.stageNote.textContent = parts.join(' ');
  dom.stageNote.hidden = parts.length === 0;
}

function updatePlayerLabel(playerId) {
  dom.playerName.textContent = PLAYER_LABEL[playerId] || '—';
}

function updateShuffleButton() {
  const forced = Boolean(state.forcedPlayer);
  const hasItem = Boolean(state.activeItem);
  dom.shuffleButton.disabled = forced || !hasItem;
  if (forced) {
    dom.shuffleButton.title = `Player is fixed by the ?player=${state.forcedPlayer} URL parameter.`;
  } else if (!hasItem) {
    dom.shuffleButton.title = 'Start a video to shuffle players';
  } else {
    dom.shuffleButton.title = 'Pick a different player at random';
  }
}

// ---------------------------------------------------------------------------
// Payload sanitising (defensive: the backend is trusted, but never crash on it)
// ---------------------------------------------------------------------------

function sanitizeItem(raw, { requirePlayable = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = typeof raw.name === 'string' && raw.name ? raw.name : 'Untitled';
  const path = typeof raw.path === 'string' && raw.path ? raw.path : name;
  const size =
    typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0 ? raw.size : 0;
  const mime = typeof raw.mime === 'string' ? raw.mime : '';
  const warning =
    typeof raw.warning === 'string' && raw.warning.trim() ? raw.warning.trim() : undefined;

  if (raw.playable === true && typeof raw.token === 'string' && raw.token) {
    const item = { playable: true, token: raw.token, name, path, size, mime };
    if (warning) item.warning = warning;
    return item;
  }
  if (requirePlayable) return null;
  const reason =
    typeof raw.reason === 'string' && raw.reason.trim()
      ? raw.reason.trim()
      : 'This file is not playable in the browser.';
  return { playable: false, name, path, size, mime, reason };
}

// ---------------------------------------------------------------------------
// Folder panel
// ---------------------------------------------------------------------------

function buildFolderItem(item, index) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'folder-item';
  button.dataset.index = String(index);
  button.dataset.playable = item.playable ? 'true' : 'false';
  button.dataset.path = item.path;

  const glyph = document.createElement('span');
  glyph.className = 'folder-glyph';
  glyph.setAttribute('aria-hidden', 'true');

  const text = document.createElement('span');
  text.className = 'folder-text';

  const name = document.createElement('span');
  name.className = 'folder-name';
  name.textContent = item.name;
  text.appendChild(name);

  if (item.path && item.path !== item.name) {
    const pathLine = document.createElement('span');
    pathLine.className = 'folder-path';
    pathLine.textContent = item.path;
    text.appendChild(pathLine);
  }

  if (item.playable) {
    button.addEventListener('click', () => selectFolderItem(index));
  } else {
    button.disabled = true;
    button.setAttribute('aria-disabled', 'true');
    const reason = document.createElement('span');
    reason.className = 'folder-reason';
    reason.textContent = item.reason;
    text.appendChild(reason);
  }

  const tags = document.createElement('span');
  tags.className = 'folder-tags';
  const formatTag = document.createElement('span');
  formatTag.className = 'tag';
  formatTag.textContent = formatLabel(item);
  const sizeTag = document.createElement('span');
  sizeTag.className = 'tag tag-size';
  sizeTag.textContent = formatBytes(item.size);
  tags.append(formatTag, sizeTag);

  button.append(glyph, text, tags);

  const li = document.createElement('li');
  li.appendChild(button);
  return li;
}

function setFolderSelection() {
  const buttons = dom.folderList.querySelectorAll('.folder-item[data-playable="true"]');
  for (const button of buttons) {
    if (Number(button.dataset.index) === state.selectedIndex) {
      button.setAttribute('aria-current', 'true');
    } else {
      button.removeAttribute('aria-current');
    }
  }
}

function selectFolderItem(index) {
  if (!state.folder) return;
  const item = state.folder.items[index];
  if (!item || !item.playable || !item.token) return;
  state.selectedIndex = index;
  setFolderSelection();
  showViewerInFolder();
  startPlayback(item, { source: 'folder' });
}

function showViewerInFolder() {
  const wasHidden = dom.viewerPanel.hidden;
  dom.result.dataset.mode = 'folder';
  dom.result.classList.remove('is-solo');
  dom.folderPanel.hidden = false;
  dom.viewerPanel.hidden = false;
  if (wasHidden && window.matchMedia('(max-width: 860px)').matches) {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    dom.viewerPanel.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  }
}

function applyFolderResult(payload) {
  teardownPlayback();
  state.activeItem = null;
  state.activeSource = null;
  state.requestedPlayerId = null;
  state.selectedIndex = -1;

  const rawFolderName = payload.folder && typeof payload.folder.name === 'string' ? payload.folder.name.trim() : '';
  const folderName = rawFolderName || 'MEGA folder';
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems
    .slice(0, MAX_FOLDER_ITEMS)
    .map((raw) => sanitizeItem(raw))
    .filter(Boolean);
  const playableCount = items.filter((item) => item.playable && item.token).length;
  const total =
    typeof payload.total === 'number' && Number.isFinite(payload.total) && payload.total >= items.length
      ? Math.floor(payload.total)
      : items.length;

  state.folder = { name: folderName, items };

  dom.folderName.textContent = folderName;
  dom.folderName.title = folderName;
  dom.folderMeta.textContent = `${total} ${total === 1 ? 'video' : 'videos'} · ${playableCount} playable`;
  dom.folderNote.textContent =
    playableCount > 0 ? 'Pick a video to start watching.' : 'No playable videos were found in this folder.';

  const fragment = document.createDocumentFragment();
  items.forEach((item, index) => {
    fragment.appendChild(buildFolderItem(item, index));
  });
  dom.folderList.replaceChildren(fragment);
  dom.folderList.scrollTop = 0;

  resetViewerContent();
  dom.result.hidden = false;
  dom.result.dataset.mode = 'folder';
  dom.result.classList.add('is-solo');
  dom.folderPanel.hidden = false;
  dom.viewerPanel.hidden = true;
  dom.body.classList.add('has-result');
  updateShuffleButton();
}

function resetFolderPanel() {
  state.folder = null;
  state.selectedIndex = -1;
  dom.folderName.textContent = '';
  dom.folderName.removeAttribute('title');
  dom.folderMeta.textContent = '';
  dom.folderNote.textContent = 'Pick a video to start watching.';
  dom.folderList.replaceChildren();
  dom.folderPanel.hidden = true;
}

// ---------------------------------------------------------------------------
// Viewer header and stage chrome
// ---------------------------------------------------------------------------

function renderViewerHeader(item, source) {
  dom.viewerEyebrow.textContent = source === 'folder' ? 'Playing from folder' : 'Direct file';
  dom.viewerName.textContent = item.name;
  dom.viewerName.title = item.name;
  const hasNestedPath = Boolean(item.path) && item.path !== item.name;
  dom.viewerPath.hidden = !hasNestedPath;
  dom.viewerPath.textContent = hasNestedPath ? item.path : '';
  dom.viewerSize.textContent = formatBytes(item.size);
  dom.viewerFormat.textContent = formatLabel(item);
}

function resetViewerContent() {
  dom.viewerEyebrow.textContent = 'Now playing';
  dom.viewerName.textContent = '';
  dom.viewerName.removeAttribute('title');
  dom.viewerPath.hidden = true;
  dom.viewerPath.textContent = '';
  dom.viewerSize.textContent = '';
  dom.viewerFormat.textContent = '';
  dom.playerName.textContent = '—';
  dom.stageNote.hidden = true;
  dom.stageNote.textContent = '';
  clearPlaybackError();
  clearStage();
}

function clearStage() {
  dom.stage.removeAttribute('data-player');
  dom.stage.removeAttribute('data-ready');
  dom.stage.removeAttribute('data-fallback');
  dom.stage.removeAttribute('data-loading');
  dom.stage.replaceChildren();
}

// ---------------------------------------------------------------------------
// Lazy vendor asset loading (appended once, promise cached per asset)
// ---------------------------------------------------------------------------

const assetPromises = new Map();

function loadStylesheet(href) {
  const key = `css:${href}`;
  let promise = assetPromises.get(key);
  if (promise) return promise;
  promise = new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.dataset.playerAsset = 'css';
    const timer = window.setTimeout(() => {
      link.remove();
      reject(new Error('Stylesheet timed out'));
    }, ASSET_TIMEOUT_MS);
    link.addEventListener(
      'load',
      () => {
        window.clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    link.addEventListener(
      'error',
      () => {
        window.clearTimeout(timer);
        link.remove();
        reject(new Error('Stylesheet failed to load'));
      },
      { once: true }
    );
    document.head.appendChild(link);
  });
  assetPromises.set(key, promise);
  promise.catch(() => {
    if (assetPromises.get(key) === promise) assetPromises.delete(key);
  });
  return promise;
}

function loadScript(src) {
  const key = `js:${src}`;
  let promise = assetPromises.get(key);
  if (promise) return promise;
  promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.dataset.playerAsset = 'js';
    const timer = window.setTimeout(() => {
      script.remove();
      reject(new Error('Script timed out'));
    }, ASSET_TIMEOUT_MS);
    script.addEventListener(
      'load',
      () => {
        window.clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    script.addEventListener(
      'error',
      () => {
        window.clearTimeout(timer);
        script.remove();
        reject(new Error('Script failed to load'));
      },
      { once: true }
    );
    document.head.appendChild(script);
  });
  assetPromises.set(key, promise);
  promise.catch(() => {
    if (assetPromises.get(key) === promise) assetPromises.delete(key);
  });
  return promise;
}

async function loadVendor(vendor) {
  const tasks = vendor.css.map((href) => loadStylesheet(href));
  tasks.push(loadScript(vendor.js));
  await Promise.all(tasks);
}

// ---------------------------------------------------------------------------
// Player adapters. Each returns { playerId, video, play(), destroy() }.
// ---------------------------------------------------------------------------

function createNativeHandle(host, item) {
  const video = document.createElement('video');
  video.controls = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.setAttribute('playsinline', '');
  video.setAttribute('controlsList', 'nodownload');
  video.src = mediaUrl(item.token);
  host.appendChild(video);
  return {
    playerId: 'native',
    video,
    play: () => video.play(),
    destroy: () => {
      try {
        video.pause();
      } catch {
        // ignore
      }
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // ignore
      }
    },
  };
}

function createPlyrHandle(host, item) {
  const PlyrCtor = window.Plyr;
  if (typeof PlyrCtor !== 'function') throw new Error('Plyr is unavailable');

  const video = document.createElement('video');
  video.setAttribute('playsinline', '');
  video.setAttribute('controls', '');
  video.preload = 'metadata';
  const source = document.createElement('source');
  source.src = mediaUrl(item.token);
  source.type = item.mime || 'video/mp4';
  video.appendChild(source);
  host.appendChild(video);

  let player;
  try {
    player = new PlyrCtor(video, {
      iconUrl: '/player/vendor/plyr/plyr.svg',
      blankVideo: '/player/vendor/plyr/blank.mp4',
    });
  } catch (error) {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore
    }
    host.replaceChildren();
    throw error;
  }

  const underlying = host.querySelector('video');
  if (!underlying) {
    try {
      player.destroy();
    } catch {
      // ignore
    }
    throw new Error('Plyr did not create a video element');
  }

  return {
    playerId: 'plyr',
    video: underlying,
    play: () => player.play(),
    destroy: () => {
      try {
        player.destroy();
      } catch {
        // ignore
      }
      for (const element of host.querySelectorAll('video')) {
        try {
          element.pause();
        } catch {
          // ignore
        }
        element.removeAttribute('src');
        for (const sourceEl of element.querySelectorAll('source')) sourceEl.removeAttribute('src');
        try {
          element.load();
        } catch {
          // ignore
        }
      }
      host.replaceChildren();
    },
  };
}

function createVideoJsHandle(host, item) {
  const videojs = window.videojs;
  if (typeof videojs !== 'function') throw new Error('Video.js is unavailable');

  const video = document.createElement('video');
  video.setAttribute('playsinline', '');
  video.classList.add('video-js');
  host.appendChild(video);

  let player;
  try {
    player = videojs(video, {
      controls: true,
      autoplay: false,
      preload: 'metadata',
      fill: true,
      responsive: true,
      playsinline: true,
      sources: [{ src: mediaUrl(item.token), type: item.mime || 'video/mp4' }],
      html5: { nativeTextTracks: true },
    });
  } catch (error) {
    try {
      if (player) player.dispose();
    } catch {
      // ignore
    }
    host.replaceChildren();
    throw error;
  }

  const underlying = host.querySelector('video');
  if (!underlying) {
    try {
      player.dispose();
    } catch {
      // ignore
    }
    throw new Error('Video.js did not create a video element');
  }

  // Video.js can drop an immediate play() while it is still switching sources.
  // Waiting for metadata guarantees its source pipeline has settled.
  const startPlayback = () => player.play();
  const playWhenReady = () => {
    if (underlying.readyState >= 1) return startPlayback();
    return new Promise((resolve, reject) => {
      underlying.addEventListener(
        'loadedmetadata',
        () => {
          try {
            const result = startPlayback();
            if (result && typeof result.then === 'function') result.then(resolve, reject);
            else resolve();
          } catch (error) {
            reject(error);
          }
        },
        { once: true }
      );
    });
  };

  return {
    playerId: 'videojs',
    video: underlying,
    play: playWhenReady,
    destroy: () => {
      try {
        player.pause();
      } catch {
        // ignore
      }
      try {
        player.dispose();
      } catch {
        // ignore
      }
      try {
        underlying.pause();
        underlying.removeAttribute('src');
        underlying.load();
      } catch {
        // ignore
      }
      host.replaceChildren();
    },
  };
}

function createArtPlayerHandle(host, item) {
  const ArtplayerCtor = window.Artplayer;
  if (typeof ArtplayerCtor !== 'function') throw new Error('ArtPlayer is unavailable');

  let player;
  try {
    player = new ArtplayerCtor({
      container: host,
      url: mediaUrl(item.token),
      type: item.mime === 'video/webm' ? 'webm' : 'mp4',
      autoplay: false,
      playsInline: true,
      autoSize: false,
    });
  } catch (error) {
    try {
      if (player) player.destroy(true);
    } catch {
      // ignore
    }
    host.replaceChildren();
    throw error;
  }

  const underlying = host.querySelector('video');
  if (!underlying) {
    try {
      player.destroy(true);
    } catch {
      // ignore
    }
    throw new Error('ArtPlayer did not create a video element');
  }

  return {
    playerId: 'artplayer',
    video: underlying,
    play: () => player.play(),
    destroy: () => {
      try {
        player.pause();
      } catch {
        // ignore
      }
      try {
        player.destroy(true);
      } catch {
        // ignore
      }
      try {
        underlying.pause();
        underlying.removeAttribute('src');
        underlying.load();
      } catch {
        // ignore
      }
      host.replaceChildren();
    },
  };
}

async function mountAdapter(playerId, host, item) {
  if (playerId === 'native') return createNativeHandle(host, item);
  const vendor = VENDOR[playerId];
  if (!vendor) throw new Error('Unknown player');
  await loadVendor(vendor);
  if (typeof window[vendor.globalName] !== 'function') {
    throw new Error(`${vendor.label} is unavailable`);
  }
  if (playerId === 'plyr') return createPlyrHandle(host, item);
  if (playerId === 'videojs') return createVideoJsHandle(host, item);
  return createArtPlayerHandle(host, item);
}

// ---------------------------------------------------------------------------
// Playback lifecycle
// ---------------------------------------------------------------------------

function attemptPlay(handle) {
  try {
    const result = handle.play();
    if (result && typeof result.then === 'function') {
      result.catch(() => {
        // Autoplay can be blocked by the browser; the controls still work.
      });
    }
  } catch {
    // Player play() threw synchronously; leave playback to the user.
  }
}

function wireHandle(generation, handle) {
  const video = handle.video;
  const listeners = new AbortController();
  handle.listeners = listeners;
  const { signal } = listeners;

  const isCurrent = () => generation === state.playbackGeneration && state.handle === handle;

  const markReady = () => {
    if (!isCurrent()) return;
    if (video.readyState >= 2) dom.stage.dataset.ready = 'true';
  };
  if (video.readyState >= 2) dom.stage.dataset.ready = 'true';
  for (const eventName of ['loadeddata', 'canplay', 'playing']) {
    video.addEventListener(eventName, markReady, { signal });
  }

  const onError = (event) => {
    if (!isCurrent()) return;
    const target = event.target;
    if (target !== video && !(target instanceof HTMLSourceElement)) return;
    const code = video.error ? video.error.code : 0;
    if (code === 1) return; // aborted — usually a teardown
    let message;
    if (state.streamError && state.activeItem && state.streamError.token === state.activeItem.token) {
      message = state.streamError.message;
    } else if (code === 2) {
      message = 'The stream was interrupted before it could finish. Check your connection and try again.';
    } else if (code === 3) {
      message = "This video couldn't be decoded — its codec isn't supported by this browser.";
    } else {
      message =
        "This video couldn't be played. Its codec or container may not be supported by this browser, or the stream was interrupted.";
    }
    showPlaybackError(message);
  };
  video.addEventListener('error', onError, { signal });
  dom.stage.addEventListener('error', onError, { capture: true, signal });
}

function destroyActivePlayer() {
  const pendingPlayback = state.playbackAbort;
  state.playbackAbort = null;
  if (pendingPlayback) {
    try {
      pendingPlayback.abort();
    } catch {
      // ignore
    }
  }
  const handle = state.handle;
  state.handle = null;
  state.currentPlayerId = null;
  if (handle) {
    try {
      handle.listeners?.abort();
    } catch {
      // ignore
    }
    try {
      handle.destroy();
    } catch {
      // ignore
    }
  }
  clearPlaybackError();
  clearStage();
}

function teardownPlayback() {
  state.playbackGeneration += 1;
  destroyActivePlayer();
}

async function startPlayback(item, options = {}) {
  const source = options.source === 'folder' ? 'folder' : 'file';
  const generation = (state.playbackGeneration += 1);
  destroyActivePlayer();

  state.activeItem = item;
  state.activeSource = source;
  state.streamError = null;

  const requestedId =
    options.playerId && PLAYER_IDS.has(options.playerId)
      ? options.playerId
      : state.forcedPlayer ?? pickRandomPlayer();
  state.requestedPlayerId = requestedId;

  renderViewerHeader(item, source);
  updateStageNote(item, requestedId, false);
  updatePlayerLabel(requestedId);
  updateShuffleButton();

  const host = document.createElement('div');
  host.className = 'player-host';
  dom.stage.replaceChildren(host);
  dom.stage.dataset.player = requestedId;
  dom.stage.dataset.loading = 'true';
  dom.stage.removeAttribute('data-ready');
  dom.stage.removeAttribute('data-fallback');

  const playbackAbort = new AbortController();
  state.playbackAbort = playbackAbort;
  try {
    await ensureStream(item.token, { signal: playbackAbort.signal });
  } catch (error) {
    if (generation !== state.playbackGeneration) return;
    dom.stage.removeAttribute('data-loading');
    const status = error && Number.isFinite(error.status) ? error.status : 0;
    const apiError = {
      code: error && typeof error.code === 'string' ? error.code : undefined,
      message: error && typeof error.message === 'string' ? error.message : undefined,
      retryAfter: error ? error.retryAfter : undefined,
    };
    showPlaybackError(describeOpenError(status, apiError).message);
    return;
  }
  if (generation !== state.playbackGeneration) return;

  let handle = null;
  try {
    handle = await mountAdapter(requestedId, host, item);
  } catch {
    if (generation !== state.playbackGeneration) return; // superseded while loading
    // Fall back to the built-in player whenever the chosen one can't load or start.
    const fallbackHost = document.createElement('div');
    fallbackHost.className = 'player-host';
    dom.stage.replaceChildren(fallbackHost);
    try {
      handle = createNativeHandle(fallbackHost, item);
    } catch {
      dom.stage.removeAttribute('data-loading');
      dom.stage.removeAttribute('data-player');
      updateStageNote(item, requestedId, true);
      showPlaybackError("This video couldn't be prepared for playback. Try another file or reload the page.");
      return;
    }
    dom.stage.dataset.player = 'native';
    dom.stage.dataset.fallback = 'true';
    updateStageNote(item, requestedId, true);
    updatePlayerLabel('native');
  }

  if (generation !== state.playbackGeneration) {
    // A newer playback started while this player was loading. Drop this one.
    try {
      handle.listeners?.abort();
    } catch {
      // ignore
    }
    try {
      handle.destroy();
    } catch {
      // ignore
    }
    return;
  }

  state.handle = handle;
  state.currentPlayerId = handle.playerId;
  dom.stage.removeAttribute('data-loading');
  updatePlayerLabel(handle.playerId);
  wireHandle(generation, handle);
  attemptPlay(handle);
}

function shufflePlayer() {
  if (state.forcedPlayer) return;
  const item = state.activeItem;
  if (!item) return;
  const current = state.currentPlayerId || state.requestedPlayerId;
  const next = current && PLAYER_IDS.has(current) ? pickShufflePlayer(current) : pickRandomPlayer();
  startPlayback(item, { source: state.activeSource || 'file', playerId: next });
}

// ---------------------------------------------------------------------------
// Opening MEGA links
// ---------------------------------------------------------------------------

function applyFileResult(item) {
  teardownPlayback();
  resetFolderPanel();
  state.activeItem = null;
  state.activeSource = null;

  dom.result.hidden = false;
  dom.result.dataset.mode = 'file';
  dom.result.classList.remove('is-solo');
  dom.folderPanel.hidden = true;
  dom.viewerPanel.hidden = false;
  dom.body.classList.add('has-result');

  startPlayback(item, { source: 'file' });
}

async function openLink(rawValue) {
  const raw = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!raw) {
    state.requestSeq += 1;
    const pending = state.abortController;
    state.abortController = null;
    if (pending) {
      try {
        pending.abort();
      } catch {
        // ignore
      }
    }
    setLoading(false);
    showError({
      title: 'Paste a link first',
      message: 'Copy a public MEGA file or folder link and paste it above.',
    });
    dom.linkInput.focus();
    return;
  }

  const seq = (state.requestSeq += 1);
  if (state.abortController) {
    try {
      state.abortController.abort();
    } catch {
      // ignore
    }
  }
  const controller = new AbortController();
  state.abortController = controller;
  clearError();
  setLoading(true);

  let payload;
  try {
    payload = await resolveLink(raw, { signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted || seq !== state.requestSeq) return; // superseded by a newer submit
    state.abortController = null;
    setLoading(false);
    if (error && error.name === 'PlayerError') {
      showError(
        describeOpenError(error.status || 0, {
          code: error.code,
          message: error.message,
          retryAfter: error.retryAfter,
        })
      );
    } else {
      showError({
        title: "Couldn't reach MegaVidPlayer",
        message: "Couldn't reach MEGA or the player engine. Check your connection and try again.",
      });
    }
    return;
  }

  if (seq !== state.requestSeq) return;
  state.abortController = null;
  setLoading(false);

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    showError(unexpectedResponseError());
    return;
  }

  if (payload.kind === 'file') {
    const item = sanitizeItem(payload.item, { requirePlayable: true });
    if (!item) {
      showError(unexpectedResponseError());
      return;
    }
    applyFileResult(item);
    return;
  }

  if (payload.kind === 'folder' && payload.folder && Array.isArray(payload.items)) {
    applyFolderResult(payload);
    return;
  }

  showError(unexpectedResponseError());
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

dom.openForm.addEventListener('submit', (event) => {
  event.preventDefault();
  openLink(dom.linkInput.value);
});

// Handle Enter ourselves so a second link can be submitted even while the
// Watch button is disabled during loading (the first request is aborted).
dom.linkInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  openLink(dom.linkInput.value);
});

dom.shuffleButton.addEventListener('click', shufflePlayer);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'mvp-ask-stream') {
      const port = event.ports && event.ports[0];
      if (!port) return;
      handleStreamQuery(data.token)
        .then((desc) => {
          try {
            port.postMessage(desc ? { ok: true, desc } : { ok: false });
          } catch {
            // ignore
          }
        })
        .catch(() => {
          try {
            port.postMessage({ ok: false });
          } catch {
            // ignore
          }
        });
      return;
    }
    if (data.type === 'mvp-stream-error') {
      const active = state.activeItem;
      if (!active || data.token !== active.token) return;
      const status = Number.isFinite(data.status) ? data.status : 0;
      const message = describeOpenError(status, {
        code: data.code,
        message: data.message,
        retryAfter: data.retryAfter,
      }).message;
      state.streamError = { token: active.token, message };
      showPlaybackError(message);
    }
  });
}

updateShuffleButton();
