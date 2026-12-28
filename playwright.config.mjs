import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

// End-to-end tests drive the system Chrome (no Playwright browser download).
// `channel: 'chrome'` asks Playwright to find the installed Google Chrome; if a
// machine keeps Chrome somewhere non-standard, set MEGVID_CHROME_PATH or rely
// on the standard install locations probed below as an executable fallback.
function findChromeExecutable() {
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    process.env.MEGVID_CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Unreadable candidate: keep looking.
    }
  }
  return null;
}

const chromeExecutable = findChromeExecutable();

// A single worker runs the specs sequentially; the spec starts the fake MEGA
// gateway and the real app on ephemeral loopback ports in beforeAll.
export default defineConfig({
  testDir: './test/e2e',
  testMatch: /.*\.spec\.mjs/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    browserName: 'chromium',
    channel: 'chrome',
    headless: true,
    viewport: { width: 1280, height: 900 },
    launchOptions: {
      ...(chromeExecutable ? { executablePath: chromeExecutable } : {}),
      args: ['--autoplay-policy=no-user-gesture-required'],
    },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
