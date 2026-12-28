// Media type detection by filename extension, and header-safe
// Content-Disposition construction.

const PLAYABLE = new Map([
  ['mp4', { mime: 'video/mp4', warning: undefined }],
  ['m4v', { mime: 'video/mp4', warning: undefined }],
  ['webm', { mime: 'video/webm', warning: undefined }],
  ['ogv', { mime: 'video/ogg', warning: undefined }],
  ['mov', { mime: 'video/quicktime', warning: 'QuickTime playback varies by browser.' }],
  ['ogg', { mime: 'video/ogg', warning: 'Ogg files may be audio-only.' }],
]);

const UNPLAYABLE = new Map([
  ['mkv', { mime: 'video/x-matroska', reason: 'MKV is not playable in browsers.' }],
  ['avi', { mime: 'video/x-msvideo', reason: 'AVI is not playable in browsers.' }],
  ['wmv', { mime: 'video/x-ms-wmv', reason: 'WMV is not playable in browsers.' }],
  ['flv', { mime: 'video/x-flv', reason: 'FLV is not playable in browsers.' }],
  ['mpg', { mime: 'video/mpeg', reason: 'MPEG program-stream video is not playable in browsers.' }],
  ['mpeg', { mime: 'video/mpeg', reason: 'MPEG program-stream video is not playable in browsers.' }],
  ['ts', { mime: 'video/mp2t', reason: 'MPEG transport streams are not playable in browsers.' }],
  ['m2ts', { mime: 'video/mp2t', reason: 'MPEG transport streams are not playable in browsers.' }],
  ['3gp', { mime: 'video/3gpp', reason: '3GP is not playable in browsers.' }],
]);

function extensionOf(filename) {
  if (typeof filename !== 'string') return '';
  const base = filename.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Describe a file name's media type.
 * @param {string} filename
 * @returns {{ mime: string, playable: boolean, warning?: string, reason?: string } | null}
 */
export function describeMedia(filename) {
  const ext = extensionOf(filename);
  if (!ext) return null;

  const playable = PLAYABLE.get(ext);
  if (playable) {
    const info = { mime: playable.mime, playable: true };
    if (playable.warning) info.warning = playable.warning;
    return info;
  }

  const unplayable = UNPLAYABLE.get(ext);
  if (unplayable) {
    return { mime: unplayable.mime, playable: false, reason: unplayable.reason };
  }

  return null;
}

const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

function wellFormed(value) {
  const s = String(value ?? '');
  return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s.replace(/[\ud800-\udfff]/g, '\ufffd');
}

/**
 * Build a safe inline Content-Disposition header value.
 * @param {string} name
 */
export function contentDisposition(name) {
  const raw = wellFormed(name).replace(CONTROL_RE, '').slice(0, 1000);

  // ASCII fallback: strip quotes, backslashes, slashes, and non-ASCII.
  let fallback = raw
    .replace(/["\\/]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .trim()
    .slice(0, 120);
  if (!fallback) fallback = 'video';

  // Extended value: cap code points so encodeURIComponent cannot throw on a
  // sliced surrogate pair.
  const limited = Array.from(raw).slice(0, 200).join('');
  const encoded = encodeURIComponent(limited).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );

  return `inline; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
