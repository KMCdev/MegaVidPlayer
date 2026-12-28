// Node.js runtime range required by MegaVidPlayer. Matches the range the
// vendored Plyr engine declares: 22.18+ on the 22.x line, 24.11+ and newer.
// Odd 23.x is excluded because it is end-of-life and untested.

/**
 * Decide whether a Node.js version string is supported.
 * Supported: 22.18.0+ on 22.x, 24.11.0+ on 24.x, and any 25.x or newer.
 * @param {unknown} version e.g. process.versions.node ("24.15.0")
 * @returns {boolean}
 */
export function isSupportedNode(version) {
  if (typeof version !== 'string') return false;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major === 22) return minor >= 18;
  if (major === 23) return false;
  if (major === 24) return minor >= 11;
  return major > 24;
}
