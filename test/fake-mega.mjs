// Local fake MEGA API + download server using real megajs encryption so tests
// exercise File.fromURL / loadAttributes / download end-to-end over HTTP.

import http from 'node:http';
import crypto from 'node:crypto';
import { encrypt as megaEncrypt } from 'megajs';
import { API } from 'megajs';

const ZERO_IV = Buffer.alloc(16);

function aesEncryptCBC(key16, data) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key16, ZERO_IV);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function aesEncryptECB(key16, data) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key16, Buffer.alloc(0));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

// megajs key format for files: 32 bytes where the first 16 bytes are the AES
// key XORed with (nonce || mac). Recover the raw AES-128 key.
function aesKeyFromFileKey(fileKey32) {
  const out = Buffer.from(fileKey32.subarray(0, 16));
  for (let i = 0; i < 16; i++) out[i] ^= fileKey32[16 + i];
  return out;
}

function packAttributes(obj) {
  const json = Buffer.from('MEGA' + JSON.stringify(obj), 'utf8');
  const pad = (16 - (json.length % 16)) % 16;
  return Buffer.concat([json, Buffer.alloc(pad)]);
}

function encryptAttributes(obj, aesKey16) {
  return aesEncryptCBC(aesKey16, packAttributes(obj)).toString('base64');
}

function encryptFileData(plain) {
  // megaEncrypt mutates the input buffer in place, so always hand it a copy.
  const input = Buffer.from(plain);
  return new Promise((resolve, reject) => {
    const enc = megaEncrypt(crypto.randomBytes(24));
    const chunks = [];
    enc.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    enc.on('error', reject);
    enc.on('end', () => {
      resolve({
        ciphertext: Buffer.concat(chunks),
        fileKey: Buffer.from(enc.key),
      });
    });
    enc.end(input);
  });
}

