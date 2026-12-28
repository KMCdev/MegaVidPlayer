// MegaVidPlayer entrypoint. Loopback-only local server.

import { isSupportedNode } from './src/node-version.mjs';

const DEFAULT_PORT = 4173;
const PORT_ATTEMPTS = 20;

if (!isSupportedNode(process.versions.node)) {
  console.error(
    `MegaVidPlayer requires Node.js 22.18.0+ (22.x) or 24.11.0+ (found ${process.versions.node}).`
  );
  process.exit(1);
}

// Load the app only after the Node.js version gate passes. megajs 1.3.10 can
// leave rejected promises behind for malformed folder data, so install the
// containment handler before importing the app (and megajs). Never log URLs,
// keys, tokens or raw error text.
const { installUnhandledRejectionHandler } = await import('./src/unhandled-rejections.mjs');
installUnhandledRejectionHandler();
const { createApp } = await import('./src/app.mjs');
const { openBrowser } = await import('./src/open-browser.mjs');

function parsePort() {
  const raw = process.env.PORT;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  if (!/^\d+$/.test(raw)) {
    console.error('MegaVidPlayer: PORT must be an integer between 0 and 65535.');
    process.exit(1);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('MegaVidPlayer: PORT must be an integer between 0 and 65535.');
    process.exit(1);
  }
  return port;
}

function listenOnce(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function listenWithFallback(server, basePort) {
  if (basePort === 0) return listenOnce(server, 0);
  const lastPort = Math.min(65535, basePort + PORT_ATTEMPTS);
  let lastError;
  for (let port = basePort; port <= lastPort; port += 1) {
    try {
      return await listenOnce(server, port);
    } catch (error) {
      lastError = error;
      if (!error || error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw lastError;
}

const server = createApp();

let actualPort;
try {
  actualPort = await listenWithFallback(server, parsePort());
} catch (error) {
  const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN_ERROR';
  console.error(`MegaVidPlayer could not start on 127.0.0.1 (${code}).`);
  process.exit(1);
}

server.on('error', (error) => {
  const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN_ERROR';
  console.error(`MegaVidPlayer server error (${code}).`);
});

const url = `http://127.0.0.1:${actualPort}/`;
console.log(`MegaVidPlayer is running at ${url}`);

const noOpen = process.env.MEGVID_NO_OPEN === '1' || process.argv.includes('--no-open');
if (!noOpen) openBrowser(url);

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => {
    process.exit(0);
  });
  if (typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections();
  }
  const force = setTimeout(() => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    process.exit(0);
  }, 3000);
  force.unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
