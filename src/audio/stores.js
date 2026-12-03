/**
 * Where downloaded audio chapters live. Both stores share one small interface:
 *
 *   stat(key)                       → { size, contentType, fetchedAt, etag } | undefined
 *   createReadStream(key, range?)   → Readable (range = { start, end }, end inclusive)
 *   write(key, source, meta)        → { size } once the object is complete and visible
 *   deleteByPrefix(prefix)          → number of audio objects deleted
 *   clear()                         → number of audio objects deleted
 *
 * Keys look like `<audioBibleId>/<chapterId>`, each part URI-encoded and already validated
 * against routes.ID_PATTERN (no "/", never starts with "."), so they're safe as paths.
 * Writes are atomic: a reader sees the old object or the complete new one, never a partial file.
 */
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const META_SUFFIX = '.meta.json';
const TMP_SUFFIX = '.tmp';

/**
 * Local directory. Good for development and for hosts with a persistent disk. On an ephemeral
 * disk (Render free/starter without a disk, Cloud Run) files are lost on restart and simply
 * downloaded again. Bounded by `maxBytes`: the oldest downloads are evicted first.
 */
export class FsAudioStore {
  name = 'fs';
  /** stat() is a local syscall: no need for AudioCache to memoize it. */
  cheapStat = true;
  dir;
  maxBytes;
  ttlMs;
  now;
  log;
  lastSweep = 0;
  sweeping;

  constructor(opts) {
    this.dir = opts.dir;
    this.maxBytes = opts.maxBytes ?? Number.POSITIVE_INFINITY;
    this.ttlMs = opts.ttlMs ?? Number.POSITIVE_INFINITY;
    this.now = opts.now ?? Date.now;
    this.log = opts.log;
  }

  path(key) {
    return join(this.dir, key);
  }

