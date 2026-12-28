import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { browserOpenCommand, openBrowser } from '../src/open-browser.mjs';

test('browserOpenCommand: platform-specific command for the loopback URL', () => {
  const url = 'http://127.0.0.1:4173/';
  assert.deepEqual(browserOpenCommand(url, 'win32'), {
    command: 'cmd.exe',
    args: ['/c', 'start', '', url],
  });
  assert.deepEqual(browserOpenCommand(url, 'darwin'), { command: 'open', args: [url] });
  assert.deepEqual(browserOpenCommand(url, 'linux'), { command: 'xdg-open', args: [url] });
  assert.deepEqual(browserOpenCommand('http://127.0.0.1:50000', 'linux'), {
    command: 'xdg-open',
    args: ['http://127.0.0.1:50000/'],
  });
});

test('browserOpenCommand: rejects non-loopback, non-http and malformed URLs', () => {
  const bad = [
    '',
    'not a url',
    'javascript:alert(1)',
    'file:///C:/Windows/',
    'https://127.0.0.1:4173/',
    'http://127.0.0.1/',
    'http://127.0.0.1:0/',
    'http://127.0.0.1:99999/',
    'http://localhost:4173/',
    'http://example.com/',
    'http://127.0.0.1.evil.example:4173/',
    'http://user:pass@127.0.0.1:4173/',
    'http://127.0.0.1:4173/path',
    'http://127.0.0.1:4173/?a=1',
    'http://127.0.0.1:4173/#hash',
  ];
  for (const url of bad) {
    assert.equal(browserOpenCommand(url, 'linux'), null, url);
  }
});

test('openBrowser: spawns a detached ignored process and never throws', () => {
  const calls = [];
  const child = new EventEmitter();
  child.unref = () => {
    calls.push('unref');
  };
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    return child;
  };

  assert.equal(openBrowser('http://127.0.0.1:4173/', { platform: 'linux', spawnImpl }), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    command: 'xdg-open',
    args: ['http://127.0.0.1:4173/'],
    options: { detached: true, stdio: 'ignore', windowsHide: true },
  });
  assert.equal(calls[1], 'unref');
  // A late spawn error must be handled by the attached no-op listener.
  child.emit('error', new Error('spawn xdg-open ENOENT'));

  const macCalls = [];
  assert.equal(
    openBrowser('http://127.0.0.1:4173/', {
      platform: 'darwin',
      spawnImpl: (command, args, options) => {
        macCalls.push({ command, args, options });
        return new EventEmitter();
      },
    }),
    true
  );
  assert.equal(macCalls[0].command, 'open');
  assert.deepEqual(macCalls[0].args, ['http://127.0.0.1:4173/']);
});

test('openBrowser: invalid URLs are never spawned; spawn failures return false', () => {
  let spawned = 0;
  const countingSpawn = () => {
    spawned += 1;
    return new EventEmitter();
  };
  assert.equal(openBrowser('javascript:alert(1)', { platform: 'win32', spawnImpl: countingSpawn }), false);
  assert.equal(
    openBrowser('https://example.com/', { platform: 'win32', spawnImpl: countingSpawn }),
    false
  );
  assert.equal(spawned, 0);

  const throwingSpawn = () => {
    throw new Error('spawn failed');
  };
  assert.equal(
    openBrowser('http://127.0.0.1:4173/', { platform: 'linux', spawnImpl: throwingSpawn }),
    false
  );
});
