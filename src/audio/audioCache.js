/**
 * Audio chapter caching.
 *
 * API.Bible's audio chapter response carries `data.resourceUrl`, a presigned link that expires
 * (`data.expiresAt`) and that API.Bible says not to stream from. So on the first request for a
 * chapter we download the file into our own store, then replace `resourceUrl` with a link to
 * this proxy (`/audio/<audioBibleId>/<chapterId>?exp=…&sig=…`), signed with an HMAC so audio
 * players can fetch it without a Firebase token (an <audio> element can't send one).
 *
 * Stored audio is subject to the same 29-day ceiling as all other content (Terms §11).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { LRUCache } from 'lru-cache';
import { findExpiresAt } from '../proxy.js';
import { SingleFlight } from '../singleflight.js';

/** When API.Bible gives no usable `expiresAt`, trust a fresh resourceUrl for this long. */
const DEFAULT_SOURCE_VALIDITY_MS = 5 * 60_000;
/** Don't start a download with a link this close to expiring. */
const SOURCE_EXPIRY_MARGIN_MS = 30_000;
/** Signed links are issued per window so responses (and ETags) are stable within it. */
const URL_WINDOW_MS = 3600_000;
const ALLOWED_TYPES = /^(audio\/[\w.+-]+|application\/octet-stream|binary\/octet-stream)$/i;

/** The chapter has no audio file (no resourceUrl). */
export class NoAudioError extends Error {}
/** Couldn't get a usable link from API.Bible; `result` is the proxy's error result, if any. */
export class AudioSourceError extends Error {
  constructor(message, result) {
    super(message);
    this.result = result;
  }
}

export function audioKey(audioBibleId, chapterId) {
  return `${encodeURIComponent(audioBibleId)}/${encodeURIComponent(chapterId)}`;
}

export class AudioCache {
  store;
  log;
  now;
  fetchImpl;
  flights = new SingleFlight();
  /**
   * Short-lived memo of lookups for stores where a lookup is a network call (GCS), so a player's
   * stream of range requests doesn't hit the store every time. Local stores skip it, so files
   * the sweeper deletes are noticed at once.
   */
  known;
  memoMs;
  secret;
  stats = { hits: 0, misses: 0, downloads: 0, downloadErrors: 0, bytesDownloaded: 0 };

  opts;

  /**
   * @param opts.store         FsAudioStore | GcsAudioStore
   * @param opts.ttlSeconds    max age of a stored file (≤ 29 days)
   * @param opts.urlTtlSeconds lifetime of a signed /audio link
   * @param opts.secret        HMAC key for signed links; random per process if omitted
   * @param opts.timeoutMs     download timeout
   * @param opts.maxBytes      largest accepted audio file
   */
  constructor(opts) {
    this.opts = opts;
    this.store = opts.store;
    this.log = opts.log;
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetch ?? fetch;
    this.secret = opts.secret ? Buffer.from(opts.secret) : randomBytes(32);
    this.known = new LRUCache({ max: 10_000 });
    this.memoMs = this.store.cheapStat ? 0 : 60_000;
  }

  get name() {
    return this.store.name;
  }

  /** Stored, complete and young enough to serve. */
  async lookup(key) {
    const memo = this.recall(key);
    if (memo) return memo;
    let meta;
    try {
      meta = await this.store.stat(key);
    } catch (err) {
      this.log.warn({ err, key, store: this.store.name }, 'audio store lookup failed');
      return undefined;
    }
    if (!meta || !this.isFresh(meta)) return undefined;
    this.remember(key, meta);
    return meta;
  }

  remember(key, meta) {
    if (this.memoMs > 0) this.known.set(key, { meta, until: this.now() + this.memoMs });
  }

  recall(key) {
    const m = this.known.get(key);
    return m && m.until > this.now() && this.isFresh(m.meta) ? m.meta : undefined;
  }

  isFresh(meta) {
    return Number.isFinite(meta.fetchedAt) && this.now() - meta.fetchedAt < this.opts.ttlSeconds * 1000;
  }

  /**
   * Make sure the chapter's audio is in the store, downloading it if needed.
   * @param opts.entry   cached chapter response to take the presigned link from, if still valid
   * @param opts.refetch () => proxy result with a freshly fetched chapter (costs an API.Bible call)
   * @returns {{ meta, cache: 'HIT' | 'MISS' }}
   */
  async ensure(audioBibleId, chapterId, { entry, refetch }) {
    const key = audioKey(audioBibleId, chapterId);
    const meta = await this.lookup(key);
    if (meta) {
      this.stats.hits++;
      return { meta, cache: 'HIT' };
    }
    return this.flights.do(key, async () => {
      // A download for this key may have finished between our lookup and this flight.
      const done = await this.lookup(key);
      if (done) return { meta: done, cache: 'HIT' };
      let source = entry && this.sourceOf(entry);
      if (!source) {
        const result = await refetch();
        if (result.kind !== 'entry' || result.entry.status !== 200) {
          throw new AudioSourceError('could not fetch the audio chapter from API.Bible', result.kind === 'entry' ? toError(result.entry) : result);
        }
        source = this.sourceOf(result.entry);
        if (source === undefined) throw new AudioSourceError('API.Bible returned an expired audio link');
      }
      const stored = await this.download(key, source.url);
      this.stats.misses++;
      return { meta: stored, cache: 'MISS' };
    });
  }

