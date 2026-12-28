// Shared helpers for the Playwright E2E specs: a full fake-MEGA + app stack, a
// per-page telemetry monitor, UI driving helpers and playback assertions.
// Importing this module has no side effects (it is also scanned by `node --test`).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { createFakeMega } from '../fake-mega.mjs';
import { createApp } from '../../src/app.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(HERE, '..', 'fixtures');

export const PLAYER_LABELS = {
  native: 'Native HTML5',
  plyr: 'Plyr',
  videojs: 'Video.js',
  artplayer: 'ArtPlayer',
};
export const ALL_PLAYERS = Object.keys(PLAYER_LABELS);

export const VENDOR_SCRIPTS = {
  native: null,
  plyr: '/vendor/plyr/plyr.min.js',
  videojs: '/vendor/videojs/video.min.js',
  artplayer: '/vendor/artplayer/artplayer.js',
};
const VENDOR_SCRIPT = VENDOR_SCRIPTS;
const VENDOR_STYLE = {
  native: null,
  plyr: '/vendor/plyr/plyr.css',
  videojs: '/vendor/videojs/video-js.min.css',
  artplayer: null,
};

export const CLIPS = {
  webm: { name: 'clip-webm.webm', bytes: 129543 },
  mp4: { name: 'clip-mp4.mp4', bytes: 96001 },
  second: { name: 'second-clip.webm', bytes: 129543 },
};

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name));
}

/**
 * Start the fake MEGA gateway and the real app on ephemeral loopback ports.
 * Real-format MEGA links point at the fake gateway so the browser exercises the
 * whole UI -> /api/open -> megajs -> fake gateway -> /media/<token> path.
 */
export async function startHarness() {
  const webmBytes = readFixture('clip-webm.webm');
  const mp4Bytes = readFixture('clip-mp4.mp4');
  const fake = await createFakeMega();

  const webm = await fake.addFile({ name: 'clip-webm.webm', data: webmBytes });
  const mp4 = await fake.addFile({ name: 'clip-mp4.mp4', data: mp4Bytes });
  const second = await fake.addFile({ name: 'second-clip.webm', data: webmBytes });
  const quota = await fake.addFile({ name: 'quota-clip.webm', data: webmBytes });
  // MEGA code -4 (ERATELIMIT) is mapped by megajs/backend to HTTP 429 + Retry-After.
  fake.setApiError(quota.handle, -4);

  const folder = await fake.addFolder({
    name: 'Demo Folder',
    children: [
      { name: 'opening.webm', data: webmBytes },
      {
        name: 'nested',
        children: [
          { name: 'feature.mp4', data: mp4Bytes },
          { name: 'deeper', children: [{ name: 'replay.webm', data: webmBytes }] },
        ],
      },
      { name: 'archive.mkv', data: Buffer.from('not a real matroska file') },
      { name: 'notes.txt', data: Buffer.from('ignored non-video file') },
    ],
  });

  const app = createApp({
    api: fake.createApi(),
    forceHttps: false,
    timeoutMs: 4000,
    firstByteTimeoutMs: 4000,
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      app.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      app.off('error', onError);
      resolve();
    };
    app.once('error', onError);
    app.once('listening', onListening);
    app.listen(0, '127.0.0.1');
  });

  const port = app.address().port;
  const origin = `http://127.0.0.1:${port}`;

  return {
    fake,
    app,
    port,
    origin,
    links: {
      webm: webm.link,
      legacyWebm: webm.legacyLink,
      mp4: mp4.link,
      second: second.link,
      quota: quota.link,
      folder: folder.link,
      legacyFolder: folder.legacyLink,
    },
    folderFiles: folder.files,
    async stop() {
      await new Promise((resolve) => {
        app.close(() => resolve());
        app.closeAllConnections?.();
      });
      await fake.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

/**
 * Install request / error / CSP monitors before the page navigates anywhere.
 */
export async function attachMonitor(page, origin) {
  const record = {
    origin,
    requests: [],
    external: [],
    pageErrors: [],
    consoleErrors: [],
    consoleWarnings: [],
  };

  await page.addInitScript(() => {
    window.__mvpCspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__mvpCspViolations.push({
        directive: event.violatedDirective || event.effectiveDirective || 'unknown',
        blockedURI: event.blockedURI || '',
      });
    });
  });

  page.on('request', (request) => {
    const url = request.url();
    record.requests.push(url);
    if (/^(?:https?|wss?):/i.test(url) && !(url === origin || url.startsWith(`${origin}/`))) {
      record.external.push(url);
    }
  });
  page.on('pageerror', (error) => {
    record.pageErrors.push(error && error.stack ? error.stack : String(error));
  });
  page.on('console', (message) => {
    const type = message.type();
    if (type === 'error') record.consoleErrors.push(message.text());
    else if (type === 'warning') record.consoleWarnings.push(message.text());
  });

  return record;
}

export async function readCspViolations(page) {
  try {
    return await page.evaluate(() =>
      Array.isArray(window.__mvpCspViolations) ? window.__mvpCspViolations : []
    );
  } catch {
    return [];
  }
}

export function originPaths(record) {
  return record.requests
    .filter((url) => url === record.origin || url.startsWith(`${record.origin}/`))
    .map((url) => {
      try {
        return new URL(url).pathname;
      } catch {
        return url;
      }
    });
}

