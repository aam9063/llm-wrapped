// LLM Wrapped — Community Matrix & Leaderboard API.
// Cloudflare Worker (ESM), D1 binding `DB`, zero external dependencies.
//
//   OPTIONS *             CORS preflight
//   GET     /api/health   { ok: true }
//   GET     /api/matrix   ?year=2026&source=all|cli|export|memory|chat   (chat = export + memory)
//   POST    /api/submit   upsert this browser's submission (keyed by SHA-256(client_id))
//   DELETE  /api/submit   delete this browser's submission
//
// GET /api/matrix never reads more than a few thousand narrow rows: one GROUP BY for the counts,
// the latest MAX_POINTS dots, and five LIMIT 10 leaderboard queries. Successful responses are kept
// in the edge cache (caches.default) for 30 s and dropped early when a write lands.

import {
  LEADERBOARDS,
  LEADERBOARD_SIZE,
  MATRIX_SOURCE_FILTERS,
  MAX_POINTS,
  computeMatrixResponse,
  validateDeleteBody,
  validateSubmission,
} from './validate.js';

const DEFAULT_ORIGIN = 'https://wrapped.afloresep.com';
const LOCALHOST_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const DEFAULT_SALT = 'llm-wrapped-matrix:default-rate-limit-salt:set-RATE_LIMIT_SALT';

export const SUBMIT_MAX_BYTES = 4096;
export const DELETE_MAX_BYTES = 1024;
/** Hourly budgets per salted IP digest. DELETE has its own, so a POST flood never blocks removal. */
export const RATE_LIMITS = Object.freeze({ post: 15, del: 30 });
export const RATE_LIMIT_PER_HOUR = RATE_LIMITS.post;
const HOUR_MS = 3_600_000;
const CLEANUP_SAMPLE = 0.05; // share of allowed writes that also sweep expired buckets
const CLEANUP_BATCH = 100; // at most this many expired rows deleted per sweep
export const MATRIX_CACHE_TTL = 30;
const CACHE_ORIGIN = 'https://matrix.cache';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  Vary: 'Origin',
};

// ----------------------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(status, error, extra = {}) {
    super(error);
    this.status = status;
    this.error = error;
    this.extra = extra;
  }
}

