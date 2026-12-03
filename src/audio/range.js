/**
 * Parse a single-range `Range: bytes=…` header (RFC 9110 §14) against a file of `size` bytes.
 * Audio players (Safari/AVPlayer, ExoPlayer, <audio>) rely on ranges to seek, and Safari
 * refuses to play media from servers without them.
 *
 * @returns {{ start: number, end: number } | 'unsatisfiable' | undefined}
 *   undefined = no usable Range header: serve the whole file (also for multi-range requests,
 *   which RFC 9110 lets a server ignore).
 */
export function parseRange(header, size) {
  if (typeof header !== 'string') return undefined;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return undefined;
  const [first, last] = [m[1], m[2]];

  if (first === '') {
    // Suffix range: the last N bytes.
    const n = Number(last);
    if (n === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(first);
  if (last !== '' && Number(last) < start) return undefined; // invalid range-spec: ignore the header
  if (start >= size) return 'unsatisfiable';
  return { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}
