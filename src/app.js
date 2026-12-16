import compress from '@fastify/compress';
import cors from '@fastify/cors';
import { STATUS_CODES } from 'node:http';
import Fastify from 'fastify';
import { AudioCache, AudioSourceError, audioKey, NoAudioError } from './audio/audioCache.js';
import { parseRange } from './audio/range.js';
import { FsAudioStore } from './audio/stores.js';
import { debugUi } from './debugUi.js';
import { errorBody, principal, requireAdmin, requireFirebaseUser } from './auth.js';
import { MemoryStore } from './cache/memory.js';
import { RedisStore } from './cache/redis.js';
import { TieredStore } from './cache/tiered.js';
import { KeyPool } from './keyPool.js';
import { BibleProxy, cacheKey, etagOf } from './proxy.js';
import { MemoryRateLimiter, RedisRateLimiter } from './rateLimit.js';
import { BibleNotAllowedError, buildUpstreamPath, ID_PATTERN, normalizeQuery, RequestValidationError, restrictBibles, ROUTES } from './routes.js';
import { ApiBibleClient } from './upstream.js';

export async function buildApp(deps) {
  const { config } = deps;
  const now = deps.now ?? Date.now;

  const app = Fastify({
    trustProxy: config.trustProxy,
    routerOptions: { maxParamLength: 256 },
    logger:
      deps.logger === false
        ? false
        : {
            level: config.logLevel,
            redact: ['req.headers.authorization', 'req.headers["x-firebase-appcheck"]'],
          },
  });

  // --- Infrastructure -------------------------------------------------------
  const redis = deps.redis ?? (config.cache.redisUrl ? RedisStore.connect(config.cache.redisUrl, config.cache.redisKeyPrefix, now) : undefined);
  if (redis && !(await redis.waitReady(5_000))) {
    app.log.warn('Redis not reachable at startup; continuing with memory cache until it connects');
  }
  const memory = new MemoryStore({
    maxBytes: config.cache.memoryMaxBytes,
    // Without a shared tier, memory is the only cache; let entries live their full life.
    maxTtlMs: redis ? config.cache.memoryMaxTtlSeconds * 1000 : undefined,
    now,
  });
  const cache = new TieredStore(memory, redis, app.log);
  const limiter = redis
    ? new RedisRateLimiter(redis.client, config.cache.redisKeyPrefix, app.log, now)
    : new MemoryRateLimiter(now);
  const keys = new KeyPool(config.upstream.keys, now);
  const upstream = new ApiBibleClient({
    baseUrl: config.upstream.baseUrl,
    keys,
    timeoutMs: config.upstream.timeoutMs,
    log: app.log,
    fetch: deps.fetch,
  });
  const proxy = new BibleProxy({
    cache,
    upstream,
    limiter,
    ttlSeconds: config.cache.ttlSeconds,
    staleIfErrorSeconds: config.cache.staleIfErrorSeconds,
    upstreamPerMinute: config.rateLimit.upstreamPerMinute,
    log: app.log,
    now,
  });

  // --- Audio file cache (see audio/audioCache.js) ----------------------------
  const audio = createAudioCache();
  const audioChapterRoute = ROUTES.find((r) => r.audioChapter);
  let sweepTimer;
  if (audio?.store.scheduleSweep) {
    // fs: enforce the 29-day ceiling and the size cap even when nothing is being written.
    audio.store.scheduleSweep();
    sweepTimer = setInterval(() => audio.store.scheduleSweep(), 3600_000).unref();
  }
  if (audio && !config.audio.urlSecret) {
    app.log.warn('AUDIO_URL_SECRET is not set: signed audio links stop working on restart and are not valid on other instances');
  }

  function createAudioCache() {
    const a = config.audio;
    if (a.backend === 'off') return undefined;
    let store = deps.audioStore;
    if (!store && a.backend === 'fs') {
      store = new FsAudioStore({ dir: a.dir, maxBytes: a.maxBytes, ttlMs: a.ttlSeconds * 1000, now, log: app.log });
    }
    if (!store) throw new Error(`AUDIO_CACHE=${a.backend} needs an audio store (see server.js)`);
    return new AudioCache({
      store,
      ttlSeconds: a.ttlSeconds,
      urlTtlSeconds: a.urlTtlSeconds,
      secret: a.urlSecret,
      timeoutMs: a.downloadTimeoutMs,
      maxBytes: a.maxFileBytes,
      fetch: deps.fetch,
      log: app.log,
      now,
    });
  }

  app.addHook('onClose', async () => {
    clearInterval(sweepTimer);
    await Promise.all([cache.close(), audio?.close()]);
  });

  if (config.corsOrigins.length) {
    await app.register(cors, {
      origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
      methods: ['GET', 'HEAD', 'POST'],
      allowedHeaders: ['Authorization', 'X-Firebase-AppCheck', 'If-None-Match', 'Content-Type', 'Range', 'If-Range'],
      exposedHeaders: ['ETag', 'X-Cache', 'X-Audio-Cache', 'Age', 'Retry-After', 'Accept-Ranges', 'Content-Range', 'Content-Length'],
      maxAge: 86400,
    });
  }
  await app.register(compress, { global: true, threshold: 1024 });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof RequestValidationError) {
      return reply.code(400).send(errorBody(400, 'Bad Request', err.message));
    }
    if (err instanceof BibleNotAllowedError) {
      return reply.code(404).send(errorBody(404, 'Not Found', err.message));
    }
    const status = err.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send(errorBody(status, STATUS_CODES[status] ?? 'Error', err.message));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(errorBody(500, 'Internal Server Error', 'Unexpected error.'));
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send(errorBody(404, 'Not Found', `No route for ${req.method} ${req.url.split('?')[0]}`)),
  );

  // Static sign-in page + console. Everything it loads after sign-in sits behind requireAdmin.
  await app.register(debugUi, { firebaseClientConfigs: deps.firebaseClientConfigs ?? [] });

  // --- Health (unauthenticated) ----------------------------------------------
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    if (redis) {
      try {
        await redis.client.ping();
      } catch {
        return reply.code(503).send({ status: 'degraded', redis: 'unreachable' });
      }
    }
    return { status: 'ok' };
  });

  const authenticate = requireFirebaseUser({
    verifier: deps.verifier,
    requireAppCheck: config.firebase.requireAppCheck,
    allowAnonymous: config.firebase.allowAnonymous,
  });
  const authorizeAdmin = requireAdmin({ verifier: deps.verifier, adminProjectId: deps.adminProjectId, now });

  /**
   * The API.Bible routes, mounted under /v1 (app clients, rate limited) and /admin/v1
   * (admins, `rateLimit: false`: no per-user request limit or upstream budget).
   */
  const bibleRoutes = async (scope, { rateLimit = true }) => {
    if (rateLimit) {
      scope.addHook('preHandler', async (req, reply) => {
        const r = await limiter.hit(`req:${principal(req.user)}`, config.rateLimit.requestsPerMinute);
        if (!r.allowed) {
          return reply
            .code(429)
            .header('retry-after', r.retryAfterSec)
            .send(errorBody(429, 'Too Many Requests', 'Rate limit exceeded.'));
        }
      });
    }
    for (const route of ROUTES) {
      scope.get(route.path, async (req, reply) => {
        const path = buildUpstreamPath(route, req.params);
        // Repeated parameters are left for normalizeQuery to reject.
        const raw = restrictBibles(route, req.params, req.query, config.allowedBibleIds);
        if (raw === null) return reply.type('application/json; charset=utf-8').send(EMPTY_BIBLE_LIST);
        const query = normalizeQuery(route, raw);
        const proxyReq = {
          path,
          query,
          cacheClass: route.cacheClass,
          uid: principal(req.user),
          rateLimit,
          // With audio caching the signed link is replaced, so it needn't limit the entry's TTL.
          capToExpiresAt: !(route.audioChapter && audio),
        };
        let result = await proxy.get(proxyReq);
        if (route.audioChapter && audio) result = await withCachedAudio(req, reply, result, proxyReq);
        return sendResult(reply, result, req.headers['if-none-match']);
      });
    }
  };

  // --- Bible API for app clients (Firebase user, App Check / anonymous rules) --
  await app.register(
    async (v1) => {
      v1.addHook('preHandler', authenticate);
      await v1.register(bibleRoutes, { rateLimit: true });
    },
    { prefix: '/v1' },
  );

  /**
   * Audio chapter: make sure the file is in the audio store (downloading it on first request),
   * then point `resourceUrl` at the proxy's signed /audio link instead of API.Bible's.
   */
  async function withCachedAudio(req, reply, result, proxyReq) {
    if (result.kind !== 'entry' || result.entry.status !== 200) return result;
    const { audioBibleId, chapterId } = req.params;
    try {
      const { cache: audioStatus } = await audio.ensure(audioBibleId, chapterId, {
        entry: result.entry,
        // The cached chapter's presigned link has expired: get a new one (one API.Bible call).
        refetch: async () => {
          const fresh = await proxy.get({ ...proxyReq, revalidate: true });
          if (fresh.kind === 'entry' && fresh.entry.status === 200) result = fresh;
          return fresh;
        },
      });
      reply.header('x-audio-cache', audioStatus);
    } catch (err) {
      if (err instanceof NoAudioError) return result; // no audio file for this chapter: pass through
      req.log.warn({ err: err.message, audioBibleId, chapterId }, 'could not cache audio chapter');
      // Fall back to API.Bible's own link while it still works.
      let source;
      try {
        source = audio.sourceOf(result.entry);
      } catch {}
      if (source) {
        reply.header('x-audio-cache', 'BYPASS');
        return { ...result, entry: { ...result.entry, freshUntil: Math.min(result.entry.freshUntil, source.validUntil) } };
      }
      if (err instanceof AudioSourceError && err.result?.kind === 'error') return err.result;
      return { kind: 'error', status: 502, code: 'Bad Gateway', message: 'Audio is temporarily unavailable.' };
    }
    const expMs = audio.linkExpiry();
    const link = publicBaseUrl(req) + audio.signedPath(audioBibleId, chapterId, expMs);
    const body = audio.rewriteChapter(result.entry.body, link, expMs);
    // Never let a client keep the JSON longer than the link in it works.
    const freshUntil = Math.min(result.entry.freshUntil, expMs - 300_000);
    return { ...result, entry: { ...result.entry, body, etag: etagOf(body), freshUntil } };
  }

  function publicBaseUrl(req) {
    return config.publicBaseUrl ?? `${req.protocol}://${req.host}`;
  }

  // --- Audio files (public; access is by signed link from the chapter response) --
  app.route({
    method: ['GET', 'HEAD'],
    url: '/audio/:audioBibleId/:chapterId',
    exposeHeadRoute: false,
    compress: false,
    handler: async (req, reply) => {
      if (!audio) return reply.code(404).send(errorBody(404, 'Not Found', 'Audio caching is disabled.'));
      const { audioBibleId, chapterId } = req.params;
      const path = buildUpstreamPath(audioChapterRoute, req.params); // validates both IDs
      const verdict = audio.verify(audioBibleId, chapterId, req.query.exp, req.query.sig);
      if (verdict !== 'ok') {
        const message =
          verdict === 'expired' ? 'This audio link has expired; request the chapter again for a new one.' : 'Invalid audio link.';
        return reply.code(403).send(errorBody(403, 'Forbidden', message));
      }

      let ensured;
      try {
        ensured = await audio.ensure(audioBibleId, chapterId, {
          entry: await cache.get(cacheKey(path, '')),
          // Only reached when the file isn't stored (purged, expired, lost with an ephemeral disk)
          // and the cached chapter's link has expired. Holders of a valid link are users who
          // already passed auth for this chapter; downloads are deduplicated per chapter.
          refetch: () =>
            proxy.get({ path, query: '', cacheClass: audioChapterRoute.cacheClass, uid: 'audio-link', rateLimit: false, revalidate: true, capToExpiresAt: false }),
        });
      } catch (err) {
        if (err instanceof NoAudioError) return reply.code(404).send(errorBody(404, 'Not Found', err.message));
        if (err instanceof AudioSourceError && err.result?.kind === 'error') return sendResult(reply, err.result);
        req.log.warn({ err: err.message, audioBibleId, chapterId }, 'could not serve audio chapter');
        return reply.code(502).send(errorBody(502, 'Bad Gateway', 'Audio is temporarily unavailable.'));
      }

      const { meta, cache: audioStatus } = ensured;
      const linkSecondsLeft = Math.floor(Number(req.query.exp) - now() / 1000);
      reply
        .header('accept-ranges', 'bytes')
        .header('content-type', meta.contentType)
        .header('etag', meta.etag)
        .header('last-modified', new Date(meta.fetchedAt).toUTCString())
        .header('cache-control', `private, max-age=${Math.max(0, Math.min(linkSecondsLeft, 86400))}`)
        .header('x-audio-cache', audioStatus);
      const inm = req.headers['if-none-match'];
      if (inm && etagMatches(inm, meta.etag)) return reply.code(304).send();

      const ifRange = req.headers['if-range'];
      const range = ifRange && ifRange !== meta.etag ? undefined : parseRange(req.headers.range, meta.size);
      if (range === 'unsatisfiable') {
        return reply.code(416).header('content-range', `bytes */${meta.size}`).send();
      }
      const { start, end } = range ?? { start: 0, end: meta.size - 1 };
      if (range) reply.code(206).header('content-range', `bytes ${start}-${end}/${meta.size}`);
      reply.header('content-length', end - start + 1);
      if (req.method === 'HEAD') return reply.send();
      return reply.send(audio.createReadStream(audioKey(audioBibleId, chapterId), range));
    },
  });

  function sendResult(reply, result, ifNoneMatch) {
    if (result.kind === 'error') {
      if (result.retryAfterSec) reply.header('retry-after', result.retryAfterSec);
      return reply.code(result.status).send(errorBody(result.status, result.code, result.message));
    }
    const { entry, cache: cacheStatus } = result;
    const t = now();
    const maxAge =
      cacheStatus === 'STALE'
        ? 0
        : Math.max(0, Math.min(config.cache.clientMaxAgeSeconds, Math.floor((entry.freshUntil - t) / 1000)));
    reply
      .header('x-cache', cacheStatus)
      .header('age', Math.max(0, Math.floor((t - entry.fetchedAt) / 1000)))
      .header('cache-control', maxAge > 0 ? `private, max-age=${maxAge}` : 'private, no-cache')
      .header('etag', entry.etag);
    if (entry.status === 200 && ifNoneMatch && etagMatches(ifNoneMatch, entry.etag)) {
      return reply.code(304).send();
    }
    return reply.code(entry.status).type('application/json; charset=utf-8').send(entry.body);
  }

  // --- Admin: Firestore users/{uid}.is_admin (same model as wpa-be-admin) ------
  await app.register(
    async (admin) => {
      admin.addHook('preHandler', authorizeAdmin);

      /** Used by the debug console to confirm the signed-in user is an admin. */
      admin.get('/whoami', async (req) => {
        const u = req.user;
        return { uid: u.uid, email: u.claims.email ?? null, projectId: u.projectId ?? null };
      });

      /** Route allowlist, for the debug console's request builder. */
      admin.get('/routes', async () => ROUTES);

      /**
       * Same Bible routes as /v1, for admins testing API.Bible through the proxy without the
       * client-side checks (App Check, anonymous-user rule) and without per-user rate limits.
       * Still cached; misses spend real API.Bible quota.
       */
      await admin.register(bibleRoutes, { prefix: '/v1', rateLimit: false });

      admin.get('/stats', async () => ({
        cache: { backend: cache.name, memoryEntries: memory.size, ...proxy.stats },
        audio: audio ? { backend: audio.name, ...audio.stats } : { backend: 'off' },
        upstream: { requests: upstream.requestCount, keys: keys.status() },
        // [] = every Bible the keys are licensed for.
        allowedBibleIds: config.allowedBibleIds,
      }));

      /**
       * Purge cached content, e.g. to honour an API.Bible removal request (Terms §13.2: 24h).
       * Body: { "all": true } | { "bibleId": "..." } | { "audioBibleId": "..." }
       */
      admin.post(
        '/cache/purge',
        {
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              properties: {
                all: { type: 'boolean' },
                bibleId: { type: 'string', pattern: ID_PATTERN.source },
                audioBibleId: { type: 'string', pattern: ID_PATTERN.source },
              },
              minProperties: 1,
            },
          },
        },
        async (req) => {
          const { all, bibleId, audioBibleId } = req.body;
          if (all) {
            const deleted = await cache.clear();
            const audioDeleted = audio ? await audio.purge() : 0;
            req.log.warn({ by: principal(req.user), audioDeleted }, 'cache fully purged');
            return { purged: 'all', deleted, audioDeleted };
          }
          const prefixes = [];
          for (const [base, id] of [['/bibles', bibleId], ['/audio-bibles', audioBibleId]]) {
            if (!id) continue;
            const enc = encodeURIComponent(id);
            // The resource itself, everything beneath it, and list pages that may mention it.
            prefixes.push(`${base}/${enc}?`, `${base}/${enc}/`, `${base}?`);
          }
          const deleted = await cache.deleteByPrefix(prefixes);
          // Stored audio files too: a removal request must take the audio down as well.
          const audioDeleted = audio && audioBibleId ? await audio.purge(audioBibleId) : 0;
          req.log.warn({ by: principal(req.user), bibleId, audioBibleId, deleted, audioDeleted }, 'cache purged');
          return { purged: prefixes, deleted, audioDeleted };
        },
      );
    },
    { prefix: '/admin' },
  );

  return app;
}

/** `/bibles` when none of the Bibles a client asked for (`ids`) is allowed. */
const EMPTY_BIBLE_LIST = '{"data":[]}';

function etagMatches(header, etag) {
  if (header.trim() === '*') return true;
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}
