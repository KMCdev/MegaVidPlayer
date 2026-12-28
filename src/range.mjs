// HTTP Range parsing for single byte ranges using exact integer math.
// Returns one of:
//   { kind: 'full' }                              no usable Range header
//   { kind: 'partial', start, end }               inclusive byte offsets
//   { kind: 'unsatisfiable' }                     syntactically valid, unsatisfiable
//   { kind: 'ignore' }                            malformed / unsupported / multi-range

const HUGE_DIGITS = 40;
const HUGE = 10n ** BigInt(HUGE_DIGITS);

/**
 * Parse a run of ASCII digits into a BigInt without unbounded work.
 * Returns null when the string is not a non-empty run of digits.
 * @param {string} s
 */
function parseDigits(s) {
  if (!/^[0-9]+$/.test(s)) return null;
  const stripped = s.replace(/^0+(?=\d)/, '');
  if (stripped.length > HUGE_DIGITS) return HUGE;
  return BigInt(stripped);
}

/**
 * @param {string | undefined | null} header
 * @param {number} size
 */
export function parseRange(header, size) {
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw new RangeError('size must be a non-negative safe integer');
  }
  if (header === undefined || header === null) return { kind: 'full' };
  if (typeof header !== 'string') return { kind: 'ignore' };
  const value = header.trim();
  if (value === '') return { kind: 'full' };

  const unit = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*=\s*(.*)$/.exec(value);
  if (!unit) return { kind: 'ignore' };
  if (unit[1].toLowerCase() !== 'bytes') return { kind: 'ignore' };
  const spec = unit[2].trim();
  if (spec === '') return { kind: 'ignore' };
  if (spec.includes(',')) return { kind: 'ignore' };

  const m = /^([0-9]*)-([0-9]*)$/.exec(spec);
  if (!m) return { kind: 'ignore' };
  const startStr = m[1];
  const endStr = m[2];
  if (startStr === '' && endStr === '') return { kind: 'ignore' };

  const total = BigInt(size);
  if (total === 0n) return { kind: 'unsatisfiable' };

  if (startStr === '') {
    // suffix-byte-range-spec: bytes=-suffix
    const suffix = parseDigits(endStr);
    if (suffix === null) return { kind: 'ignore' };
    if (suffix === 0n) return { kind: 'unsatisfiable' };
    const start = suffix >= total ? 0n : total - suffix;
    return toPartial(start, total - 1n);
  }

  const start = parseDigits(startStr);
  if (start === null) return { kind: 'ignore' };
  if (start >= total) return { kind: 'unsatisfiable' };

  if (endStr === '') {
    // open-ended: bytes=start-
    return toPartial(start, total - 1n);
  }

  const rawEnd = parseDigits(endStr);
  if (rawEnd === null) return { kind: 'ignore' };
  if (rawEnd < start) return { kind: 'unsatisfiable' };
  const end = rawEnd >= total ? total - 1n : rawEnd;
  return toPartial(start, end);
}

function toPartial(start, end) {
  return { kind: 'partial', start: Number(start), end: Number(end) };
}
