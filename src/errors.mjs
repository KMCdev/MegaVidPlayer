// Safe application error type. Messages are user-facing and must never contain
// upstream error text, URLs, keys, or tokens.

export class AppError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} code stable machine-readable error code
   * @param {string} message safe user-facing message
   * @param {{ retryAfter?: number, cause?: unknown }} [options]
   */
  constructor(status, code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    if (options.retryAfter !== undefined) {
      this.retryAfter = options.retryAfter;
    }
  }

  toBody() {
    const error = { code: this.code, message: this.message };
    if (this.retryAfter !== undefined) {
      error.retryAfter = this.retryAfter;
    }
    return { error };
  }
}

/**
 * Clamp a Retry-After hint into a sane integer range.
 * @param {unknown} value
 * @param {number} [fallback]
 * @param {number} [max]
 */
export function clampRetryAfter(value, fallback = 60, max = 3600) {
  const n = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.round(n)));
}
