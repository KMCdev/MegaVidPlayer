// Cross-platform browser launch for the loopback URL printed at startup.
// The command is only ever built from a validated loopback root URL, and the
// launch is best-effort: failures never affect the server.

import { spawn } from 'node:child_process';

/**
 * Build the platform command that opens the local player URL in a browser.
 * Returns null when the URL is not a plain loopback root URL.
 * @param {string} url
 * @param {NodeJS.Platform} [platform]
 * @returns {{ command: string, args: string[] } | null}
 */
export function browserOpenCommand(url, platform = process.platform) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (parsed.hostname !== '127.0.0.1') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.port || !/^\d+$/.test(parsed.port)) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null;

  const safeUrl = parsed.href;
  if (platform === 'win32') {
    return { command: 'cmd.exe', args: ['/c', 'start', '', safeUrl] };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: [safeUrl] };
  }
  return { command: 'xdg-open', args: [safeUrl] };
}

/**
 * Best-effort launch of the system browser. Never throws and never waits for
 * the spawned process.
 * @param {string} url
 * @param {{ platform?: NodeJS.Platform, spawnImpl?: typeof spawn }} [options]
 * @returns {boolean} true when a launch was attempted
 */
export function openBrowser(url, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnImpl = options.spawnImpl ?? spawn;
  const spec = browserOpenCommand(url, platform);
  if (!spec) return false;
  try {
    const child = spawnImpl(spec.command, spec.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}