  async stat(key) {
    const file = this.path(key);
    try {
      const meta = JSON.parse(await readFile(file + META_SUFFIX, 'utf8'));
      const st = await stat(file);
      // Data and metadata are renamed into place one after the other; a size mismatch means
      // we caught a write in between (or a damaged file). Treat it as missing.
      if (st.size !== meta.size) return undefined;
      return meta;
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) return undefined;
      throw err;
    }
  }

  createReadStream(key, range) {
    return createReadStream(this.path(key), range ? { start: range.start, end: range.end } : undefined);
  }

  async write(key, source, meta) {
    const file = this.path(key);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}${TMP_SUFFIX}`;
    const out = createWriteStream(tmp);
    try {
      await pipeline(source, out);
      const { size } = await stat(tmp);
      await rename(tmp, file);
      const metaTmp = `${file}.${randomUUID()}${TMP_SUFFIX}`;
      await writeFile(metaTmp, JSON.stringify({ ...meta, size }));
      await rename(metaTmp, file + META_SUFFIX);
      this.scheduleSweep();
      return { size };
    } catch (err) {
      // pipeline() rejects before the destroyed stream has closed its file;
      // unlinking earlier would let the file reappear (or stay) as an orphan.
      if (!out.closed) await new Promise((resolve) => out.once('close', resolve));
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async deleteByPrefix(prefix) {
    // Prefixes are `<audioBibleId>/`: one directory per audio Bible.
    const target = this.path(prefix);
    const n = (await this.list(target)).length;
    await rm(target, { recursive: true, force: true });
    return n;
  }

  async clear() {
    // Only delete what we wrote, in case `dir` was pointed somewhere shared.
    const files = await this.list(this.dir);
    for (const f of files) await this.remove(f);
    return files.length;
  }

  remove(f) {
    return Promise.all([rm(f.file, { force: true }), rm(f.file + META_SUFFIX, { force: true })]);
  }

  /** Every complete audio object below `dir`: [{ file, size, fetchedAt }]. */
  async list(dir) {
    const out = [];
    const walk = async (d) => {
      let entries;
      try {
        entries = await readdir(d, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') return;
        throw err;
      }
      for (const e of entries) {
        const p = join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.name.endsWith(META_SUFFIX)) {
          try {
            const meta = JSON.parse(await readFile(p, 'utf8'));
            out.push({ file: p.slice(0, -META_SUFFIX.length), size: meta.size ?? 0, fetchedAt: meta.fetchedAt ?? 0 });
          } catch {
            out.push({ file: p.slice(0, -META_SUFFIX.length), size: 0, fetchedAt: 0 });
          }
        } else if (e.name.endsWith(TMP_SUFFIX)) {
          // Leftover from a crash mid-download.
          const st = await stat(p).catch(() => undefined);
          if (st && this.now() - st.mtimeMs > 3600_000) await unlink(p).catch(() => {});
        }
      }
    };
    await walk(dir);
    return out;
  }

  /** Run a sweep soon, at most once a minute. */
  scheduleSweep() {
    if (this.sweeping || this.now() - this.lastSweep < 60_000) return;
    this.sweeping = this.sweep()
      .catch((err) => this.log?.warn({ err }, 'audio cache sweep failed'))
      .finally(() => {
        this.sweeping = undefined;
      });
  }

  /** Delete expired files (Terms §11), then the oldest ones until under `maxBytes`. */
  async sweep() {
    this.lastSweep = this.now();
    const files = await this.list(this.dir);
    const cutoff = this.now() - this.ttlMs;
    const kept = [];
    let removed = 0;
    for (const f of files) {
      if (f.fetchedAt <= cutoff) {
        await this.remove(f);
        removed++;
      } else kept.push(f);
    }
    let total = kept.reduce((n, f) => n + f.size, 0);
    kept.sort((a, b) => a.fetchedAt - b.fetchedAt);
    for (const f of kept) {
      if (total <= this.maxBytes) break;
      await this.remove(f);
      total -= f.size;
      removed++;
    }
    if (removed) this.log?.info({ removed, bytes: total }, 'audio cache swept');
    return removed;
  }

  async close() {
    await this.sweeping;
  }
}

/**
 * Google Cloud Storage / Firebase Storage bucket (a `Bucket` from firebase-admin's
 * `getStorage(app).bucket(name)` or @google-cloud/storage). Survives restarts and is shared
 * by every instance. Objects go under `prefix`; give the bucket a lifecycle rule that deletes
 * them after 29 days (see README) as a backstop to the age check done on every read.
 */
export class GcsAudioStore {
  name = 'gcs';
  bucket;
  prefix;

  constructor(opts) {
    // A prefix keeps purges (deleteByPrefix / clear) from ever touching the rest of the bucket.
    if (!opts.prefix || !opts.prefix.endsWith('/')) throw new Error('GcsAudioStore needs a prefix ending in "/"');
    this.bucket = opts.bucket;
    this.prefix = opts.prefix;
  }

  file(key) {
    return this.bucket.file(this.prefix + key);
  }

  async stat(key) {
    try {
      const [m] = await this.file(key).getMetadata();
      const custom = m.metadata ?? {};
      return {
        size: Number(m.size),
        contentType: m.contentType,
        fetchedAt: Number(custom.fetchedAt),
        etag: custom.etag,
      };
    } catch (err) {
      if (err.code === 404) return undefined;
      throw err;
    }
  }

  createReadStream(key, range) {
    // CRC/MD5 validation needs the whole object; skip it for partial reads.
    return this.file(key).createReadStream(range ? { start: range.start, end: range.end, validation: false } : {});
  }

  async write(key, source, meta) {
    let size = 0;
    async function* count(src) {
      for await (const chunk of src) {
        size += chunk.length;
        yield chunk;
      }
    }
    // A GCS object only becomes visible once the upload completes, so this is atomic.
    await pipeline(
      count(source),
      this.file(key).createWriteStream({
        resumable: false,
        contentType: meta.contentType,
        metadata: {
          contentType: meta.contentType,
          cacheControl: 'private, no-store',
          metadata: { fetchedAt: String(meta.fetchedAt), etag: meta.etag },
        },
      }),
    );
    return { size };
  }

  async deleteByPrefix(prefix) {
    const [files] = await this.bucket.getFiles({ prefix: this.prefix + prefix });
    await Promise.all(files.map((f) => f.delete({ ignoreNotFound: true })));
    return files.length;
  }

  async clear() {
    return this.deleteByPrefix('');
  }

  async close() {}
}
