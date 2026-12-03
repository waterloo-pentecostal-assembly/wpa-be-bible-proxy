import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { parseRange } from '../src/audio/range.js';
import { FsAudioStore, GcsAudioStore } from '../src/audio/stores.js';
import { loadConfig } from '../src/config/config.js';
import { json, makeApp } from './helpers.js';

const DAY = 24 * 3600 * 1000;
const AUDIO_BIBLE = '105a06b6146d11e7-01';
const CHAPTER = `/v1/audio-bibles/${AUDIO_BIBLE}/chapters/GEN.1`;
const AUDIO = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

let ctx;
afterEach(async () => ctx?.app.close());

/**
 * App whose fake API.Bible returns an audio chapter with a presigned link (valid 1 h) on
 * cdn.example, which serves AUDIO. `ctx.downloads` counts fetches of the audio file.
 */
async function makeAudioApp(env = {}) {
  const c = await makeApp({ AUDIO_URL_SECRET: 'x'.repeat(32), ...env });
  c.downloads = 0;
  c.audioResponder = () => new Response(AUDIO, { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': String(AUDIO.length) } });
  c.chapterResponder = (url) =>
    json(200, {
      data: {
        id: url.pathname.split('/').pop(),
        resourceUrl: `https://cdn.example/audio/${url.pathname.split('/').pop()}.mp3?X-Amz-Signature=abc`,
        expiresAt: Math.floor((c.clock.t + 3600_000) / 1000),
        timecodes: [{ start: '0', end: '5', verseId: 'GEN.1.1' }],
      },
      meta: { fumsToken: 'tok' },
    });
  c.upstream.responder = (url) => {
    if (url.hostname === 'cdn.example') {
      c.downloads++;
      return c.audioResponder(url);
    }
    return c.chapterResponder(url);
  };
  c.apiCalls = () => c.upstream.calls.filter((call) => !call.url.startsWith('/audio/'));
  return c;
}

/** Path + query of the proxy link in a chapter response. */
function audioLink(res) {
  const url = new URL(JSON.parse(res.body).data.resourceUrl);
  return url.pathname + url.search;
}

describe('audio chapter caching', () => {
  it('downloads the file on the first request and points resourceUrl at the proxy', async () => {
    ctx = await makeAudioApp();
    const res = await ctx.get(CHAPTER);
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-cache']).toBe('MISS');
    expect(res.headers['x-audio-cache']).toBe('MISS');
    expect(ctx.downloads).toBe(1);

    const body = JSON.parse(res.body);
    expect(body.data.resourceUrl).toMatch(new RegExp(`^http://localhost(:80)?/audio/${AUDIO_BIBLE}/GEN\\.1\\?exp=\\d+&sig=[\\w-]{32}$`));
    expect(body.data.resourceUrl).not.toContain('cdn.example');
    // expiresAt now describes our link (epoch seconds, like API.Bible): at least 24 h away.
    expect(body.data.expiresAt * 1000).toBeGreaterThanOrEqual(ctx.clock.t + DAY);
    expect(body.data.timecodes).toEqual([{ start: '0', end: '5', verseId: 'GEN.1.1' }]);
    expect(body.meta.fumsToken).toBe('tok');
    expect(res.headers.etag).toMatch(/^"/);

    const again = await ctx.get(CHAPTER, 'user:bob');
    expect(again.headers['x-cache']).toBe('HIT');
    expect(again.headers['x-audio-cache']).toBe('HIT');
    expect(again.body).toBe(res.body);
    expect(ctx.downloads).toBe(1);
    expect(ctx.apiCalls()).toHaveLength(1);
  });

  it('uses PUBLIC_BASE_URL for links when set', async () => {
    ctx = await makeAudioApp({ PUBLIC_BASE_URL: 'https://bible.example.org/' });
    const res = await ctx.get(CHAPTER);
    expect(JSON.parse(res.body).data.resourceUrl).toMatch(/^https:\/\/bible\.example\.org\/audio\//);
  });

  it('downloads once for concurrent first requests', async () => {
    ctx = await makeAudioApp();
    const results = await Promise.all(['a', 'b', 'c', 'd'].map((u) => ctx.get(CHAPTER, `user:${u}`)));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
    expect(ctx.downloads).toBe(1);
    expect(ctx.apiCalls()).toHaveLength(1);
  });

  it('keeps the chapter JSON past API.Bible link expiry once the audio is stored', async () => {
    ctx = await makeAudioApp();
    await ctx.get(CHAPTER);
    ctx.clock.advance(2 * 3600_000); // presigned link long expired
    const res = await ctx.get(CHAPTER);
    expect(res.headers['x-cache']).toBe('HIT');
    expect(res.headers['x-audio-cache']).toBe('HIT');
    expect(ctx.apiCalls()).toHaveLength(1);
    expect((await ctx.get(audioLink(res), null)).statusCode).toBe(200);
  });

  it('gets a fresh link from API.Bible when the file is gone and the cached link expired', async () => {
    ctx = await makeAudioApp();
    await ctx.get(CHAPTER);
    ctx.clock.advance(2 * 3600_000);
    await ctx.app.inject({ method: 'POST', url: '/admin/cache/purge', headers: { authorization: 'Bearer admin:root' }, payload: { audioBibleId: AUDIO_BIBLE } });
    const res = await ctx.get(CHAPTER);
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-audio-cache']).toBe('MISS');
    expect(ctx.apiCalls()).toHaveLength(2);
    expect(ctx.downloads).toBe(2);
  });

  it('downloads again after the 29-day ceiling', async () => {
    ctx = await makeAudioApp();
    const res = await ctx.get(CHAPTER);
    const link = audioLink(res);
    ctx.clock.advance(29 * DAY + 1000);
    const again = await ctx.get(CHAPTER);
    expect(again.headers['x-audio-cache']).toBe('MISS');
    expect(ctx.downloads).toBe(2);
    // Old links have expired by now as well.
    expect((await ctx.get(link, null)).statusCode).toBe(403);
  });

  it('passes chapters without audio and API.Bible errors through unchanged', async () => {
    ctx = await makeAudioApp();
    ctx.chapterResponder = (url) =>
      url.pathname.endsWith('GEN.2') ? json(404, { statusCode: 404, error: 'Not Found', message: 'nope' }) : json(200, { data: { id: 'GEN.1', resourceUrl: null } });
    const noAudio = await ctx.get(CHAPTER);
    expect(noAudio.statusCode).toBe(200);
    expect(JSON.parse(noAudio.body).data.resourceUrl).toBeNull();
    expect(noAudio.headers['x-audio-cache']).toBeUndefined();
    expect((await ctx.get(CHAPTER.replace('GEN.1', 'GEN.2'))).statusCode).toBe(404);
    expect(ctx.downloads).toBe(0);
  });

  it("falls back to API.Bible's link if the download fails, while that link is valid", async () => {
    ctx = await makeAudioApp();
    ctx.audioResponder = () => new Response('denied', { status: 403, headers: { 'content-type': 'application/xml' } });
    const res = await ctx.get(CHAPTER);
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-audio-cache']).toBe('BYPASS');
    expect(JSON.parse(res.body).data.resourceUrl).toContain('cdn.example');
    expect(res.headers['cache-control']).toBe('private, max-age=3600');
  });

  it('rejects responses that are not audio, or too large', async () => {
    ctx = await makeAudioApp({ AUDIO_MAX_FILE_MB: '1' });
    ctx.audioResponder = () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } });
    expect((await ctx.get(CHAPTER)).headers['x-audio-cache']).toBe('BYPASS');
    ctx.audioResponder = () => new Response(Buffer.alloc(1024 * 1024 + 1), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    expect((await ctx.get(CHAPTER)).headers['x-audio-cache']).toBe('BYPASS');
    ctx.audioResponder = () => new Response(Buffer.alloc(0), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    expect((await ctx.get(CHAPTER)).headers['x-audio-cache']).toBe('BYPASS');
  });

  it('passes through unchanged when audio caching is off', async () => {
    ctx = await makeAudioApp({ AUDIO_CACHE: 'off' });
    const res = await ctx.get(CHAPTER);
    expect(JSON.parse(res.body).data.resourceUrl).toContain('cdn.example');
    expect(ctx.downloads).toBe(0);
    expect((await ctx.get(`/audio/${AUDIO_BIBLE}/GEN.1?exp=1&sig=x`, null)).statusCode).toBe(404);
  });

  it('also works on /admin/v1', async () => {
    ctx = await makeAudioApp();
    const res = await ctx.get(`/admin${CHAPTER}`, 'admin:root');
    expect(res.headers['x-audio-cache']).toBe('MISS');
    expect((await ctx.get(audioLink(res), null)).statusCode).toBe(200);
  });
});

describe('audio file endpoint', () => {
  it('serves the stored file without a Firebase token', async () => {
    ctx = await makeAudioApp();
    const link = audioLink(await ctx.get(CHAPTER));
    const res = await ctx.get(link, null);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('audio/mpeg');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-length']).toBe('1000');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['cache-control']).toMatch(/^private, max-age=\d+$/);
    expect(res.rawPayload.equals(AUDIO)).toBe(true);
    expect(ctx.downloads).toBe(1);
  });

  it('supports byte ranges, HEAD and conditional requests', async () => {
    ctx = await makeAudioApp();
    const link = audioLink(await ctx.get(CHAPTER));

    const part = await ctx.get(link, null, { range: 'bytes=100-199' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 100-199/1000');
    expect(part.headers['content-length']).toBe('100');
    expect(part.rawPayload.equals(AUDIO.subarray(100, 200))).toBe(true);

    const tail = await ctx.get(link, null, { range: 'bytes=-10' });
    expect(tail.headers['content-range']).toBe('bytes 990-999/1000');
    expect(tail.rawPayload.equals(AUDIO.subarray(990))).toBe(true);

    const open = await ctx.get(link, null, { range: 'bytes=900-' });
    expect(open.rawPayload.equals(AUDIO.subarray(900))).toBe(true);

    const beyond = await ctx.get(link, null, { range: 'bytes=5000-' });
    expect(beyond.statusCode).toBe(416);
    expect(beyond.headers['content-range']).toBe('bytes */1000');

    const head = await ctx.app.inject({ method: 'HEAD', url: link });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe('1000');
    expect(head.body).toBe('');

    const etag = head.headers.etag;
    expect((await ctx.get(link, null, { 'if-none-match': etag })).statusCode).toBe(304);
    // If-Range with a stale validator: the full file instead of a range.
    expect((await ctx.get(link, null, { range: 'bytes=0-9', 'if-range': '"old"' })).statusCode).toBe(200);
    expect((await ctx.get(link, null, { range: 'bytes=0-9', 'if-range': etag })).statusCode).toBe(206);
  });

  it('rejects forged, tampered and expired links', async () => {
    ctx = await makeAudioApp();
    const link = audioLink(await ctx.get(CHAPTER));
    const forged = link.replace(/sig=[\w-]+/, `sig=${'A'.repeat(32)}`);
    expect((await ctx.get(forged, null)).statusCode).toBe(403);
    expect((await ctx.get(link.replace('GEN.1', 'GEN.2'), null)).statusCode).toBe(403);
    expect((await ctx.get(link.replace(/exp=\d+/, 'exp=99999999999'), null)).statusCode).toBe(403);
    expect((await ctx.get(`/audio/${AUDIO_BIBLE}/GEN.1`, null)).statusCode).toBe(403);
    expect((await ctx.get(`/audio/..%2F..%2Fetc/GEN.1?exp=1&sig=x`, null)).statusCode).toBe(400);

    ctx.clock.advance(3 * DAY);
    const expired = await ctx.get(link, null);
    expect(expired.statusCode).toBe(403);
    expect(JSON.parse(expired.body).message).toMatch(/expired/);
  });

  it('links signed by another secret are rejected', async () => {
    ctx = await makeAudioApp({ AUDIO_URL_SECRET: 'y'.repeat(32) });
    const link = audioLink(await ctx.get(CHAPTER));
    await ctx.app.close();
    ctx = await makeAudioApp({ AUDIO_URL_SECRET: 'z'.repeat(32) });
    expect((await ctx.get(link, null)).statusCode).toBe(403);
  });

  it('downloads again on demand if the file disappeared', async () => {
    ctx = await makeAudioApp();
    const link = audioLink(await ctx.get(CHAPTER));
    await ctx.app.inject({ method: 'POST', url: '/admin/cache/purge', headers: { authorization: 'Bearer admin:root' }, payload: { all: true } });

    // Cached chapter is gone and its link would have expired: fetch the chapter, then the file.
    ctx.clock.advance(2 * 3600_000);
    const res = await ctx.get(link, null);
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-audio-cache']).toBe('MISS');
    expect(res.rawPayload.equals(AUDIO)).toBe(true);
    expect(ctx.apiCalls()).toHaveLength(2);
    expect(ctx.downloads).toBe(2);
  });

  it('reuses the cached chapter link when it is still valid', async () => {
    ctx = await makeAudioApp();
    await ctx.get(CHAPTER);
    const link = audioLink(await ctx.get(CHAPTER));
    // Delete only the stored file (as an ephemeral disk would), keep the chapter JSON.
    const dir = ctx.config.audio.dir;
    for (const f of readdirSync(join(dir, AUDIO_BIBLE))) {
      await import('node:fs/promises').then((fs) => fs.rm(join(dir, AUDIO_BIBLE, f)));
    }
    const res = await ctx.get(link, null);
    expect(res.statusCode).toBe(200);
    expect(ctx.apiCalls()).toHaveLength(1);
    expect(ctx.downloads).toBe(2);
  });

  it('maps API.Bible errors on re-download', async () => {
    ctx = await makeAudioApp();
    const link = audioLink(await ctx.get(CHAPTER));
    await ctx.app.inject({ method: 'POST', url: '/admin/cache/purge', headers: { authorization: 'Bearer admin:root' }, payload: { audioBibleId: AUDIO_BIBLE } });
    ctx.chapterResponder = () => json(403, { statusCode: 403, error: 'Forbidden', message: 'not licensed' });
    expect((await ctx.get(link, null)).statusCode).toBe(403);
  });
});

describe('audio admin', () => {
  it('purges stored audio and reports stats', async () => {
    ctx = await makeAudioApp();
    await ctx.get(CHAPTER);
    await ctx.get(CHAPTER.replace('GEN.1', 'GEN.2'));
    const stats = await ctx.get('/admin/stats', 'admin:root');
    expect(stats.json().audio).toMatchObject({ backend: 'fs', downloads: 2, misses: 2, bytesDownloaded: 2000 });

    const purge = await ctx.app.inject({
      method: 'POST',
      url: '/admin/cache/purge',
      headers: { authorization: 'Bearer admin:root' },
      payload: { audioBibleId: AUDIO_BIBLE },
    });
    expect(purge.json().audioDeleted).toBe(2);
    expect(readdirSync(ctx.config.audio.dir)).toEqual([]);
  });
});

describe('FsAudioStore', () => {
  const write = (store, key, bytes, fetchedAt) =>
    store.write(key, Readable.from([Buffer.alloc(bytes)]), { contentType: 'audio/mpeg', fetchedAt, etag: '"e"' });

  it('stores atomically and reports metadata', async () => {
    const store = new FsAudioStore({ dir: mkdtempSync(join(tmpdir(), 'fs-audio-')) });
    expect(await store.stat('a/b')).toBeUndefined();
    await write(store, 'a/b', 10, 1);
    expect(await store.stat('a/b')).toEqual({ contentType: 'audio/mpeg', fetchedAt: 1, etag: '"e"', size: 10 });
    expect(readdirSync(join(store.dir, 'a')).sort()).toEqual(['b', 'b.meta.json']);
  });

  it('cleans up after a failed write', async () => {
    const store = new FsAudioStore({ dir: mkdtempSync(join(tmpdir(), 'fs-audio-')) });
    async function* broken() {
      yield Buffer.alloc(5);
      throw new Error('boom');
    }
    await expect(store.write('a/b', broken(), { fetchedAt: 1 })).rejects.toThrow('boom');
    expect(readdirSync(join(store.dir, 'a'))).toEqual([]);
    expect(await store.stat('a/b')).toBeUndefined();
  });

  it('sweeps expired files and evicts the oldest beyond maxBytes', async () => {
    let t = 100 * DAY;
    const store = new FsAudioStore({ dir: mkdtempSync(join(tmpdir(), 'fs-audio-')), maxBytes: 25, ttlMs: 29 * DAY, now: () => t });
    store.lastSweep = t; // no automatic sweep while setting up
    await write(store, 'x/expired', 10, t - 30 * DAY);
    await write(store, 'x/old', 10, t - 3);
    await write(store, 'x/mid', 10, t - 2);
    await write(store, 'y/new', 10, t - 1);
    await store.close();
    t += 1;
    expect(await store.sweep()).toBe(2);
    expect(await store.stat('x/expired')).toBeUndefined();
    expect(await store.stat('x/old')).toBeUndefined();
    expect(await store.stat('x/mid')).toBeDefined();
    expect(await store.stat('y/new')).toBeDefined();
  });

  it('clear only deletes its own files', async () => {
    const store = new FsAudioStore({ dir: mkdtempSync(join(tmpdir(), 'fs-audio-')) });
    await import('node:fs/promises').then((fs) => fs.writeFile(join(store.dir, 'unrelated.txt'), 'keep'));
    await write(store, 'a/b', 3, 1);
    expect(await store.clear()).toBe(1);
    expect(readdirSync(store.dir)).toContain('unrelated.txt');
  });
});

describe('GcsAudioStore', () => {
  /** Minimal in-memory stand-in for a @google-cloud/storage Bucket. */
  function fakeBucket() {
    const objects = new Map();
    const file = (name) => ({
      name,
      async getMetadata() {
        const o = objects.get(name);
        if (!o) throw Object.assign(new Error('No such object'), { code: 404 });
        return [{ size: String(o.data.length), contentType: o.opts.metadata.contentType, metadata: o.opts.metadata.metadata }];
      },
      createReadStream({ start = 0, end } = {}) {
        const o = objects.get(name);
        return Readable.from([o.data.subarray(start, end === undefined ? undefined : end + 1)]);
      },
      createWriteStream(opts) {
        const chunks = [];
        return new Writable({
          write(c, _e, cb) {
            chunks.push(c);
            cb();
          },
          final(cb) {
            objects.set(name, { data: Buffer.concat(chunks), opts });
            cb();
          },
        });
      },
      async delete() {
        objects.delete(name);
      },
    });
    return {
      objects,
      file,
      async getFiles({ prefix }) {
        return [[...objects.keys()].filter((k) => k.startsWith(prefix)).map(file)];
      },
    };
  }

  it('round-trips objects under its prefix and purges only that prefix', async () => {
    const bucket = fakeBucket();
    bucket.objects.set('other/thing', { data: Buffer.from('x'), opts: { metadata: {} } });
    const store = new GcsAudioStore({ bucket, prefix: 'audio/' });
    expect(await store.stat('b1/GEN.1')).toBeUndefined();
    const { size } = await store.write('b1/GEN.1', Readable.from([Buffer.from('hello world')]), { contentType: 'audio/mpeg', fetchedAt: 5, etag: '"e"' });
    expect(size).toBe(11);
    expect(await store.stat('b1/GEN.1')).toEqual({ size: 11, contentType: 'audio/mpeg', fetchedAt: 5, etag: '"e"' });
    const chunks = [];
    for await (const c of store.createReadStream('b1/GEN.1', { start: 6, end: 10 })) chunks.push(c);
    expect(Buffer.concat(chunks).toString()).toBe('world');
    expect(await store.clear()).toBe(1);
    expect([...bucket.objects.keys()]).toEqual(['other/thing']);
  });

  it('requires a prefix', () => {
    expect(() => new GcsAudioStore({ bucket: fakeBucket(), prefix: '' })).toThrow();
  });
});

describe('parseRange', () => {
  it.each([
    [undefined, undefined],
    ['bytes=0-99', { start: 0, end: 99 }],
    ['bytes=990-2000', { start: 990, end: 999 }],
    ['bytes=500-', { start: 500, end: 999 }],
    ['bytes=-100', { start: 900, end: 999 }],
    ['bytes=-5000', { start: 0, end: 999 }],
    ['bytes=1000-', 'unsatisfiable'],
    ['bytes=-0', 'unsatisfiable'],
    ['bytes=50-10', undefined],
    ['bytes=0-1,5-6', undefined],
    ['items=0-1', undefined],
  ])('%s', (header, expected) => {
    expect(parseRange(header, 1000)).toEqual(expected);
  });
});

describe('audio config', () => {
  it('requires a bucket for gcs and clamps the audio TTL to 29 days', () => {
    expect(() => loadConfig({ API_BIBLE_KEYS: 'k', AUDIO_CACHE: 'gcs' })).toThrow(/AUDIO_CACHE_BUCKET/);
    const c = loadConfig({ API_BIBLE_KEYS: 'k', AUDIO_CACHE: 'gcs', AUDIO_CACHE_BUCKET: 'b', CACHE_TTL_AUDIO_SECONDS: '99999999' });
    expect(c.audio).toMatchObject({ backend: 'gcs', bucket: 'b', prefix: 'bible-proxy-audio/', ttlSeconds: 29 * 24 * 3600 });
    expect(() => loadConfig({ API_BIBLE_KEYS: 'k', AUDIO_URL_SECRET: 'short' })).toThrow(/AUDIO_URL_SECRET/);
  });
});