export function isAllowedOrigin(origin, env = {}) {
  if (!origin || typeof origin !== 'string') return false;
  if (origin === (env.ALLOWED_ORIGIN || DEFAULT_ORIGIN)) return true;
  return env.ALLOW_LOCALHOST === 'true' && LOCALHOST_RE.test(origin);
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!isAllowedOrigin(origin, env)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function json(request, env, status, body, extraHeaders = {}) {
  return jsonText(request, env, status, JSON.stringify(body), extraHeaders);
}

function jsonText(request, env, status, text, extraHeaders = {}) {
  return new Response(text, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...corsHeaders(request, env),
      ...extraHeaders,
    },
  });
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newSubmissionId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `sub_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function requireOrigin(request, env) {
  if (!isAllowedOrigin(request.headers.get('Origin'), env)) throw new HttpError(403, 'origin_not_allowed');
}

function requireJsonContentType(request) {
  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'content_type_must_be_application_json');
}

/** Reads and parses a JSON body, counting real bytes off the stream (Content-Length is only a hint). */
async function readJsonBody(request, maxBytes) {
  const declared = request.headers.get('Content-Length');
  if (declared !== null && Number(declared) > maxBytes) throw new HttpError(413, 'body_too_large', { max_bytes: maxBytes });
  if (!request.body) throw new HttpError(400, 'invalid_json');

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, 'body_too_large', { max_bytes: maxBytes });
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

/**
 * The salt for IP digests. Production fails closed without RATE_LIMIT_SALT; the public fallback
 * exists only for local development (ALLOW_LOCALHOST = "true").
 */
function rateLimitSalt(env) {
  if (env.RATE_LIMIT_SALT) return env.RATE_LIMIT_SALT;
  if (env.ALLOW_LOCALHOST === 'true') return DEFAULT_SALT;
  throw new HttpError(503, 'server_misconfigured');
}

/**
 * The rate-limit key for one caller, action and hour. The bucket is hashed in, so digests of the
 * same IP cannot be linked from one hour to the next.
 */
export async function rateLimitKey(salt, action, bucket, ip) {
  return `${action}:${await sha256Hex(`${salt}:${bucket}:${ip}`)}`;
}

/**
 * Hourly fixed-window limit per salted, bucket-scoped IP digest. Throws 429 when exceeded.
 * A saturated counter is answered from a single read: nothing is written to D1 for it.
 * @param {'post'|'del'} action
 */
async function enforceRateLimit(request, env, now, action, salt) {
  const limit = RATE_LIMITS[action];
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const bucket = Math.floor(now / HOUR_MS);
  const key = await rateLimitKey(salt, action, bucket, ip);
  const limited = () => {
    const retryAfter = Math.max(1, Math.ceil(((bucket + 1) * HOUR_MS - now) / 1000));
    return new HttpError(429, 'rate_limited', { retry_after: retryAfter, headers: { 'Retry-After': String(retryAfter) } });
  };

  const existing = await env.DB.prepare('SELECT hits FROM rate_limits WHERE ip_hash = ?1 AND bucket = ?2').bind(key, bucket).first();
  if (existing && Number(existing.hits) >= limit) throw limited();

  // Atomic increment that refuses to pass the limit: when a racing request saturated the counter
  // between the read and here, the conditional update matches nothing and RETURNING is empty.
  const row = await env.DB.prepare(
    'INSERT INTO rate_limits (ip_hash, bucket, hits) VALUES (?1, ?2, 1) ' +
      'ON CONFLICT (ip_hash, bucket) DO UPDATE SET hits = hits + 1 WHERE hits < ?3 RETURNING hits',
  )
    .bind(key, bucket, limit)
    .first();
  if (!row) throw limited();

  // Bounded, opportunistic sweep of expired buckets: on a new bucket or ~5% of allowed writes,
  // and never more than CLEANUP_BATCH rows at a time.
  if (!existing || Math.random() < CLEANUP_SAMPLE) {
    await env.DB.prepare(
      'DELETE FROM rate_limits WHERE rowid IN (SELECT rowid FROM rate_limits WHERE bucket < ?1 LIMIT ?2)',
    )
      .bind(bucket, CLEANUP_BATCH)
      .run();
  }
}

function requireDb(env) {
  if (!env || !env.DB) throw new HttpError(500, 'storage_unavailable');
}

// ----------------------------------------------------------------------------- routes

const PUBLIC_COLUMNS = [
  'id', 'year', 'handle', 'source',
  'command_x', 'command_y', 'command_archetype',
  'scale_x', 'scale_y', 'scale_archetype',
  'loyalty_x', 'loyalty_y', 'loyalty_archetype',
  'spend_usd', 'tokens_m', 'prompts', 'swears', 'swear_per_100',
  'please_count', 'impatient_count', 'politeness_ratio',
  'night_pct', 'subagents', 'models_tried', 'survival_pct', 'top_provider',
  'created_at', 'updated_at',
];

const STORED_COLUMNS = [
  'year', 'handle', 'source',
  'command_x', 'command_y', 'command_archetype',
  'scale_x', 'scale_y', 'scale_archetype',
  'loyalty_x', 'loyalty_y', 'loyalty_archetype',
  'spend_usd', 'tokens_m', 'prompts', 'swears', 'swear_per_100',
  'please_count', 'impatient_count', 'politeness_ratio',
  'night_pct', 'subagents', 'models_tried', 'survival_pct', 'top_provider',
];

const UPSERT_SQL = (() => {
  const cols = ['id', 'client_hash', ...STORED_COLUMNS, 'created_at', 'updated_at'];
  const placeholders = cols.map((_, i) => `?${i + 1}`).join(', ');
  const updates = [...STORED_COLUMNS, 'updated_at'].map((c) => `${c} = excluded.${c}`).join(', ');
  // `id = excluded.id`: the caller decides whether the public id is kept or rotated (see handleSubmit).
  return `INSERT INTO submissions (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT (client_hash) DO UPDATE SET id = excluded.id, ${updates} RETURNING id`;
})();

/** `WHERE` tail and bind values for a source filter. Only fixed SQL text; the source is bound. */
function sourceFilter(source) {
  if (source === 'all') return { sql: '', args: [] };
  if (source === 'chat') return { sql: " AND source IN ('export', 'memory')", args: [] };
  return { sql: ' AND source = ?2', args: [source] };
}

const cacheKeyUrl = (year, source) => `${CACHE_ORIGIN}/api/matrix?year=${year}&source=${source}`;
const edgeCache = () => globalThis.caches?.default ?? null;
// Fallback in-isolate cache for workers.dev (where caches.default is a no-op). Keyed per DB
// binding via WeakMap so separate test DBs never share state, and checked after caches.default.
const MEM_CACHE_TTL_MS = 20_000;
const MEM_CACHE_MAX = 16;
const memCaches = new WeakMap();
function getMemCache(env) {
  if (!env?.DB || typeof env.DB !== 'object') return null;
  let map = memCaches.get(env.DB);
  if (!map) {
    map = new Map();
    memCaches.set(env.DB, map);
  }
  return map;
}

/** Hand a background promise to the runtime (or let it settle on its own), never failing the request. */
function background(ctx, promise) {
  const p = Promise.resolve(promise).catch(() => {});
  if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(p);
  return p;
}

/** Drop every cached GET /api/matrix variant for `year` after a write. */
function invalidateMatrixCache(ctx, year, env) {
  if (!Number.isInteger(year)) return;
  const map = getMemCache(env);
  if (map) for (const source of MATRIX_SOURCE_FILTERS) map.delete(`${year}:${source}`);
  const cache = edgeCache();
  if (!cache) return;
  background(ctx, Promise.all(MATRIX_SOURCE_FILTERS.map((source) => cache.delete(new Request(cacheKeyUrl(year, source))))));
}

function parseYear(value) {
  if (value === null || value === '') return new Date().getUTCFullYear();
  if (!/^\d{4}$/.test(value)) return null;
  const year = Number(value);
  return year >= 2024 && year <= 2100 ? year : null;
}

async function handleMatrix(request, env, url, ctx) {
  requireDb(env);
  const year = parseYear(url.searchParams.get('year'));
  if (year === null) throw new HttpError(400, 'invalid_year');
  const source = url.searchParams.get('source') || 'all';
  if (!MATRIX_SOURCE_FILTERS.includes(source)) throw new HttpError(400, 'invalid_source');

  const cacheHeaders = { 'Cache-Control': `public, max-age=${MATRIX_CACHE_TTL}` };
  const cache = edgeCache();
  // Keyed only by the normalized (year, source): other query params, headers and origins never
  // split or poison the cache. CORS headers are added per request, never stored.
  const cacheKey = cache ? new Request(cacheKeyUrl(year, source)) : null;
  if (cache) {
    const hit = await cache.match(cacheKey).catch(() => null);
    if (hit && hit.ok) return jsonText(request, env, 200, await hit.text(), { ...cacheHeaders, 'X-Matrix-Cache': 'HIT' });
  }
  const memMap = getMemCache(env);
  const memKey = `${year}:${source}`;
  if (memMap) {
    const entry = memMap.get(memKey);
    if (entry && entry.expires > Date.now()) {
      return jsonText(request, env, 200, entry.text, { ...cacheHeaders, 'X-Matrix-Cache': 'MEM' });
    }
    if (entry) memMap.delete(memKey);
  }

  const filter = sourceFilter(source);
  const limitArg = `?${2 + filter.args.length}`;
  const cols = PUBLIC_COLUMNS.join(', ');
  const where = `WHERE year = ?1${filter.sql}`;
  const boardKeys = Object.keys(LEADERBOARDS);
  const [counts, points, ...boards] = await Promise.all([
    env.DB.prepare('SELECT source, COUNT(*) AS n FROM submissions WHERE year = ?1 GROUP BY source').bind(year).all(),
    env.DB.prepare(`SELECT ${cols} FROM submissions ${where} ORDER BY updated_at DESC LIMIT ${limitArg}`)
      .bind(year, ...filter.args, MAX_POINTS)
      .all(),
    ...boardKeys.map((key) => {
      const b = LEADERBOARDS[key];
      return env.DB.prepare(`SELECT ${cols} FROM submissions ${where} AND ${b.where} ORDER BY ${b.order}, updated_at ASC LIMIT ${limitArg}`)
        .bind(year, ...filter.args, LEADERBOARD_SIZE)
        .all();
    }),
  ]);

  const text = JSON.stringify(
    computeMatrixResponse({
      year,
      source,
      countRows: counts?.results ?? [],
      pointRows: points?.results ?? [],
      boardRows: Object.fromEntries(boardKeys.map((key, i) => [key, boards[i]?.results ?? []])),
    }),
  );
  if (memMap) {
    if (memMap.size >= MEM_CACHE_MAX) memMap.delete(memMap.keys().next().value);
    memMap.set(memKey, { text, expires: Date.now() + MEM_CACHE_TTL_MS });
  }
  if (cache) {
    const stored = new Response(text, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cacheHeaders } });
    background(ctx, cache.put(cacheKey, stored));
  }
  return jsonText(request, env, 200, text, { ...cacheHeaders, 'X-Matrix-Cache': 'MISS' });
}

async function handleSubmit(request, env, ctx) {
  requireOrigin(request, env);
  requireJsonContentType(request);
  requireDb(env);
  const salt = rateLimitSalt(env);
  const now = Date.now();
  await enforceRateLimit(request, env, now, 'post', salt);

  const body = await readJsonBody(request, SUBMIT_MAX_BYTES);
  const result = validateSubmission(body);
  if (!result.ok) throw new HttpError(400, 'invalid_submission', { details: result.errors });

  const { client_id, ...row } = result.value;
  const clientHash = await sha256Hex(client_id);
  const existing = await env.DB.prepare('SELECT id, handle, year FROM submissions WHERE client_hash = ?1').bind(clientHash).first();
  // Keep the public id across updates, except when a named dot goes anonymous: then it gets a
  // fresh id, so snapshots taken while it carried a handle cannot be linked to it by id.
  const goesAnonymous = existing && existing.handle != null && row.handle == null;
  const id = existing && !goesAnonymous ? existing.id : newSubmissionId();
  const stamp = new Date(now).toISOString();
  const saved = await env.DB.prepare(UPSERT_SQL)
    .bind(id, clientHash, ...STORED_COLUMNS.map((c) => row[c] ?? null), stamp, stamp)
    .first();
  invalidateMatrixCache(ctx, row.year, env);
  if (existing && Number(existing.year) !== row.year) invalidateMatrixCache(ctx, Number(existing.year), env);
  return json(request, env, 200, { ok: true, id: saved.id, updated: !!existing });
}

async function handleDelete(request, env, ctx) {
  requireOrigin(request, env);
  requireJsonContentType(request);
  requireDb(env);
  const salt = rateLimitSalt(env);
  await enforceRateLimit(request, env, Date.now(), 'del', salt);

  const body = await readJsonBody(request, DELETE_MAX_BYTES);
  const checked = validateDeleteBody(body);
  if (!checked.ok) throw new HttpError(400, 'invalid_client_id');
  const clientHash = await sha256Hex(checked.client_id);
  const gone = await env.DB.prepare('DELETE FROM submissions WHERE client_hash = ?1 RETURNING year').bind(clientHash).first();
  if (gone) invalidateMatrixCache(ctx, Number(gone.year), env);
  return json(request, env, 200, { ok: true, deleted: !!gone });
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    const origin = request.headers.get('Origin');
    if (origin && !isAllowedOrigin(origin, env)) throw new HttpError(403, 'origin_not_allowed');
    return new Response(null, { status: 204, headers: { ...SECURITY_HEADERS, ...corsHeaders(request, env) } });
  }

  if (pathname === '/api/health') {
    if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', { headers: { Allow: 'GET' } });
    return json(request, env, 200, { ok: true });
  }
  if (pathname === '/api/matrix') {
    if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', { headers: { Allow: 'GET' } });
    return handleMatrix(request, env, url, ctx);
  }
  if (pathname === '/api/submit') {
    if (method === 'POST') return handleSubmit(request, env, ctx);
    if (method === 'DELETE') return handleDelete(request, env, ctx);
    throw new HttpError(405, 'method_not_allowed', { headers: { Allow: 'POST, DELETE, OPTIONS' } });
  }
  throw new HttpError(404, 'not_found');
}

async function fetch(request, env = {}, ctx = undefined) {
  try {
    return await route(request, env, ctx);
  } catch (err) {
    if (err instanceof HttpError) {
      const { headers = {}, ...extra } = err.extra;
      return json(request, env, err.status, { ok: false, error: err.error, ...extra }, headers);
    }
    console.error('matrix worker error', err?.stack || err);
    return json(request, env, 500, { ok: false, error: 'internal_error' });
  }
}

export default { fetch };