  /**
   * The presigned link in a chapter response, if it can still be used.
   * Throws NoAudioError when the chapter has no audio at all.
   */
  sourceOf(entry) {
    const json = parse(entry.body);
    const url = json?.data?.resourceUrl;
    if (typeof url !== 'string' || !url) throw new NoAudioError('this chapter has no audio');
    const validUntil = findExpiresAt(json) || entry.fetchedAt + DEFAULT_SOURCE_VALIDITY_MS;
    return validUntil - SOURCE_EXPIRY_MARGIN_MS > this.now() ? { url, validUntil } : undefined;
  }

  /** Stream the file from API.Bible's link straight into the store. */
  async download(key, url) {
    const { maxBytes, timeoutMs } = this.opts;
    const started = this.now();
    this.stats.downloads++;
    try {
      if (!/^https?:\/\//i.test(url)) throw new Error('resourceUrl is not an http(s) URL');
      // The presigned link carries its own credentials; never send the API key there.
      const res = await this.fetchImpl(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`audio download returned HTTP ${res.status}`);
      }
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim() || 'audio/mpeg';
      if (!ALLOWED_TYPES.test(contentType)) {
        await res.body.cancel().catch(() => {});
        throw new Error(`audio download returned unexpected content-type "${contentType}"`);
      }
      const declared = Number(res.headers.get('content-length'));
      if (declared > maxBytes) {
        await res.body.cancel().catch(() => {});
        throw new Error(`audio file too large (${declared} bytes)`);
      }

      let bytes = 0;
      async function* limited(body) {
        for await (const chunk of body) {
          bytes += chunk.length;
          if (bytes > maxBytes) throw new Error(`audio file too large (> ${maxBytes} bytes)`);
          yield chunk;
        }
        if (bytes === 0) throw new Error('audio download was empty');
      }
      const fetchedAt = this.now();
      // Every download gets a new fetchedAt, so it identifies this copy of the file.
      const etag = `"a${fetchedAt.toString(36)}"`;
      const { size } = await this.store.write(key, limited(res.body), { contentType, fetchedAt, etag });
      const stored = { size, contentType, fetchedAt, etag };
      this.remember(key, stored);
      this.stats.bytesDownloaded += size;
      this.log.info({ key, bytes: size, ms: this.now() - started, store: this.store.name }, 'audio chapter cached');
      return stored;
    } catch (err) {
      this.stats.downloadErrors++;
      this.log.warn({ err: err instanceof Error ? err.message : String(err), key }, 'audio download failed');
      throw err;
    }
  }

  createReadStream(key, range) {
    return this.store.createReadStream(key, range);
  }

  // --- Signed links ------------------------------------------------------------

  /** Expiry (epoch ms) of links issued now: stable within a window, valid for ≥ urlTtlSeconds. */
  linkExpiry() {
    return (Math.floor(this.now() / URL_WINDOW_MS) + 1) * URL_WINDOW_MS + this.opts.urlTtlSeconds * 1000;
  }

  signature(audioBibleId, chapterId, expSec) {
    return createHmac('sha256', this.secret).update(`${audioBibleId}\n${chapterId}\n${expSec}`).digest('base64url').slice(0, 32);
  }

  /** Path + query of a signed link, e.g. `/audio/<id>/GEN.1?exp=…&sig=…`. */
  signedPath(audioBibleId, chapterId, expMs) {
    const exp = Math.floor(expMs / 1000);
    return `/audio/${audioKey(audioBibleId, chapterId)}?exp=${exp}&sig=${this.signature(audioBibleId, chapterId, exp)}`;
  }

  /** @returns 'ok' | 'expired' | 'invalid' */
  verify(audioBibleId, chapterId, exp, sig) {
    if (typeof exp !== 'string' || typeof sig !== 'string' || !/^\d{1,12}$/.test(exp)) return 'invalid';
    const expected = Buffer.from(this.signature(audioBibleId, chapterId, exp));
    const given = Buffer.from(sig);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'invalid';
    return Number(exp) * 1000 > this.now() ? 'ok' : 'expired';
  }

  /**
   * The chapter response body with `resourceUrl` pointing at our signed link and `expiresAt`
   * set to the link's expiry, in the same format API.Bible used.
   */
  rewriteChapter(body, absoluteUrl, expMs) {
    const json = parse(body);
    const original = json.data.expiresAt;
    json.data.resourceUrl = absoluteUrl;
    json.data.expiresAt =
      typeof original === 'string' && Number.isNaN(Number(original))
        ? new Date(expMs).toISOString()
        : typeof original === 'number' && original >= 1e12
          ? expMs
          : Math.floor(expMs / 1000);
    return JSON.stringify(json);
  }

  // --- Purge -------------------------------------------------------------------

  async purge(audioBibleId) {
    this.known.clear();
    const n = audioBibleId ? await this.store.deleteByPrefix(`${encodeURIComponent(audioBibleId)}/`) : await this.store.clear();
    this.known.clear();
    return n;
  }

  async close() {
    await this.store.close?.();
  }
}

function parse(body) {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** A non-200 chapter entry from the proxy (400/403/404) as an error result. */
function toError(entry) {
  const body = parse(entry.body);
  return {
    kind: 'error',
    status: entry.status,
    code: body?.error ?? 'Error',
    message: body?.message ?? 'API.Bible rejected the audio chapter request.',
  };
}