export function telemetryProblems(record, cspViolations) {
  const problems = [];
  if (record.external.length) problems.push(`external requests: ${record.external.join(', ')}`);
  if (record.pageErrors.length) problems.push(`page errors: ${record.pageErrors.join(' | ')}`);
  if (record.consoleErrors.length) {
    problems.push(`console errors: ${record.consoleErrors.join(' | ')}`);
  }
  if (cspViolations.length) {
    problems.push(`CSP violations: ${JSON.stringify(cspViolations)}`);
  }
  return problems;
}

export async function expectCleanPage(page, record) {
  const violations = await readCspViolations(page);
  const problems = telemetryProblems(record, violations);
  expect(problems, `telemetry problems: ${problems.join(' ; ')}`).toEqual([]);
}

// ---------------------------------------------------------------------------
// Vendor asset assertions
// ---------------------------------------------------------------------------

/** Returns vendor JS/CSS paths that were loaded but do not belong to allowedPlayers. */
export function unexpectedVendorAssets(record, allowedPlayers) {
  const allowedScripts = new Set(
    allowedPlayers.map((id) => VENDOR_SCRIPT[id]).filter(Boolean)
  );
  const allowedStyles = new Set(allowedPlayers.map((id) => VENDOR_STYLE[id]).filter(Boolean));
  const unexpected = [];
  for (const pathname of new Set(originPaths(record))) {
    if (!pathname.startsWith('/vendor/')) continue;
    if (pathname.endsWith('.js') && !allowedScripts.has(pathname)) unexpected.push(pathname);
    if (pathname.endsWith('.css') && !allowedStyles.has(pathname)) unexpected.push(pathname);
  }
  return unexpected;
}

export function vendorScriptsLoaded(record) {
  return [
    ...new Set(originPaths(record).filter((p) => p.startsWith('/vendor/') && p.endsWith('.js'))),
  ];
}

// ---------------------------------------------------------------------------
// UI driving
// ---------------------------------------------------------------------------

export async function openApp(page, origin, options = {}) {
  const query = options.player ? `?player=${encodeURIComponent(options.player)}` : '';
  await page.goto(`${origin}/${query}`, { waitUntil: 'load' });
}

export async function submitLink(page, url, options = {}) {
  const input = page.locator('#mega-link');
  await input.fill(url);
  if (options.useEnter) {
    await input.press('Enter');
  } else {
    await page.locator('#watch-button').click();
  }
}

export async function waitForViewer(page, playerId) {
  await expect(page.locator('#viewer-panel')).toBeVisible();
  const stage = page.locator('#stage');
  if (playerId) {
    await expect(stage).toHaveAttribute('data-player', playerId, { timeout: 15_000 });
  } else {
    await expect(stage).toHaveAttribute(
      'data-player',
      /^(?:native|plyr|videojs|artplayer)$/,
      { timeout: 15_000 }
    );
  }
  await expect(stage).toHaveAttribute('data-ready', 'true', { timeout: 20_000 });
  await expect(page.locator('#stage video')).toHaveCount(1);
  await expect(page.locator('#viewer-name')).not.toHaveText('');
}

/**
 * Wait for the inner <video> to be ready, mute it, play it, confirm that time
 * advances, seek to ~2s and confirm the seek landed (within 0.75s) and that
 * playback continues afterwards. Runs in the page.
 */
export async function exercisePlayback(page) {
  return page.evaluate(async () => {
    const video = document.querySelector('#stage video');
    if (!video) return { ok: false, reason: 'no video element' };

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitForEvent = (target, eventName, timeoutMs) =>
      new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          target.removeEventListener(eventName, onEvent);
          resolve(value);
        };
        const onEvent = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        target.addEventListener(eventName, onEvent);
      });

    if (video.readyState < 2) await waitForEvent(video, 'loadeddata', 10_000);
    const readyState = video.readyState;
    const duration = video.duration;

    video.muted = true;
    try {
      await video.play();
    } catch (error) {
      return { ok: false, reason: `play() rejected: ${error && error.name}`, readyState, duration };
    }

    const start = video.currentTime;
    let advanced = false;
    const advanceDeadline = performance.now() + 5_000;
    while (performance.now() < advanceDeadline) {
      if (video.currentTime > start + 0.15 || video.ended) {
        advanced = true;
        break;
      }
      await sleep(40);
    }
    const afterAdvance = video.currentTime;

    const target = Math.min(
      2,
      Math.max(0.25, (Number.isFinite(video.duration) ? video.duration : 4) - 0.5)
    );
    video.currentTime = target;
    const seeked = await waitForEvent(video, 'seeked', 5_000);
    await sleep(50);
    const afterSeek = video.currentTime;
    const near = Math.abs(afterSeek - target) <= 0.75;

    // Make sure playback keeps going after the seek (seeking an ended video
    // leaves it paused, so ask it to play again).
    try {
      await video.play();
    } catch {
      // ignore — reported through `resumed` below
    }
    const resumeStart = video.currentTime;
    let resumed = false;
    const resumeDeadline = performance.now() + 4_000;
    while (performance.now() < resumeDeadline) {
      if (video.currentTime > resumeStart + 0.1 || video.ended) {
        resumed = true;
        break;
      }
      await sleep(40);
    }

    return {
      ok: advanced && seeked && near && resumed,
      readyState,
      duration,
      start,
      afterAdvance,
      advanced,
      target,
      seeked,
      afterSeek,
      near,
      resumed,
      paused: video.paused,
    };
  });
}

export const PLAYER_STAGE = '#stage';
