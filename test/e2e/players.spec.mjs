// Playwright E2E specs for MegaVidPlayer. Run with `npm run test:e2e`.
//
// `node --test` (npm test) treats every `.mjs` under test/ as a test file, so the
// Playwright registrations are guarded: under node:test's child process
// (NODE_TEST_CONTEXT set) this file only imports modules and registers nothing.

import { test, expect } from '@playwright/test';
import {
  startHarness,
  attachMonitor,
  expectCleanPage,
  unexpectedVendorAssets,
  vendorScriptsLoaded,
  VENDOR_SCRIPTS,
  PLAYER_LABELS,
  ALL_PLAYERS,
  CLIPS,
  openApp,
  submitLink,
  waitForViewer,
  exercisePlayback,
  originPaths,
  readCspViolations,
} from './helpers.mjs';

if (!process.env.NODE_TEST_CONTEXT) {
  let harness;

  test.beforeAll(async () => {
    harness = await startHarness();
  });

  test.afterAll(async () => {
    await harness?.stop();
  });

  // -------------------------------------------------------------------------
  // Helpers local to the spec
  // -------------------------------------------------------------------------

  // Browser-generated resource-load lines for deliberately induced network
  // failures (4xx/5xx/aborted routes) are not application console errors.
  const NETWORK_CONSOLE_RE =
    /Failed to load resource: the server responded with a status of \d+|net::ERR_(?:FAILED|ABORTED|CONNECTION_REFUSED|EMPTY_RESPONSE)/;

  async function expectHealthyPage(page, record, { allowNetworkConsole = false } = {}) {
    const violations = await readCspViolations(page);
    expect(record.pageErrors, 'page errors').toEqual([]);
    expect(record.external, 'external requests').toEqual([]);
    expect(violations, 'CSP violations').toEqual([]);
    const consoleErrors = allowNetworkConsole
      ? record.consoleErrors.filter((text) => !NETWORK_CONSOLE_RE.test(text))
      : record.consoleErrors;
    expect(consoleErrors, 'console errors').toEqual([]);
  }

  function expectVendorUsage(record, allowedPlayers) {
    expect(unexpectedVendorAssets(record, allowedPlayers)).toEqual([]);
    const expected = [
      ...new Set(allowedPlayers.map((id) => VENDOR_SCRIPTS[id]).filter(Boolean)),
    ].sort();
    expect(vendorScriptsLoaded(record).sort()).toEqual(expected);
  }

  function expectNoPlyrRemote(record) {
    expect(record.requests.some((url) => /cdn\.plyr\.io/i.test(url))).toBe(false);
  }

  function expectPlyrLocalAssets(record, origin) {
    expectNoPlyrRemote(record);
    const assetUrls = record.requests.filter((url) => /plyr\.svg|blank\.mp4/.test(url));
    for (const url of assetUrls) {
      expect(
        url === `${origin}/vendor/plyr/plyr.svg` || url === `${origin}/vendor/plyr/blank.mp4`,
        `unexpected Plyr asset request: ${url}`
      ).toBe(true);
    }
    // Plyr's icon sprite must come from the local vendored copy.
    expect(assetUrls).toContain(`${origin}/vendor/plyr/plyr.svg`);
  }

  async function expectStageFilled(page, playerId) {
    await expect(page.locator('#stage')).toHaveAttribute('data-player', playerId);
    const stage = page.locator('#stage');
    const stageBox = await stage.boundingBox();
    expect(stageBox, 'stage bounding box').not.toBeNull();
    const ratio = stageBox.width / stageBox.height;
    expect(Math.abs(ratio - 16 / 9), `stage ratio ${ratio}`).toBeLessThan(0.03);

    const host = page.locator('#stage > .player-host');
    await expect(host).toHaveCount(1);
    const video = page.locator('#stage video');
    await expect(video).toHaveCount(1);
    const videoBox = await video.boundingBox();
    expect(videoBox, 'video bounding box').not.toBeNull();
    expect(Math.abs(videoBox.width - stageBox.width), 'video width fills stage').toBeLessThanOrEqual(4);
    expect(Math.abs(videoBox.height - stageBox.height), 'video height fills stage').toBeLessThanOrEqual(4);
    await expect(video).toBeVisible();
  }

  async function markCurrentPlayer(page) {
    await page.evaluate(() => {
      window.__mvpPrevHost = document.querySelector('#stage .player-host');
      window.__mvpPrevVideo = document.querySelector('#stage video');
    });
  }

  async function readRemountState(page) {
    return page.evaluate(() => {
      const hosts = document.querySelectorAll('#stage .player-host');
      const videos = document.querySelectorAll('#stage video');
      const host = hosts[0];
      const video = videos[0];
      return {
        hostCount: hosts.length,
        videoCount: videos.length,
        sameHost: hosts.length === 1 && host === window.__mvpPrevHost,
        sameVideo: videos.length === 1 && video === window.__mvpPrevVideo,
        oldHostConnected: Boolean(window.__mvpPrevHost && window.__mvpPrevHost.isConnected),
        oldVideoConnected: Boolean(window.__mvpPrevVideo && window.__mvpPrevVideo.isConnected),
        videoInsideHost: Boolean(host && video && host.contains(video)),
      };
    });
  }

  async function waitForNewPlayer(page, previousId) {
    const stage = page.locator('#stage');
    await expect
      .poll(
        async () => {
          const player = await stage.getAttribute('data-player');
          const ready = await stage.getAttribute('data-ready');
          return player && player !== previousId && ready === 'true' ? player : '';
        },
        { timeout: 20_000 }
      )
      .not.toBe('');
    return stage.getAttribute('data-player');
  }

  // -------------------------------------------------------------------------
  // Landing page
  // -------------------------------------------------------------------------

  test('landing page renders its content with no inline scripts/handlers and no external requests', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin);

    await expect(page).toHaveTitle(/MegaVidPlayer/);
    await expect(page.locator('h1')).toContainText('Paste a MEGA link.');
    await expect(page.locator('.badge-local')).toContainText('local · private');
    await expect(page.locator('label[for="mega-link"]')).toBeVisible();
    await expect(page.locator('#mega-link')).toHaveAttribute('placeholder', 'https://mega.nz/file/...');
    await expect(page.locator('#watch-button')).toContainText('Watch');
    await expect(page.locator('#link-hint')).toContainText('Password-protected links');
    await expect(page.locator('#status-region')).toBeHidden();
    await expect(page.locator('#error-region')).toBeHidden();
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('#landing')).toBeVisible();
    await expect(page.locator('#landing .card')).toHaveCount(4);
    await expect(page.locator('footer')).toContainText('not affiliated with');
    await expect(page.locator('footer')).toContainText('codecs');

    const inlineAudit = await page.evaluate(() => {
      const inlineScripts = [...document.querySelectorAll('script')].filter((s) => !s.src).length;
      const inlineHandlers = [...document.querySelectorAll('*')].filter((el) =>
        [...el.attributes].some((attr) => /^on/i.test(attr.name))
      ).length;
      return { inlineScripts, inlineHandlers };
    });
    expect(inlineAudit).toEqual({ inlineScripts: 0, inlineHandlers: 0 });

    expect(record.requests.length).toBeGreaterThan(0);
    expect(originPaths(record).filter((p) => p.startsWith('/vendor/'))).toEqual([]);
    expect(vendorScriptsLoaded(record)).toEqual([]);
    await expectCleanPage(page, record);
  });

  test('landing page fits a 390x844 phone viewport without horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin);

    await expect(page.locator('h1')).toBeVisible();
    await expect(page.locator('#mega-link')).toBeVisible();
    await expect(page.locator('#watch-button')).toBeVisible();
    await expect(page.locator('#landing .card')).toHaveCount(4);
    await expect(page.locator('#landing .card').first()).toBeVisible();

    const layout = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const clipped = [...document.querySelectorAll('body *')]
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const name =
            el.tagName.toLowerCase() +
            (el.id ? `#${el.id}` : el.classList.length ? `.${[...el.classList].join('.')}` : '');
          return { name, left: rect.left, right: rect.right, width: rect.width };
        })
        .filter((item) => item.width > 0 && (item.left < -1 || item.right > vw + 1))
        .map((item) => `${item.name} [${Math.round(item.left)}..${Math.round(item.right)}]`);
      const form = document.querySelector('#open-form').getBoundingClientRect();
      const cards = [...document.querySelectorAll('#landing .card')].map((card) =>
        card.getBoundingClientRect()
      );
      return {
        vw,
        scrollWidth: document.documentElement.scrollWidth,
        clipped,
        formFits: form.left >= -1 && form.right <= vw + 1,
        cardsStacked: cards.every((rect, index) =>
          index === 0 ? true : rect.top >= cards[index - 1].bottom - 1
        ),
      };
    });
    expect(layout.clipped).toEqual([]);
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.vw + 1);
    expect(layout.formFits).toBe(true);
    expect(layout.cardsStacked).toBe(true);
    await expectCleanPage(page, record);
  });

  // -------------------------------------------------------------------------
  // Forced player: WebM
  // -------------------------------------------------------------------------

  for (const playerId of ALL_PLAYERS) {
    test(`forced ${playerId}: WebM plays, seeks, switches file and tears down cleanly`, async ({ page }) => {
      test.setTimeout(60_000);
      const record = await attachMonitor(page, harness.origin);
      await openApp(page, harness.origin, { player: playerId });
      await expect(page.locator('#mega-link')).toBeVisible();

      // Lazy loading: nothing under /vendor is fetched before a player is chosen.
      expect(vendorScriptsLoaded(record)).toEqual([]);
      expect(originPaths(record).filter((p) => p.startsWith('/vendor/'))).toEqual([]);

      // Keyboard submit (Enter) is part of the UI contract.
      await submitLink(page, harness.links.webm, { useEnter: true });
      await waitForViewer(page, playerId);

      await expect(page.locator('#player-name')).toHaveText(PLAYER_LABELS[playerId]);
      await expect(page.locator('#viewer-name')).toHaveText(CLIPS.webm.name);
      await expect(page.locator('#viewer-eyebrow')).toHaveText('Direct file');
      await expect(page.locator('#viewer-path')).toBeHidden();
      await expect(page.locator('#viewer-size')).toHaveText('127 KB');
      await expect(page.locator('#viewer-format')).toHaveText('WebM');
      await expect(page.locator('#stage')).not.toHaveAttribute('data-fallback', 'true');
      await expect(page.locator('#stage-note')).toBeHidden();
      await expect(page.locator('#playback-error')).toBeHidden();
      await expect(page.locator('#shuffle-button')).toBeDisabled();
      await expect(page.locator('#shuffle-button')).toHaveAttribute(
        'title',
        `Player is fixed by the ?player=${playerId} URL parameter.`
      );

      // Privacy: nothing is persisted in web storage and the link never enters the URL.
      const storage = await page.evaluate(() => ({
        local: window.localStorage.length,
        session: window.sessionStorage.length,
      }));
      expect(storage).toEqual({ local: 0, session: 0 });
      expect(page.url()).not.toContain('mega.nz');

      expectVendorUsage(record, [playerId]);
      await expectStageFilled(page, playerId);

      const first = await exercisePlayback(page);
      expect(first, `first playback: ${JSON.stringify(first)}`).toMatchObject({
        ok: true,
        advanced: true,
        seeked: true,
        near: true,
        resumed: true,
      });

      await markCurrentPlayer(page);

      // Switch directly to another file through the UI with the same forced player.
      await submitLink(page, harness.links.second);
      await expect(page.locator('#viewer-name')).toHaveText(CLIPS.second.name);
      await waitForViewer(page, playerId);

      const remount = await readRemountState(page);
      expect(remount).toEqual({
        hostCount: 1,
        videoCount: 1,
        sameHost: false,
        sameVideo: false,
        oldHostConnected: false,
        oldVideoConnected: false,
        videoInsideHost: true,
      });
      await expect(page.locator('#player-name')).toHaveText(PLAYER_LABELS[playerId]);
      await expect(page.locator('#stage')).not.toHaveAttribute('data-fallback', 'true');
      await expect(page.locator('#shuffle-button')).toBeDisabled();
      await expectStageFilled(page, playerId);

      const second = await exercisePlayback(page);
      expect(second, `second playback: ${JSON.stringify(second)}`).toMatchObject({ ok: true });

      // Two distinct tokens were streamed; each file went through /api/open once.
      const mediaPaths = originPaths(record).filter((p) => p.startsWith('/media/'));
      expect(new Set(mediaPaths).size).toBeGreaterThanOrEqual(2);
      expect(originPaths(record).filter((p) => p === '/api/open')).toHaveLength(2);

      expectVendorUsage(record, [playerId]);
      if (playerId === 'plyr') {
        expectPlyrLocalAssets(record, harness.origin);
      } else {
        expectNoPlyrRemote(record);
      }
      if (playerId === 'native') {
        expect(originPaths(record).filter((p) => p.startsWith('/vendor/'))).toEqual([]);
      }
      await expectHealthyPage(page, record);
    });
  }

  // -------------------------------------------------------------------------
  // Forced player: MP4 (only where H.264 is available)
  // -------------------------------------------------------------------------

  for (const playerId of ALL_PLAYERS) {
    test(`forced ${playerId}: MP4 plays when the browser supports H.264`, async ({ page }) => {
      test.setTimeout(60_000);
      const record = await attachMonitor(page, harness.origin);
      await openApp(page, harness.origin, { player: playerId });

      const canPlayH264 = await page.evaluate(() => {
        const video = document.createElement('video');
        return video.canPlayType('video/mp4; codecs="avc1.42E01E"') !== '';
      });
      test.skip(
        !canPlayH264,
        'System Chrome reports no H.264 (avc1.42E01E) decoding support; MP4 playback skipped.'
      );

      await submitLink(page, harness.links.mp4);
      await waitForViewer(page, playerId);
      await expect(page.locator('#player-name')).toHaveText(PLAYER_LABELS[playerId]);
      await expect(page.locator('#viewer-name')).toHaveText(CLIPS.mp4.name);
      await expect(page.locator('#viewer-size')).toHaveText('93.8 KB');
      await expect(page.locator('#viewer-format')).toHaveText('MP4');
      await expect(page.locator('#stage')).not.toHaveAttribute('data-fallback', 'true');
      await expect(page.locator('#playback-error')).toBeHidden();
      expectVendorUsage(record, [playerId]);
      await expectStageFilled(page, playerId);

      const first = await exercisePlayback(page);
      expect(first, `MP4 playback: ${JSON.stringify(first)}`).toMatchObject({
        ok: true,
        advanced: true,
        seeked: true,
        near: true,
        resumed: true,
      });

      await markCurrentPlayer(page);
      await submitLink(page, harness.links.second);
      await expect(page.locator('#viewer-name')).toHaveText(CLIPS.second.name);
      await waitForViewer(page, playerId);
      const remount = await readRemountState(page);
      expect(remount).toEqual({
        hostCount: 1,
        videoCount: 1,
        sameHost: false,
        sameVideo: false,
        oldHostConnected: false,
        oldVideoConnected: false,
        videoInsideHost: true,
      });
      await expect(page.locator('#player-name')).toHaveText(PLAYER_LABELS[playerId]);

      const second = await exercisePlayback(page);
      expect(second, `MP4 second playback: ${JSON.stringify(second)}`).toMatchObject({ ok: true });

      expectVendorUsage(record, [playerId]);
      if (playerId === 'plyr') expectPlyrLocalAssets(record, harness.origin);
      await expectHealthyPage(page, record);
    });
  }

  // -------------------------------------------------------------------------
  // Random mode + Shuffle
  // -------------------------------------------------------------------------

  test('random mode: valid player, lazy vendor loading, Shuffle changes player without reopening the link', async ({ page }) => {
    test.setTimeout(120_000);
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin);
    await expect(page.locator('#mega-link')).toBeVisible();
    expect(vendorScriptsLoaded(record)).toEqual([]);

    await submitLink(page, harness.links.webm);
    await waitForViewer(page);

    const firstPlayer = await page.locator('#stage').getAttribute('data-player');
    expect(ALL_PLAYERS).toContain(firstPlayer);
    await expect(page.locator('#player-name')).toHaveText(PLAYER_LABELS[firstPlayer]);
    await expect(page.locator('#stage')).not.toHaveAttribute('data-fallback', 'true');
    await expect(page.locator('#shuffle-button')).toBeEnabled();
    await expect(page.locator('#shuffle-button')).toHaveAttribute(
      'title',
      'Pick a different player at random'
    );
    expectVendorUsage(record, [firstPlayer]);
    await expectStageFilled(page, firstPlayer);

    const first = await exercisePlayback(page);
    expect(first, `initial random playback (${firstPlayer}): ${JSON.stringify(first)}`).toMatchObject({
      ok: true,
    });

    const seen = [firstPlayer];
    const rounds = 5;
    for (let round = 0; round < rounds; round += 1) {
      const previous = seen[seen.length - 1];
      await markCurrentPlayer(page);
      await page.locator('#shuffle-button').click();
      const next = await waitForNewPlayer(page, previous);
      expect(ALL_PLAYERS).toContain(next);
      expect(next).not.toBe(previous);
      seen.push(next);

      await expect(page.locator('#player-name')).toHaveText(PLAYER_LABELS[next]);
      await expect(page.locator('#stage')).toHaveAttribute('data-player', next);
      await expect(page.locator('#stage')).not.toHaveAttribute('data-fallback', 'true');
      await expect(page.locator('#shuffle-button')).toBeEnabled();
      await expect(page.locator('#viewer-name')).toHaveText(CLIPS.webm.name);
      await expectStageFilled(page, next);

      const remount = await readRemountState(page);
      expect(remount).toEqual({
        hostCount: 1,
        videoCount: 1,
        sameHost: false,
        sameVideo: false,
        oldHostConnected: false,
        oldVideoConnected: false,
        videoInsideHost: true,
      });

      const result = await exercisePlayback(page);
      expect(result, `shuffle round ${round + 1} (${next}): ${JSON.stringify(result)}`).toMatchObject({
        ok: true,
      });

      // Vendor scripts accumulate lazily, exactly one per vendor player seen so far.
      expectVendorUsage(record, seen);
    }

    for (let i = 1; i < seen.length; i += 1) {
      expect(seen[i]).not.toBe(seen[i - 1]);
    }
    expect(new Set(seen).size).toBeGreaterThanOrEqual(2);
    // Shuffle must never re-open the MEGA link.
    expect(originPaths(record).filter((p) => p === '/api/open')).toHaveLength(1);
    if (seen.includes('plyr')) expectPlyrLocalAssets(record, harness.origin);
    await expectHealthyPage(page, record);
  });

  test('unknown ?player value is ignored and falls back to random selection', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin, { player: 'bogus' });
    await submitLink(page, harness.links.webm);
    await waitForViewer(page);

    const chosen = await page.locator('#stage').getAttribute('data-player');
    expect(ALL_PLAYERS).toContain(chosen);
    await expect(page.locator('#player-name')).toHaveText(PLAYER_LABELS[chosen]);
    await expect(page.locator('#shuffle-button')).toBeEnabled();
    const shuffleTitle = await page.locator('#shuffle-button').getAttribute('title');
    expect(shuffleTitle).not.toContain('?player=');
    expect(vendorScriptsLoaded(record)).toEqual(
      VENDOR_SCRIPTS[chosen] ? [VENDOR_SCRIPTS[chosen]] : []
    );
    expect(page.url()).toContain('?player=bogus');
    await expectHealthyPage(page, record);
  });

  test('forced player via URL disables Shuffle with an explanatory title', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin, { player: 'native' });
    await submitLink(page, harness.links.webm);
    await waitForViewer(page, 'native');
    const shuffle = page.locator('#shuffle-button');
    await expect(shuffle).toBeDisabled();
    await expect(shuffle).toHaveAttribute(
      'title',
      'Player is fixed by the ?player=native URL parameter.'
    );
    await exercisePlayback(page);
    await expectHealthyPage(page, record);
  });

  // -------------------------------------------------------------------------
  // Fallback when the chosen vendor player is unavailable
  // -------------------------------------------------------------------------

  test('missing vendor global falls back to the built-in player with a note', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);
    // The script request succeeds but defines no global, simulating a broken vendor bundle.
    await page.route('**/vendor/plyr/plyr.min.js', (route) =>
      route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: '' })
    );
    await openApp(page, harness.origin, { player: 'plyr' });
    await submitLink(page, harness.links.webm);
    await waitForViewer(page, 'native');

    await expect(page.locator('#stage')).toHaveAttribute('data-fallback', 'true');
    await expect(page.locator('#player-name')).toHaveText('Native HTML5');
    await expect(page.locator('#stage-note')).toBeVisible();
    await expect(page.locator('#stage-note')).toHaveText(
      "Plyr couldn't load — using the built-in player."
    );
    await expect(page.locator('#shuffle-button')).toBeDisabled();
    await expect(page.locator('#shuffle-button')).toHaveAttribute(
      'title',
      'Player is fixed by the ?player=plyr URL parameter.'
    );
    expect(vendorScriptsLoaded(record)).toEqual(['/vendor/plyr/plyr.min.js']);
    await expectStageFilled(page, 'native');

    const result = await exercisePlayback(page);
    expect(result, `fallback playback: ${JSON.stringify(result)}`).toMatchObject({ ok: true });
    await expectHealthyPage(page, record);
  });

  // -------------------------------------------------------------------------
  // Folder UX
  // -------------------------------------------------------------------------

  test('folder UX: nested paths, sizes, disabled unsupported file, selection highlight and playback', async ({ page }) => {
    test.setTimeout(60_000);
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin);
    await submitLink(page, harness.links.folder);

    const folderPanel = page.locator('#folder-panel');
    await expect(folderPanel).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#folder-name')).toHaveText('Demo Folder');
    await expect(page.locator('#folder-meta')).toHaveText('4 videos · 3 playable');
    await expect(page.locator('#folder-note')).toHaveText('Pick a video to start watching.');
    await expect(page.locator('#viewer-panel')).toBeHidden();
    await expect(page.locator('#result')).toHaveAttribute('data-mode', 'folder');
    await expect(page.locator('body')).toHaveClass(/has-result/);
    await expect(page.locator('#stage')).not.toHaveAttribute('data-ready', 'true');

    const items = page.locator('#folder-list .folder-item');
    await expect(items).toHaveCount(4);

    // 0: root-level WebM
    await expect(items.nth(0)).toHaveAttribute('data-path', 'opening.webm');
    await expect(items.nth(0)).toHaveAttribute('data-playable', 'true');
    await expect(items.nth(0).locator('.folder-name')).toHaveText('opening.webm');
    await expect(items.nth(0).locator('.folder-path')).toHaveCount(0);
    await expect(items.nth(0).locator('.tag')).toHaveText(['WebM', '127 KB']);
    await expect(items.nth(0)).toBeEnabled();
    await expect(items.nth(0)).not.toHaveAttribute('aria-current', 'true');

    // 1: nested MP4
    await expect(items.nth(1)).toHaveAttribute('data-path', 'nested/feature.mp4');
    await expect(items.nth(1).locator('.folder-name')).toHaveText('feature.mp4');
    await expect(items.nth(1).locator('.folder-path')).toHaveText('nested/feature.mp4');
    await expect(items.nth(1).locator('.tag')).toHaveText(['MP4', '93.8 KB']);

    // 2: deeply nested WebM
    await expect(items.nth(2)).toHaveAttribute('data-path', 'nested/deeper/replay.webm');
    await expect(items.nth(2).locator('.folder-name')).toHaveText('replay.webm');
    await expect(items.nth(2).locator('.folder-path')).toHaveText('nested/deeper/replay.webm');
    await expect(items.nth(2).locator('.tag')).toHaveText(['WebM', '127 KB']);

    // 3: MKV is listed but disabled, with the reason shown.
    await expect(items.nth(3)).toHaveAttribute('data-path', 'archive.mkv');
    await expect(items.nth(3)).toHaveAttribute('data-playable', 'false');
    await expect(items.nth(3)).toBeDisabled();
    await expect(items.nth(3)).toHaveAttribute('aria-disabled', 'true');
    await expect(items.nth(3).locator('.folder-reason')).toHaveText(
      'MKV is not playable in browsers.'
    );
    await expect(items.nth(3).locator('.tag')).toHaveText(['MKV', '24 B']);
    // Non-video files are omitted entirely.
    await expect(page.locator('#folder-list')).not.toContainText('notes.txt');

    // Click a playable nested WebM.
    await items.nth(2).click();
    await waitForViewer(page);
    const firstPlayer = await page.locator('#stage').getAttribute('data-player');
    expect(ALL_PLAYERS).toContain(firstPlayer);
    await expect(page.locator('#viewer-panel')).toBeVisible();
    await expect(page.locator('#viewer-eyebrow')).toHaveText('Playing from folder');
    await expect(page.locator('#viewer-name')).toHaveText('replay.webm');
    await expect(page.locator('#viewer-path')).toBeVisible();
    await expect(page.locator('#viewer-path')).toHaveText('nested/deeper/replay.webm');
    await expect(page.locator('#viewer-size')).toHaveText('127 KB');
    await expect(page.locator('#viewer-format')).toHaveText('WebM');
    await expect(page.locator('#player-name')).toHaveText(PLAYER_LABELS[firstPlayer]);
    await expect(items.nth(2)).toHaveAttribute('aria-current', 'true');
    await expect(items.nth(0)).not.toHaveAttribute('aria-current', 'true');
    await expect(page.locator('#folder-list .folder-item[aria-current="true"]')).toHaveCount(1);
    await expect(page.locator('#shuffle-button')).toBeEnabled();
    await expect(page.locator('#stage')).not.toHaveAttribute('data-fallback', 'true');
    await expectStageFilled(page, firstPlayer);

    const first = await exercisePlayback(page);
    expect(first, `folder first playback (${firstPlayer}): ${JSON.stringify(first)}`).toMatchObject({
      ok: true,
    });

    // Click the root WebM: selection moves and a fresh host/video mounts.
    await markCurrentPlayer(page);
    await items.nth(0).click();
    await expect(page.locator('#viewer-name')).toHaveText('opening.webm');
    await waitForViewer(page);
    await expect(page.locator('#viewer-path')).toBeHidden();
    await expect(page.locator('#viewer-eyebrow')).toHaveText('Playing from folder');
    await expect(items.nth(0)).toHaveAttribute('aria-current', 'true');
    await expect(items.nth(2)).not.toHaveAttribute('aria-current', 'true');
    await expect(page.locator('#folder-list .folder-item[aria-current="true"]')).toHaveCount(1);

    const remount = await readRemountState(page);
    expect(remount).toEqual({
      hostCount: 1,
      videoCount: 1,
      sameHost: false,
      sameVideo: false,
      oldHostConnected: false,
      oldVideoConnected: false,
      videoInsideHost: true,
    });
    const second = await exercisePlayback(page);
    expect(second, `folder second playback: ${JSON.stringify(second)}`).toMatchObject({ ok: true });

    // Clicking folder entries never re-opens the MEGA folder link.
    expect(originPaths(record).filter((p) => p === '/api/open')).toHaveLength(1);
    const mediaPaths = originPaths(record).filter((p) => p.startsWith('/media/'));
    expect(new Set(mediaPaths).size).toBe(2);
    const seenPlayers = [...new Set([firstPlayer, await page.locator('#stage').getAttribute('data-player')])];
    for (const id of seenPlayers) expectVendorUsage(record, seenPlayers);
    if (seenPlayers.includes('plyr')) expectPlyrLocalAssets(record, harness.origin);
    await expectHealthyPage(page, record);
  });

  test('folder view works on a 390x844 phone viewport without horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin, { player: 'native' });
    await submitLink(page, harness.links.folder);

    await expect(page.locator('#folder-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#folder-list .folder-item')).toHaveCount(4);

    const checkOverflow = async () => {
      const clipped = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        return [...document.querySelectorAll('main *')]
          .filter((el) => el.getClientRects().length > 0)
          .map((el) => {
            const rect = el.getBoundingClientRect();
            const name =
              el.tagName.toLowerCase() +
              (el.id ? `#${el.id}` : el.classList.length ? `.${[...el.classList].join('.')}` : '');
            return { name, left: rect.left, right: rect.right, width: rect.width };
          })
          .filter((item) => item.width > 0 && (item.left < -1 || item.right > vw + 1))
          .map((item) => `${item.name} [${Math.round(item.left)}..${Math.round(item.right)}]`);
      });
      expect(clipped).toEqual([]);
    };

    await checkOverflow();
    await page.locator('#folder-list .folder-item[data-index="2"]').click();
    await waitForViewer(page, 'native');
    await expect(page.locator('#viewer-name')).toHaveText('replay.webm');
    await expectStageFilled(page, 'native');
    await checkOverflow();

    const result = await exercisePlayback(page);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    await expectHealthyPage(page, record);
  });

  // -------------------------------------------------------------------------
  // Error UX
  // -------------------------------------------------------------------------

  test('invalid link shows a friendly alert without raw errors and keeps the form usable', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin);
    await submitLink(page, 'not a mega link');

    const alert = page.locator('#error-region');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert).toHaveAttribute('data-code', 'INVALID_URL');
    await expect(page.locator('#error-title')).toHaveText("That link doesn't look right");
    await expect(page.locator('#error-text')).toContainText('Only https MEGA links are supported.');
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('#status-region')).toBeHidden();
    await expect(page.locator('#watch-button')).toBeEnabled();
    await expect(page.locator('#watch-label')).toHaveText('Watch');

    const alertText = await alert.innerText();
    expect(alertText).not.toContain('AppError');
    expect(alertText).not.toMatch(/\n\s+at\s/);
    expect(alertText).not.toContain('not a mega link');
    await expectHealthyPage(page, record, { allowNetworkConsole: true });
  });

  test('password-protected link is refused with a clear alert and never echoes the key', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin);
    await submitLink(page, 'https://mega.nz/file/AbCdEfGh#P!super-secret-key');

    const alert = page.locator('#error-region');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('data-code', 'PASSWORD_UNSUPPORTED');
    await expect(page.locator('#error-title')).toHaveText("Password-protected links aren't supported");
    await expect(page.locator('#error-text')).toHaveText(
      'Password-protected MEGA links are not supported.'
    );
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('#watch-button')).toBeEnabled();

    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain('super-secret-key');
    expect(bodyText).not.toContain('P!');
    await expectHealthyPage(page, record, { allowNetworkConsole: true });
  });

  test('MEGA quota failure (fake API -4) returns 429 with Retry-After and a friendly retry hint', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);
    const openResponse = page.waitForResponse(
      (response) =>
        response.url() === `${harness.origin}/api/open` && response.request().method() === 'POST'
    );
    await openApp(page, harness.origin);
    await submitLink(page, harness.links.quota);
    const response = await openResponse;
    expect(response.status()).toBe(429);
    expect(response.headers()['retry-after']).toBe('60');
    const body = await response.json();
    expect(body.error).toMatchObject({ code: 'RATE_LIMITED', retryAfter: 60 });

    const alert = page.locator('#error-region');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('data-code', 'RATE_LIMITED');
    await expect(page.locator('#error-title')).toHaveText("MEGA's transfer quota is busy");
    await expect(page.locator('#error-text')).toContainText(
      'MEGA is temporarily limiting downloads'
    );
    await expect(page.locator('#error-text')).toContainText('Try again in about 1 minute.');
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('#status-region')).toBeHidden();
    await expect(page.locator('#watch-button')).toBeEnabled();
    await expect(page.locator('#watch-label')).toHaveText('Watch');

    const alertText = await alert.innerText();
    expect(alertText).not.toContain(harness.links.quota);
    expect(alertText).not.toContain('ERATELIMIT');
    expect(alertText).not.toMatch(/\bat\s+\S+\s*\(/);
    await expectHealthyPage(page, record, { allowNetworkConsole: true });
  });

  test('a failing new link keeps the current playback; legacy file and folder links work', async ({ page }) => {
    test.setTimeout(60_000);
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin, { player: 'native' });

    // Legacy file link: https://mega.nz/#!handle!key
    await submitLink(page, harness.links.legacyWebm);
    await waitForViewer(page, 'native');
    await expect(page.locator('#viewer-name')).toHaveText(CLIPS.webm.name);
    await expect(page.locator('#stage-note')).toBeHidden();
    const first = await exercisePlayback(page);
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });

    // A bad link while a video is loaded must not tear down playback.
    await submitLink(page, 'https://example.com/not-mega');
    await expect(page.locator('#error-region')).toBeVisible();
    await expect(page.locator('#error-region')).toHaveAttribute('data-code', 'INVALID_URL');
    await expect(page.locator('#error-title')).toHaveText("That link doesn't look right");
    await expect(page.locator('#error-text')).toContainText(
      'Only mega.nz and mega.co.nz links are supported.'
    );
    await expect(page.locator('#result')).toBeVisible();
    await expect(page.locator('#viewer-panel')).toBeVisible();
    await expect(page.locator('#viewer-name')).toHaveText(CLIPS.webm.name);
    await expect(page.locator('#stage')).toHaveAttribute('data-player', 'native');
    await expect(page.locator('#stage')).toHaveAttribute('data-ready', 'true');
    await expect(page.locator('#stage video')).toHaveCount(1);
    await expect(page.locator('#playback-error')).toBeHidden();

    const stillAdvances = await page.evaluate(async () => {
      const video = document.querySelector('#stage video');
      if (!video) return false;
      video.muted = true;
      if (video.ended || video.currentTime >= video.duration - 0.2) video.currentTime = 0;
      try {
        await video.play();
      } catch {
        return false;
      }
      const before = video.currentTime;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return video.currentTime > before || video.ended;
    });
    expect(stillAdvances).toBe(true);

    // Legacy folder link: https://mega.nz/#F!handle!key
    await submitLink(page, harness.links.legacyFolder);
    await expect(page.locator('#folder-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#error-region')).toBeHidden();
    await expect(page.locator('#folder-name')).toHaveText('Demo Folder');
    await expect(page.locator('#folder-meta')).toHaveText('4 videos · 3 playable');
    await expect(page.locator('#viewer-panel')).toBeHidden();
    await expect(page.locator('#stage video')).toHaveCount(0);
    await expect(page.locator('#stage')).not.toHaveAttribute('data-ready', 'true');
    await expectHealthyPage(page, record, { allowNetworkConsole: true });
  });

  test('network failure, non-JSON 502 and malformed JSON show friendly alerts, then recover', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);
    await openApp(page, harness.origin, { player: 'native' });

    let mode = 'abort';
    await page.route('**/api/open', async (route) => {
      if (mode === 'abort') return route.abort('failed');
      if (mode === 'html') {
        return route.fulfill({
          status: 502,
          contentType: 'text/html; charset=utf-8',
          body: '<html><body>Bad Gateway stack: at handler()</body></html>',
        });
      }
      if (mode === 'badjson') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: '{"kind":"file","item":',
        });
      }
      return route.continue();
    });

    const alert = page.locator('#error-region');

    // 1) Network failure.
    await submitLink(page, harness.links.webm);
    await expect(alert).toBeVisible();
    await expect(page.locator('#error-title')).toHaveText("Couldn't reach MegaVidPlayer");
    await expect(page.locator('#error-text')).toContainText('The local server did not answer.');
    await expect(alert).not.toHaveAttribute('data-code', /./);
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('#status-region')).toBeHidden();
    await expect(page.locator('#watch-button')).toBeEnabled();
    await expect(page.locator('#watch-label')).toHaveText('Watch');

    // 2) Non-OK response with an HTML body (no JSON).
    mode = 'html';
    await submitLink(page, harness.links.webm);
    // A non-JSON error body has no machine code to attach; only friendly copy is shown.
    await expect(alert).not.toHaveAttribute('data-code', /./);
    // status 502 without a JSON error body maps to a generic server explanation
    await expect(page.locator('#error-title')).toHaveText("That link couldn't be opened");
    await expect(page.locator('#error-text')).toContainText(
      'The local server hit an unexpected problem. Please try again.'
    );
    const htmlAlert = await alert.innerText();
    expect(htmlAlert).not.toContain('Bad Gateway');
    expect(htmlAlert).not.toContain('handler()');
    await expect(page.locator('#watch-button')).toBeEnabled();

    // 3) 200 response with malformed JSON.
    mode = 'badjson';
    await submitLink(page, harness.links.webm);
    await expect(alert).toHaveAttribute('data-code', 'UNEXPECTED_RESPONSE');
    await expect(page.locator('#error-title')).toHaveText('Unexpected response');
    await expect(page.locator('#error-text')).toContainText('could not read');
    const jsonAlert = await alert.innerText();
    expect(jsonAlert).not.toContain('"kind"');
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('#watch-button')).toBeEnabled();

    // 4) The server comes back: submitting again succeeds and clears the alert.
    mode = 'pass';
    await submitLink(page, harness.links.webm);
    await waitForViewer(page, 'native');
    await expect(alert).toBeHidden();
    await expect(page.locator('#viewer-name')).toHaveText(CLIPS.webm.name);
    const result = await exercisePlayback(page);
    expect(result, `recovery playback: ${JSON.stringify(result)}`).toMatchObject({ ok: true });
    await expectHealthyPage(page, record, { allowNetworkConsole: true });
  });

  test('loading state disables the button and a newer submission supersedes an in-flight one', async ({ page }) => {
    test.setTimeout(60_000);
    const record = await attachMonitor(page, harness.origin);

    let callCount = 0;
    await page.route('**/api/open', async (route) => {
      callCount += 1;
      if (callCount === 1) {
        // Hold the first request open so the loading state is observable.
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      try {
        await route.continue();
      } catch {
        // The page aborted the superseded request before it reached the server.
      }
    });

    await openApp(page, harness.origin, { player: 'native' });
    await page.locator('#mega-link').fill(harness.links.webm);
    await page.locator('#mega-link').press('Enter');

    // In-flight state: button disabled, label changes, live status announced.
    await expect(page.locator('#watch-button')).toBeDisabled();
    await expect(page.locator('#watch-label')).toHaveText('Reading…');
    await expect(page.locator('#status-region')).toBeVisible();
    await expect(page.locator('#status-text')).toHaveText('Reading MEGA link…');
    await expect(page.locator('#open-form')).toHaveAttribute('aria-busy', 'true');

    // A second submit (Enter) while loading replaces the pending request.
    await page.locator('#mega-link').fill(harness.links.second);
    await page.locator('#mega-link').press('Enter');

    await waitForViewer(page, 'native');
    await expect(page.locator('#viewer-name')).toHaveText(CLIPS.second.name);
    await expect(page.locator('#error-region')).toBeHidden();
    await expect(page.locator('#status-region')).toBeHidden();
    await expect(page.locator('#watch-button')).toBeEnabled();
    await expect(page.locator('#watch-label')).toHaveText('Watch');
    await expect(page.locator('#open-form')).not.toHaveAttribute('aria-busy', 'true');

    // Let the delayed first request finish; the stale response must be ignored.
    await page.waitForTimeout(1600);
    await expect(page.locator('#viewer-name')).toHaveText(CLIPS.second.name);
    await expect(page.locator('#stage')).toHaveAttribute('data-player', 'native');
    await expect(page.locator('#stage')).toHaveAttribute('data-ready', 'true');
    await expect(page.locator('#stage video')).toHaveCount(1);
    await expect(page.locator('#error-region')).toBeHidden();
    await expect(page.locator('#status-region')).toBeHidden();
    expect(originPaths(record).filter((p) => p === '/api/open')).toHaveLength(2);
    expect(callCount).toBe(2);

    const result = await exercisePlayback(page);
    expect(result, `superseded-request playback: ${JSON.stringify(result)}`).toMatchObject({ ok: true });
    await expectHealthyPage(page, record);
  });

  test('clearing the input during a pending open cancels it and keeps the paste prompt', async ({ page }) => {
    test.setTimeout(60_000);
    const record = await attachMonitor(page, harness.origin);

    await page.route('**/api/open', async (route) => {
      // Hold the request so the loading state is observable, then let the
      // continuation fail safely if the page already aborted the fetch.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      try {
        await route.continue();
      } catch {
        // The page aborted the pending request before it was continued.
      }
    });

    await openApp(page, harness.origin, { player: 'native' });
    const input = page.locator('#mega-link');
    const alert = page.locator('#error-region');

    await input.fill(harness.links.webm);
    await input.press('Enter');
    await expect(page.locator('#watch-button')).toBeDisabled();
    await expect(page.locator('#watch-label')).toHaveText('Reading…');
    await expect(page.locator('#status-region')).toBeVisible();
    await expect(page.locator('#status-text')).toHaveText('Reading MEGA link…');

    // Clearing the input and pressing Enter while the request is pending must
    // cancel it and immediately return to the paste prompt.
    await input.fill('');
    await input.press('Enter');

    await expect(alert).toBeVisible();
    await expect(page.locator('#error-title')).toHaveText('Paste a link first');
    await expect(page.locator('#error-text')).toContainText(
      'Copy a public MEGA file or folder link and paste it above.'
    );
    await expect(alert).not.toHaveAttribute('data-code', /./);
    await expect(page.locator('#watch-button')).toBeEnabled();
    await expect(page.locator('#watch-label')).toHaveText('Watch');
    await expect(page.locator('#status-region')).toBeHidden();
    await expect(page.locator('#open-form')).not.toHaveAttribute('aria-busy', 'true');
    await expect(input).toBeFocused();
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('#viewer-panel')).toBeHidden();
    await expect(page.locator('#folder-panel')).toBeHidden();

    // Wait past the delayed route handler; the stale request must change nothing.
    await page.waitForTimeout(1600);
    await expect(alert).toBeVisible();
    await expect(page.locator('#error-title')).toHaveText('Paste a link first');
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('#viewer-panel')).toBeHidden();
    await expect(page.locator('#folder-panel')).toBeHidden();
    await expect(page.locator('#stage video')).toHaveCount(0);
    await expect(page.locator('#watch-button')).toBeEnabled();
    await expect(page.locator('#watch-label')).toHaveText('Watch');
    await expect(page.locator('#status-region')).toBeHidden();
    await expectHealthyPage(page, record, { allowNetworkConsole: true });
  });

  test('item warnings (for example MOV files) are shown as a stage note', async ({ page }) => {
    const record = await attachMonitor(page, harness.origin);

    // Obtain a real media token from the backend, then return a synthetic item
    // with a warning that reuses that token for playback.
    const openResponse = await fetch(`${harness.origin}/api/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: harness.origin },
      body: JSON.stringify({ url: harness.links.webm }),
    });
    expect(openResponse.status).toBe(200);
    const opened = await openResponse.json();
    const token = opened.item.token;
    expect(typeof token).toBe('string');

    const warning = 'QuickTime playback varies by browser.';
    await page.route('**/api/open', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          kind: 'file',
          item: {
            token,
            name: 'short-clip.mov',
            path: 'short-clip.mov',
            size: CLIPS.webm.bytes,
            mime: 'video/quicktime',
            playable: true,
            warning,
          },
        }),
      })
    );

    await openApp(page, harness.origin, { player: 'native' });
    await submitLink(page, harness.links.webm);
    await waitForViewer(page, 'native');

    await expect(page.locator('#viewer-name')).toHaveText('short-clip.mov');
    await expect(page.locator('#viewer-format')).toHaveText('MOV');
    await expect(page.locator('#stage-note')).toBeVisible();
    await expect(page.locator('#stage-note')).toHaveText(warning);
    const result = await exercisePlayback(page);
    expect(result, `warning-item playback: ${JSON.stringify(result)}`).toMatchObject({ ok: true });
    await expectHealthyPage(page, record);
  });
}