function toBuffer(data) {
  if (data === undefined || data === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  return Buffer.from(String(data));
}

function base64url(buf) {
  return buf.toString('base64url');
}

// Node key blobs in the folder listing use base64url (MEGA's e64). Standard
// base64 can contain "/" which megajs splits on as a multi-key separator.
function encryptNodeKey(key16, nodeKey) {
  return aesEncryptECB(key16, nodeKey).toString('base64url');
}

export async function createFakeMega() {
  const usedHandles = new Set();
  const directFiles = new Map(); // handle -> record (direct /file/ links)
  const downloadFiles = new Map(); // handle -> record (all downloadable ciphertexts)
  const folderShares = new Map(); // root folder handle -> share
  const apiErrors = new Map(); // handle -> negative MEGA code
  const apiHttpErrors = new Map(); // handle -> { status, statusText, times }
  const apiHolds = new Map(); // handle -> { markStarted, released }
  const folderRootless = new Set(); // folder handles whose listing lacks the root node
  const downloadBehaviors = new Map(); // file handle -> behavior object
  const downloadRequestCounts = new Map(); // file handle -> number of /dl/ requests
  const downloadSawStartZero = new Set(); // handles that requested slice offset 0
  const downloadUrlOverrides = new Map(); // file handle -> alternate download URL
  const requestLog = [];
  const links = [];
  const sockets = new Set();
  const activeResponses = new Set();
  const activeRequestResponses = new Set();
  const stats = { activeDownloads: 0, activeRequests: 0, downloadBytesSent: 0 };

  let throttle = null; // { chunkSize, delayMs }

  function behaviorApplies(behavior, requestNumber) {
    if (!behavior) return false;
    if (behavior.fromRequest !== undefined && requestNumber < behavior.fromRequest) return false;
    if (behavior.toRequest !== undefined && requestNumber > behavior.toRequest) return false;
    return true;
  }

  function newHandle(prefix = '') {
    for (;;) {
      const h = prefix + crypto.randomBytes(6).toString('base64url');
      if (!usedHandles.has(h)) {
        usedHandles.add(h);
        return h;
      }
    }
  }

  function recordDownloadLog(entry) {
    entry.at = Date.now();
    requestLog.push(entry);
    return entry;
  }

  function delayOrClose(ms, res) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.off('close', onClose);
        resolve();
      };
      const onClose = () => finish();
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      res.once('close', onClose);
    });
  }

  async function handleDownload(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean);
    // /dl/<handle>/<start>-<end>
    if (parts.length < 3 || parts[0] !== 'dl') {
      res.writeHead(404);
      res.end();
      return;
    }
    const handle = decodeURIComponent(parts[1]);
    const range = /^(\d+)-(\d+)$/.exec(parts[2]);
    if (!range) {
      res.writeHead(400);
      res.end();
      return;
    }
    const start = Number(range[1]);
    const end = Number(range[2]);
    const record = downloadFiles.get(handle);
    const requestNumber = (downloadRequestCounts.get(handle) || 0) + 1;
    downloadRequestCounts.set(handle, requestNumber);
    if (start === 0) downloadSawStartZero.add(handle);
    const logEntry = recordDownloadLog({
      kind: 'download',
      request: requestNumber,
      handle,
      start,
      end,
      path: url.pathname,
      status: null,
    });

    if (!record) {
      logEntry.status = 404;
      res.writeHead(404);
      res.end();
      return;
    }

    const requestDone = () => {
      if (activeRequestResponses.delete(res)) stats.activeRequests -= 1;
    };
    stats.activeRequests += 1;
    activeRequestResponses.add(res);
    res.on('close', requestDone);
    res.on('finish', requestDone);

    const behavior = downloadBehaviors.get(handle);
    const active = behaviorApplies(behavior, requestNumber);
    if (active) {
      if (behavior.hang) {
        // Hold the connection open without responding until the client goes away.
        logEntry.status = 'hang';
        res.on('close', () => {});
        return;
      }
      if (behavior.delayMs) {
        await delayOrClose(behavior.delayMs, res);
        if (res.destroyed || req.destroyed || res.writableEnded) return;
      }
      if (behavior.destroy) {
        logEntry.status = 'destroy';
        req.socket.destroy();
        return;
      }
      if (behavior.status) {
        logEntry.status = behavior.status;
        const headers = { ...(behavior.headers || {}) };
        const body = behavior.body ?? '';
        if (body) headers['content-length'] = Buffer.byteLength(body);
        res.writeHead(behavior.status, headers);
        res.end(body);
        return;
      }
    }

    const ciphertext = record.ciphertext;
    if (start > end || start >= ciphertext.length) {
      logEntry.status = 416;
      res.writeHead(416);
      res.end();
      return;
    }
    let sliceEnd = Math.min(end, ciphertext.length - 1);
    if (active && behavior.truncateTo !== undefined) {
      sliceEnd = Math.min(sliceEnd, start + behavior.truncateTo - 1);
    }
    let slice = ciphertext.subarray(start, sliceEnd + 1);
    if (
      active &&
      behavior.tamperFull &&
      downloadSawStartZero.has(handle) &&
      sliceEnd >= record.size - 1
    ) {
      // Corrupt the final served ciphertext byte of a whole-file download so
      // megajs's end-of-stream MAC check fails; partial ranges stay intact.
      slice = Buffer.from(slice);
      slice[slice.length - 1] ^= 0xff;
      logEntry.tampered = true;
    }

    if (active && behavior.truncateBody !== undefined) {
      // Announce the full length but drop the connection after a short body so
      // clients see a truncated transfer instead of a clean end.
      logEntry.status = 'truncated';
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(slice.length),
      });
      const body = slice.subarray(0, Math.min(slice.length, behavior.truncateBody));
      res.write(body, () => {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      });
      return;
    }

    logEntry.status = 200;
    activeResponses.add(res);
    stats.activeDownloads += 1;
    const finish = () => {
      if (activeResponses.delete(res)) {
        stats.activeDownloads -= 1;
      }
    };
    res.on('close', finish);
    res.on('finish', finish);

    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(slice.length),
    });

    if (!throttle) {
      stats.downloadBytesSent += slice.length;
      res.end(slice);
      return;
    }

    const chunkSize = throttle.chunkSize > 0 ? throttle.chunkSize : 64 * 1024;
    const delayMs = throttle.delayMs ?? 0;
    try {
      for (let offset = 0; offset < slice.length; offset += chunkSize) {
        if (res.destroyed || res.writableEnded) break;
        const chunk = slice.subarray(offset, Math.min(slice.length, offset + chunkSize));
        stats.downloadBytesSent += chunk.length;
        const ok = res.write(chunk);
        if (!ok) {
          await new Promise((resolve) => {
            const done = () => {
              res.off('drain', done);
              res.off('close', done);
              resolve();
            };
            res.once('drain', done);
            res.once('close', done);
          });
        }
        if (delayMs > 0 && offset + chunkSize < slice.length) {
          await delayOrClose(delayMs, res);
        }
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } catch {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
  }

  function folderListing(share) {
    const rootHandle = share.handle;
    if (folderRootless.has(rootHandle)) {
      return { f: [] };
    }
    return { f: share.nodes.map((node) => ({ ...node })) };
  }

  function handleCommand(cmd, url, logEntry) {
    if (!cmd || typeof cmd !== 'object') return -2;
    const action = cmd.a;
    logEntry.action = action;

    if (action === 'g') {
      const isDownload = !!cmd.g;
      logEntry.download = isDownload;
      logEntry.ssl = typeof cmd.ssl === 'number' ? cmd.ssl : null;
      let handle;
      if (typeof cmd.p === 'string') {
        handle = cmd.p;
        logEntry.handle = handle;
        logEntry.source = 'direct';
      } else if (typeof cmd.n === 'string') {
        handle = cmd.n;
        logEntry.handle = handle;
        logEntry.source = 'folder';
        logEntry.folderQuery = url.searchParams.get('n') || null;
      } else {
        return -2;
      }

      if (apiErrors.has(handle)) {
        const code = apiErrors.get(handle);
        logEntry.status = code;
        return code;
      }

      const record = isDownload ? downloadFiles.get(handle) : directFiles.get(handle);
      if (!record) {
        logEntry.status = -9;
        return -9;
      }
      logEntry.status = 'ok';
      if (isDownload) {
        return {
          g:
            downloadUrlOverrides.get(handle) ??
            `${gatewayUrl}dl/${encodeURIComponent(handle)}`,
          s: record.size,
        };
      }
      return { s: record.size, at: record.attrsB64 };
    }

    if (action === 'f') {
      const handle = url.searchParams.get('n') || cmd.n || '';
      logEntry.handle = handle;
      if (apiErrors.has(handle)) {
        const code = apiErrors.get(handle);
        logEntry.status = code;
        return code;
      }
      const share = folderShares.get(handle);
      if (!share) {
        logEntry.status = -9;
        return -9;
      }
      logEntry.status = 'ok';
      return folderListing(share);
    }

    logEntry.status = -2;
    return -2;
  }

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }

    if (url.pathname === '/cs') {
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 256 * 1024) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        let commands;
        try {
          commands = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify(-2));
          return;
        }
        if (!Array.isArray(commands)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify(-2));
          return;
        }
        const firstCommand =
          commands.length > 0 && commands[0] && typeof commands[0] === 'object' ? commands[0] : null;
        let apiHandle = null;
        if (firstCommand) {
          if (firstCommand.a === 'f') {
            apiHandle =
              url.searchParams.get('n') ||
              (typeof firstCommand.n === 'string' ? firstCommand.n : null);
          } else if (typeof firstCommand.p === 'string') {
            apiHandle = firstCommand.p;
          } else if (typeof firstCommand.n === 'string') {
            apiHandle = firstCommand.n;
          }
        }
        const respond = () => {
          const httpError = apiHandle === null ? undefined : apiHttpErrors.get(apiHandle);
          if (httpError) {
            recordDownloadLog({
              kind: 'api',
              action: firstCommand.a ?? null,
              handle: apiHandle,
              query: url.search || '',
              status: httpError.status,
              httpError: true,
            });
            if (httpError.times !== Infinity) {
              httpError.times -= 1;
              if (httpError.times <= 0) apiHttpErrors.delete(apiHandle);
            }
            if (httpError.statusText) {
              res.writeHead(httpError.status, httpError.statusText, {
                'content-type': 'application/json',
              });
            } else {
              res.writeHead(httpError.status, { 'content-type': 'application/json' });
            }
            res.end('[]');
            return;
          }
          const results = [];
          for (const cmd of commands) {
            const logEntry = recordDownloadLog({
              kind: 'api',
              action: null,
              handle: null,
              query: url.search || '',
              status: null,
            });
            try {
              results.push(handleCommand(cmd, url, logEntry));
            } catch {
              logEntry.status = -1;
              results.push(-1);
            }
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(results));
        };
        const hold = apiHandle === null ? null : apiHolds.get(apiHandle);
        if (hold) {
          hold.markStarted();
          hold.released.then(() => {
            if (res.destroyed || res.writableEnded) return;
            respond();
          });
          return;
        }
        respond();
      });
      return;
    }

    if (url.pathname.startsWith('/dl/')) {
      if (req.method !== 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      handleDownload(req, res, url).catch(() => {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      });
      return;
    }

    recordDownloadLog({ kind: 'other', method: req.method, path: url.pathname, status: 404 });
    res.writeHead(404);
    res.end();
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const port = server.address().port;
  const gatewayUrl = `http://127.0.0.1:${port}/`;

  function createDirectFile({ name, data, handle }) {
    const fileHandle = handle || newHandle('d');
    const plain = toBuffer(data);
    return encryptFileData(plain).then(({ ciphertext, fileKey }) => {
      const aesKey16 = aesKeyFromFileKey(fileKey);
      const attrsB64 = encryptAttributes({ n: name }, aesKey16);
      const record = {
        kind: 'direct',
        handle: fileHandle,
        name,
        size: plain.length,
        ciphertext,
        fileKey,
        aesKey16,
        attrsB64,
      };
      directFiles.set(fileHandle, record);
      downloadFiles.set(fileHandle, record);
      const keyStr = base64url(fileKey);
      const link = `https://mega.nz/file/${fileHandle}#${keyStr}`;
      const legacyLink = `https://mega.nz/#!${fileHandle}!${keyStr}`;
      links.push({ kind: 'file', name, handle: fileHandle, url: link, legacyUrl: legacyLink });
      return { handle: fileHandle, name, size: plain.length, key: keyStr, link, legacyLink, record };
    });
  }

  async function addFile({ name, data, handle } = {}) {
    return createDirectFile({ name, data, handle });
  }

  async function addFolder({ name = 'Folder', children = [] } = {}) {
    const rootHandle = newHandle('F');
    const rootKey = crypto.randomBytes(16);
    const ts = Math.floor(Date.now() / 1000);
    const nodes = [];
    const fileEntries = [];

    const rootNode = {
      h: rootHandle,
      p: '',
      t: 1,
      a: encryptAttributes({ n: name }, rootKey),
      k: `${rootHandle}:${encryptNodeKey(rootKey, rootKey)}`,
      ts,
    };
    nodes.push(rootNode);

    // megajs decrypts every node key in a shared folder with the share's root
    // key (not the immediate parent folder key), so encrypt all node keys with
    // rootKey here.
    const addChildren = async (parentHandle, list, pathPrefix) => {
      for (const child of list) {
        if (!child || typeof child !== 'object') continue;
        const childName = typeof child.name === 'string' ? child.name : 'unnamed';
        if (Array.isArray(child.children)) {
          const subHandle = newHandle('F');
          const subKey = crypto.randomBytes(16);
          nodes.push({
            h: subHandle,
            p: parentHandle,
            t: 1,
            a: encryptAttributes({ n: childName }, subKey),
            k: `${subHandle}:${encryptNodeKey(rootKey, subKey)}`,
            ts,
          });
          await addChildren(
            subHandle,
            child.children,
            pathPrefix ? `${pathPrefix}/${childName}` : childName
          );
          continue;
        }

        const fileHandle = newHandle('f');
        const plain = toBuffer(child.data);
        const { ciphertext, fileKey } = await encryptFileData(plain);
        const aesKey16 = aesKeyFromFileKey(fileKey);
        const attrsB64 = encryptAttributes({ n: childName }, aesKey16);
        const record = {
          kind: 'folder-file',
          handle: fileHandle,
          parentFolder: rootHandle,
          name: childName,
          size: plain.length,
          ciphertext,
          fileKey,
          aesKey16,
          attrsB64,
        };
        downloadFiles.set(fileHandle, record);
        const node = {
          h: fileHandle,
          p: parentHandle,
          t: 0,
          a: attrsB64,
          k: `${fileHandle}:${encryptNodeKey(rootKey, fileKey)}`,
          ts,
        };
        if (child.omitSize !== true) {
          node.s = child.rawSize !== undefined ? child.rawSize : plain.length;
        }
        nodes.push(node);
        fileEntries.push({
          path: pathPrefix ? `${pathPrefix}/${childName}` : childName,
          name: childName,
          handle: fileHandle,
          size: plain.length,
          parentFolder: rootHandle,
        });
      }
    };

    await addChildren(rootHandle, children, '');

    const keyStr = base64url(rootKey);
    const link = `https://mega.nz/folder/${rootHandle}#${keyStr}`;
    const legacyLink = `https://mega.nz/#F!${rootHandle}!${keyStr}`;
    const files = fileEntries.map((entry) => ({
      ...entry,
      selectedLink: `${link}/file/${entry.handle}`,
      legacySelectedLink: `${legacyLink}!${entry.handle}`,
    }));
    const share = { handle: rootHandle, keyStr, name, nodes };
    folderShares.set(rootHandle, share);
    links.push({ kind: 'folder', name, handle: rootHandle, url: link, legacyUrl: legacyLink });

    return {
      name,
      handle: rootHandle,
      key: keyStr,
      link,
      legacyLink,
      files,
      nodes,
      selectedLink: (fileNameOrHandle) => {
        const entry = files.find(
          (f) => f.name === fileNameOrHandle || f.path === fileNameOrHandle || f.handle === fileNameOrHandle
        );
        if (!entry) throw new Error(`No file ${fileNameOrHandle} in folder`);
        return { link: entry.selectedLink, legacyLink: entry.legacySelectedLink, handle: entry.handle };
      },
    };
  }

  function createApi() {
    return new API(false, {
      fetch: (url, init) => fetch(url, init),
      gateway: gatewayUrl,
    });
  }

  function setApiError(handle, code) {
    if (code === null || code === undefined) apiErrors.delete(handle);
    else apiErrors.set(handle, code);
  }

  function setApiHttpError(handle, error) {
    if (error === null || error === undefined) {
      apiHttpErrors.delete(handle);
      return;
    }
    apiHttpErrors.set(handle, {
      status: error.status,
      statusText: error.statusText,
      times: error.times === undefined ? Infinity : error.times,
    });
  }

  function holdApi(handle) {
    let markStarted;
    let release;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const released = new Promise((resolve) => {
      release = resolve;
    });
    apiHolds.set(handle, { markStarted, released });
    return {
      started,
      release() {
        apiHolds.delete(handle);
        release();
      },
    };
  }

  function setDownloadUrlOverride(handle, url) {
    if (url === null || url === undefined) downloadUrlOverrides.delete(handle);
    else downloadUrlOverrides.set(handle, url);
  }

  function setFolderRootless(handle, value = true) {
    if (value) folderRootless.add(handle);
    else folderRootless.delete(handle);
  }

  function setDownloadBehavior(handle, behavior) {
    if (behavior === null || behavior === undefined) downloadBehaviors.delete(handle);
    else downloadBehaviors.set(handle, behavior);
  }

  function setThrottle(value) {
    throttle = value || null;
  }

  function removeFile(handle) {
    directFiles.delete(handle);
    downloadFiles.delete(handle);
  }

  async function close() {
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    sockets.clear();
    for (const res of activeResponses) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
    activeResponses.clear();
    activeRequestResponses.clear();
    stats.activeDownloads = 0;
    stats.activeRequests = 0;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return {
    gatewayUrl,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    createApi,
    addFile,
    addFolder,
    links,
    requestLog,
    stats,
    setApiError,
    setApiHttpError,
    holdApi,
    setFolderRootless,
    setDownloadBehavior,
    setDownloadUrlOverride,
    setThrottle,
    removeFile,
    close,
  };
}
