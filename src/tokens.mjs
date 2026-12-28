// Memory-only token store for resolved media. No persistence, no logging.

import crypto from 'node:crypto';

export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function isValidToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

export class TokenStore {
  constructor(options = {}) {
    this.idleTtlMs = options.idleTtlMs ?? 30 * 60 * 1000;
    this.absoluteTtlMs = options.absoluteTtlMs ?? 12 * 60 * 60 * 1000;
    this.maxActivePerToken = options.maxActivePerToken ?? 6;
    this.maxActiveGlobal = options.maxActiveGlobal ?? 32;
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? 60 * 1000;
    this.now = options.now ?? (() => Date.now());

    this._entries = new Map();
    this._globalActive = 0;
    this._timer = null;

    if (this.cleanupIntervalMs > 0) {
      this._timer = setInterval(() => {
        this.sweep();
      }, this.cleanupIntervalMs);
      this._timer.unref?.();
    }
  }

  get size() {
    return this._entries.size;
  }

  get activeCount() {
    return this._globalActive;
  }

  create(entry) {
    let token;
    do {
      token = crypto.randomBytes(32).toString('base64url');
    } while (this._entries.has(token));
    const t = this.now();
    this._entries.set(token, {
      entry,
      createdAt: t,
      lastAccessAt: t,
      active: 0,
    });
    return token;
  }

  _isExpired(record, t) {
    if (t - record.createdAt >= this.absoluteTtlMs) return true;
    if (record.active === 0 && t - record.lastAccessAt >= this.idleTtlMs) return true;
    return false;
  }

  get(token) {
    if (!isValidToken(token)) return null;
    const record = this._entries.get(token);
    if (!record) return null;
    const t = this.now();
    if (this._isExpired(record, t)) {
      if (record.active === 0) this._entries.delete(token);
      return null;
    }
    record.lastAccessAt = t;
    return record.entry;
  }

  /**
   * Atomically validate the token and reserve a concurrency slot.
   * @param {string} token
   * @returns {{ ok: true, entry: unknown } | { ok: false, reason: 'not_found' | 'token_limit' | 'global_limit' }}
   */
  acquire(token) {
    if (!isValidToken(token)) return { ok: false, reason: 'not_found' };
    const record = this._entries.get(token);
    if (!record) return { ok: false, reason: 'not_found' };
    const t = this.now();

    const absoluteExpired = t - record.createdAt >= this.absoluteTtlMs;
    const idleExpired = record.active === 0 && t - record.lastAccessAt >= this.idleTtlMs;
    if (absoluteExpired || idleExpired) {
      if (record.active === 0) this._entries.delete(token);
      return { ok: false, reason: 'not_found' };
    }

    if (record.active >= this.maxActivePerToken) {
      return { ok: false, reason: 'token_limit' };
    }
    if (this._globalActive >= this.maxActiveGlobal) {
      return { ok: false, reason: 'global_limit' };
    }

    record.active += 1;
    this._globalActive += 1;
    record.lastAccessAt = t;
    return { ok: true, entry: record.entry };
  }

  release(token) {
    if (!isValidToken(token)) return false;
    const record = this._entries.get(token);
    if (!record || record.active <= 0) return false;
    record.active -= 1;
    this._globalActive -= 1;
    const t = this.now();
    record.lastAccessAt = t;
    if (record.active === 0 && this._isExpired(record, t)) {
      this._entries.delete(token);
    }
    return true;
  }

  sweep() {
    const t = this.now();
    let removed = 0;
    for (const [token, record] of this._entries) {
      if (record.active > 0) continue;
      if (this._isExpired(record, t)) {
        this._entries.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  close() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
