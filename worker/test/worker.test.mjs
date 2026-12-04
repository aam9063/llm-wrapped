// Community Matrix worker tests. Run: node --test worker/test/worker.test.mjs
// The D1 mock is a real in-memory SQLite (node:sqlite) loaded with worker/schema.sql behind a
// D1-shaped API, so every SQL statement the worker sends is actually executed.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

import worker, { rateLimitKey } from '../src/index.js';
import {
  ALLOWED_ARCHETYPES,
  ALLOWED_PROVIDERS,
  ALLOWED_SOURCES,
  ARCHETYPE_QUADRANTS,
  computeMatrixResponse,
  validateDeleteBody,
  validateSubmission,
} from '../src/validate.js';
import { quadrantOf as compassQuadrantOf } from '../../src/compass.mjs';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const ORIGIN = 'https://wrapped.afloresep.com';
const BASE = 'https://matrix.example.workers.dev';

// ----------------------------------------------------------------------------- mock D1

class MockD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(SCHEMA);
    this.statements = [];
  }
  prepare(sql) {
    const self = this;
    const make = (args) => ({
      bind: (...next) => {
        for (const a of next) if (a === undefined) throw new TypeError('D1_TYPE_ERROR: undefined is not a supported bind value');
        return make(next);
      },
      async first(col) {
        self.statements.push({ sql, args });
        const row = self.db.prepare(sql).get(...args);
        if (!row) return null;
        return col ? row[col] : { ...row };
      },
      async all() {
        self.statements.push({ sql, args });
        return { success: true, results: self.db.prepare(sql).all(...args).map((r) => ({ ...r })), meta: {} };
      },
      async run() {
        self.statements.push({ sql, args });
        const info = self.db.prepare(sql).run(...args);
        return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      },
    });
    return make([]);
  }
  rows(sql, ...args) {
    return this.db.prepare(sql).all(...args).map((r) => ({ ...r }));
  }
}

let env;
beforeEach(() => {
  env = { DB: new MockD1(), ALLOWED_ORIGIN: ORIGIN, ALLOW_LOCALHOST: 'false', RATE_LIMIT_SALT: 'test-salt' };
});

// ----------------------------------------------------------------------------- helpers

let ipCounter = 0;
const freshIp = () => `203.0.113.${(ipCounter++ % 250) + 1}`;

function payload(overrides = {}) {
  return {
    year: 2026,
    handle: '@afloresep',
    source: 'cli',
    client_id: 'client_aaaaaaaaaaaaaaaa',
    command: { x: 3.456, y: -2.1, archetype: 'Anxious Senior' },
    scale: { x: -4, y: 6, archetype: 'Compute Goblin' },
    loyalty: { x: 1, y: 1, archetype: 'Hype Shipper' },
    spend_usd: 1234.567,
    tokens_m: 88.12345,
    prompts: 400,
    swears: 40,
    please_count: 30,
    impatient_count: 10,
    night_pct: 22.5,
    subagents: 12,
    models_tried: 7,
    survival_pct: 63,
    top_provider: 'Claude',
    ...overrides,
  };
}

function req(method, path, { body, origin = ORIGIN, ip, contentType = 'application/json', headers = {} } = {}) {
  const h = new Headers(headers);
  if (origin) h.set('Origin', origin);
  if (contentType && body !== undefined) h.set('Content-Type', contentType);
  h.set('CF-Connecting-IP', ip ?? freshIp());
  const init = { method, headers: h };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request(`${BASE}${path}`, init);
}

async function call(method, path, opts = {}) {
  const res = await worker.fetch(req(method, path, opts), env, opts.ctx);
  const text = await res.text();
  return { res, status: res.status, body: text ? JSON.parse(text) : null };
}

const submit = (body, opts = {}) => call('POST', '/api/submit', { body, ...opts });
const matrix = (qs = '') => call('GET', `/api/matrix${qs}`);

function assertSecurityHeaders(res) {
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  assert.match(res.headers.get('Vary') ?? '', /Origin/);
}

// ----------------------------------------------------------------------------- health + routing

describe('health and routing', () => {
  test('GET /api/health returns ok with security headers', async () => {
    const { res, status, body } = await call('GET', '/api/health');
    assert.equal(status, 200);
    assert.deepEqual(body, { ok: true });
    assertSecurityHeaders(res);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  });

  test('unknown routes 404 and wrong methods 405, still with security headers', async () => {
    const nf = await call('GET', '/api/nope');
    assert.equal(nf.status, 404);
    assertSecurityHeaders(nf.res);
    const na = await call('PUT', '/api/submit', { body: {} });
    assert.equal(na.status, 405);
    assertSecurityHeaders(na.res);
    const nm = await call('POST', '/api/matrix', { body: {} });
    assert.equal(nm.status, 405);
  });

  test('missing DB binding yields a clean 500 for data routes', async () => {
    env = { ALLOWED_ORIGIN: ORIGIN };
    const { status, body } = await matrix();
    assert.equal(status, 500);
    assert.equal(body.error, 'storage_unavailable');
  });
});

// ----------------------------------------------------------------------------- submit / update / delete

describe('submit, update and delete', () => {
  test('valid submission is stored with normalized and derived fields', async () => {
    const { status, body, res } = await submit(payload());
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.match(body.id, /^sub_[0-9a-f]{16}$/);
    assert.equal(body.updated, false);
    assert.deepEqual(Object.keys(body).sort(), ['id', 'ok', 'updated'], 'no year-wide COUNT(*) on POST');
    assertSecurityHeaders(res);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);

    const [row] = env.DB.rows('SELECT * FROM submissions');
    assert.equal(row.id, body.id);
    assert.equal(row.handle, '@afloresep');
    assert.equal(row.command_x, 3.46);
    assert.equal(row.spend_usd, 1234.57);
    assert.equal(row.tokens_m, 88.123);
    assert.equal(row.swear_per_100, 10);
    assert.equal(row.politeness_ratio, 3);
    assert.equal(row.created_at, row.updated_at);
    // raw client_id is never stored, only its SHA-256
    assert.match(row.client_hash, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(env.DB.rows('SELECT * FROM submissions')).includes('client_aaaaaaaaaaaaaaaa'));
  });

  test('client-supplied derived values are refused as unknown fields, never stored', async () => {
    const r = await submit(payload({ swear_per_100: 9999, politeness_ratio: 9999 }));
    assert.equal(r.status, 400);
    assert.equal(env.DB.rows('SELECT * FROM submissions').length, 0);
    await submit(payload());
    const [row] = env.DB.rows('SELECT swear_per_100, politeness_ratio FROM submissions');
    assert.deepEqual(row, { swear_per_100: 10, politeness_ratio: 3 }, 'derived server-side');
  });

  test('POST never runs a full-table COUNT(*)', async () => {
    await submit(payload());
    assert.ok(!env.DB.statements.some(({ sql }) => /COUNT\(/i.test(sql)));
  });

  test('handle without @ is normalized; empty handle stores null', async () => {
    await submit(payload({ handle: 'Some_User1' }));
    await submit(payload({ handle: '', client_id: 'client_bbbbbbbbbbbbbbbb' }));
    await submit(payload({ handle: null, client_id: 'client_cccccccccccccccc' }));
    const handles = env.DB.rows('SELECT handle FROM submissions ORDER BY created_at, id').map((r) => r.handle);
    assert.ok(handles.includes('@Some_User1'));
    assert.equal(handles.filter((h) => h === null).length, 2);
  });

  test('same client_id updates in place (idempotent upsert)', async () => {
    const first = await submit(payload());
    const second = await submit(payload({ prompts: 1000, handle: '@renamed', source: 'export' }));
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.body.updated, true);
    const rows = env.DB.rows('SELECT * FROM submissions');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].prompts, 1000);
    assert.equal(rows[0].handle, '@renamed');
    assert.equal(rows[0].source, 'export');
    assert.equal(rows[0].swear_per_100, 4);
  });

  test('different client_ids create separate rows; the Matrix total counts the year', async () => {
    await submit(payload());
    await submit(payload({ client_id: 'client_bbbbbbbbbbbbbbbb' }));
    await submit(payload({ client_id: 'client_cccccccccccccccc', year: 2025 }));
    assert.equal((await matrix('?year=2025')).body.total, 1);
    await submit(payload({ client_id: 'client_dddddddddddddddd' }));
    assert.equal((await matrix('?year=2026')).body.total, 3);
  });

  test('clearing a handle rotates the public id; other updates keep it', async () => {
    const named = await submit(payload());
    const renamed = await submit(payload({ handle: '@other_name' }));
    assert.equal(renamed.body.id, named.body.id, 'handle -> handle keeps the id');
    const anon = await submit(payload({ handle: null }));
    assert.equal(anon.status, 200);
    assert.equal(anon.body.updated, true);
    assert.match(anon.body.id, /^sub_[0-9a-f]{16}$/);
    assert.notEqual(anon.body.id, named.body.id, 'handle -> anonymous gets a fresh id');
    const rows = env.DB.rows('SELECT id, handle FROM submissions');
    assert.deepEqual(rows, [{ id: anon.body.id, handle: null }], 'one row, old id gone');
    const stillAnon = await submit(payload({ handle: '', prompts: 500 }));
    assert.equal(stillAnon.body.id, anon.body.id, 'anonymous -> anonymous keeps the id');
    const named2 = await submit(payload({ handle: '@back' }));
    assert.equal(named2.body.id, anon.body.id, 'anonymous -> handle keeps the id');
    // the old id is not served anywhere any more
    const text = JSON.stringify((await matrix('?year=2026')).body);
    assert.ok(!text.includes(named.body.id));
  });

  test('DELETE /api/submit removes only the caller row', async () => {
    await submit(payload());
    await submit(payload({ client_id: 'client_bbbbbbbbbbbbbbbb' }));
    const del = await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' } });
    assert.equal(del.status, 200);
    assert.deepEqual(del.body, { ok: true, deleted: true });
    assertSecurityHeaders(del.res);
    assert.equal(env.DB.rows('SELECT * FROM submissions').length, 1);

    const again = await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' } });
    assert.deepEqual(again.body, { ok: true, deleted: false });
  });

  test('DELETE accepts only { client_id }: unknown extra keys are refused', async () => {
    await submit(payload());
    const extra = await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa', all: true } });
    assert.equal(extra.status, 400);
    assert.equal(extra.body.error, 'invalid_client_id');
    assert.equal(env.DB.rows('SELECT * FROM submissions').length, 1, 'nothing deleted');
    for (const body of [[], 'x', null, {}, { client_id: 'short' }, { client_id: 'client_aaaaaaaaaaaaaaaa', x: 1 }, Object.assign(Object.create({ x: 1 }), { client_id: 'client_aaaaaaaaaaaaaaaa' })]) {
      assert.equal(validateDeleteBody(body).ok, false, JSON.stringify(body));
    }
    assert.deepEqual(validateDeleteBody({ client_id: 'client_aaaaaaaaaaaaaaaa' }), { ok: true, client_id: 'client_aaaaaaaaaaaaaaaa' });
  });

  test('DELETE rejects bad client_id and oversized bodies', async () => {
    const bad = await call('DELETE', '/api/submit', { body: { client_id: 'short' } });
    assert.equal(bad.status, 400);
    const injection = await call('DELETE', '/api/submit', { body: { client_id: "x' OR '1'='1' --padpadpad" } });
    assert.equal(injection.status, 400);
    const big = await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa', pad: 'x'.repeat(1100) } });
    assert.equal(big.status, 413);
  });

  test('all statements are parameterized (no user data spliced into SQL text)', async () => {
    await submit(payload({ handle: 'Robert_Tables' }));
    await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' } });
    for (const { sql } of env.DB.statements) {
      assert.ok(!sql.includes('Robert_Tables'));
      assert.ok(!sql.includes('client_aaaa'));
      assert.ok(!sql.includes('203.0.113'));
    }
  });
});

// ----------------------------------------------------------------------------- matrix

describe('GET /api/matrix', () => {
  async function seed() {
    const people = [
      { client_id: 'seed_cli_aaaaaaaaaaaa1', source: 'cli', handle: '@potty', prompts: 100, swears: 50, please_count: 1, impatient_count: 9, spend_usd: 10, night_pct: 80, subagents: 0 },
      { client_id: 'seed_cli_aaaaaaaaaaaa2', source: 'cli', handle: '@saint', prompts: 200, swears: 0, please_count: 100, impatient_count: 1, spend_usd: 5000, night_pct: 5, subagents: 300 },
      { client_id: 'seed_exp_aaaaaaaaaaaa3', source: 'export', handle: null, prompts: 50, swears: 10, please_count: 20, impatient_count: 4, spend_usd: 0, night_pct: 40, subagents: 5 },
      { client_id: 'seed_mem_aaaaaaaaaaaa4', source: 'memory', handle: '@tiny', prompts: 5, swears: 5, please_count: 5, impatient_count: 0, spend_usd: 1, night_pct: 100, subagents: 0 },
    ];
    for (const p of people) assert.equal((await submit(payload(p))).status, 200);
    await submit(payload({ client_id: 'seed_old_aaaaaaaaaaaa5', year: 2025 }));
  }

  test('source=all returns every row for the year with counts, points and cache header', async () => {
    await seed();
    const { status, body, res } = await matrix('?year=2026&source=all');
    assert.equal(status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=30');
    assertSecurityHeaders(res);
    assert.equal(body.year, 2026);
    assert.equal(body.source, 'all');
    assert.equal(body.total, 4);
    assert.deepEqual(body.counts_by_source, { cli: 2, export: 1, memory: 1 });
    assert.equal(body.points.length, 4);
    const point = body.points.find((p) => p.handle === '@saint');
    assert.deepEqual(point.command, { x: 3.46, y: -2.1, archetype: 'Anxious Senior' });
    assert.equal(point.top_provider, 'Claude');
  });

  test('source filters cli / export / memory while counts_by_source stays global', async () => {
    await seed();
    for (const [source, n] of [['cli', 2], ['export', 1], ['memory', 1]]) {
      const { body } = await matrix(`?year=2026&source=${source}`);
      assert.equal(body.source, source);
      assert.equal(body.total, n);
      assert.equal(body.points.length, n);
      assert.ok(body.points.every((p) => p.source === source));
      assert.deepEqual(body.counts_by_source, { cli: 2, export: 1, memory: 1 });
    }
    const old = await matrix('?year=2025');
    assert.equal(old.body.total, 1);
  });

  test('leaderboards apply minimums and ordering', async () => {
    await seed();
    const { body } = await matrix('?year=2026');
    const lb = body.leaderboards;
    // @tiny (5 prompts) is excluded from prompt-gated boards
    assert.deepEqual(lb.sweariest.map((e) => e.handle), ['@potty', null]);
    assert.equal(lb.sweariest[0].rank, 1);
    assert.equal(lb.sweariest[0].swear_per_100, 50);
    assert.deepEqual(lb.most_polite.map((e) => e.handle), ['@saint', null, '@potty']);
    assert.deepEqual(lb.biggest_whales.map((e) => e.handle), ['@saint', '@potty', '@tiny']);
    assert.deepEqual(lb.night_owls.map((e) => e.handle), ['@potty', null, '@saint']);
    assert.deepEqual(lb.delegation.map((e) => e.handle), ['@saint', null]);
  });

  test('medians are computed over the selected source', async () => {
    await seed();
    const all = (await matrix('?year=2026')).body.medians;
    assert.equal(all.command_x, 3.46);
    assert.equal(all.scale_y, 6);
    assert.equal(all.spend_usd, 5.5); // [0, 1, 10, 5000]
    assert.equal(all.swear_per_100, 35); // [0, 20, 50, 100]
    assert.equal(all.politeness_ratio, 5); // [0.111, 5, 5, 100]
    const cli = (await matrix('?year=2026&source=cli')).body.medians;
    assert.equal(cli.spend_usd, 2505);
    const empty = (await matrix('?year=2030')).body;
    assert.equal(empty.total, 0);
    assert.equal(empty.medians.spend_usd, null);
    assert.deepEqual(empty.leaderboards.sweariest, []);
  });

  test('never leaks client_hash, client_id, created_at or raw IP data', async () => {
    await seed();
    for (const qs of ['', '?source=cli', '?source=export', '?source=memory']) {
      const { body } = await matrix(qs ? `${qs}&year=2026` : '?year=2026');
      const text = JSON.stringify(body);
      assert.ok(!text.includes('client_hash'));
      assert.ok(!text.includes('client_id'));
      assert.ok(!text.includes('seed_cli_'));
      assert.ok(!text.includes('203.0.113'));
      for (const hash of env.DB.rows('SELECT client_hash FROM submissions')) assert.ok(!text.includes(hash.client_hash));
    }
  });

  test('rejects invalid year and source query params', async () => {
    assert.equal((await matrix('?year=abc')).status, 400);
    assert.equal((await matrix('?year=1999')).status, 400);
    assert.equal((await matrix('?source=evil')).status, 400);
    assert.equal((await matrix('?source=<script>')).status, 400);
  });

  test('source=chat covers export + memory; export and memory still work alone', async () => {
    await seed();
    const chat = (await matrix('?year=2026&source=chat')).body;
    assert.equal(chat.source, 'chat');
    assert.equal(chat.total, 2);
    assert.deepEqual(chat.points.map((p) => p.source).sort(), ['export', 'memory']);
    assert.deepEqual(chat.counts_by_source, { cli: 2, export: 1, memory: 1 });
    assert.ok(Object.values(chat.leaderboards).flat().every((e) => e.source !== 'cli'));
    assert.deepEqual(chat.leaderboards.biggest_whales.map((e) => e.handle), ['@tiny']);
    assert.equal(chat.sampled, false);
  });

  test('computeMatrixResponse: totals from counts, points capped at 2500, sampled flag, ranked boards', () => {
    const mk = (i, source = 'cli') => ({
      id: `sub_${i}`, client_hash: `h${i}`, year: 2026, handle: null, source,
      command_x: 0, command_y: 0, command_archetype: 'Backseat Driver',
      scale_x: 0, scale_y: 0, scale_archetype: 'MRR Demon',
      loyalty_x: 0, loyalty_y: 0, loyalty_archetype: 'Hype Shipper',
      spend_usd: i, tokens_m: 1, prompts: 30, swears: 1, swear_per_100: 3.33, please_count: 1,
      impatient_count: 1, politeness_ratio: 1, night_pct: 1, subagents: 1, models_tried: 1,
      survival_pct: 50, top_provider: 'Codex', created_at: 'x', updated_at: 'y',
    });
    const pointRows = Array.from({ length: 2600 }, (_, i) => mk(2599 - i));
    const out = computeMatrixResponse({
      year: 2026, source: 'all',
      countRows: [{ source: 'cli', n: 2600 }, { source: 'export', n: 10 }, { source: 'memory', n: 5 }, { source: 'evil', n: 99 }],
      pointRows,
      boardRows: { biggest_whales: Array.from({ length: 12 }, (_, i) => mk(5000 - i)) },
    });
    assert.equal(out.total, 2615);
    assert.deepEqual(out.counts_by_source, { cli: 2600, export: 10, memory: 5 });
    assert.equal(out.points.length, 2500);
    assert.equal(out.points[0].id, 'sub_2599');
    assert.equal(out.sampled, true);
    assert.equal(out.leaderboards.biggest_whales.length, 10);
    assert.deepEqual(out.leaderboards.biggest_whales.slice(0, 2).map((e) => [e.rank, e.spend_usd]), [[1, 5000], [2, 4999]]);
    assert.deepEqual(out.leaderboards.sweariest, []);
    assert.ok(!JSON.stringify(out).includes('client_hash'));
    assert.equal(computeMatrixResponse({ year: 2026, source: 'chat', countRows: [{ source: 'export', n: 3 }, { source: 'memory', n: 4 }] }).total, 7);
    assert.equal(computeMatrixResponse({ year: 2026, source: 'cli', countRows: [{ source: 'cli', n: 1 }], pointRows: [mk(1)] }).sampled, false);
  });

  test('reads are bounded in SQL: 2,500 latest dots, LIMIT 10 boards over the full population', async () => {
    // 2,600 rows straight into SQLite. The OLDEST row is the biggest whale and the sweariest.
    const ins = env.DB.db.prepare(`INSERT INTO submissions (id, client_hash, year, handle, source, command_x, command_y, command_archetype,
      scale_x, scale_y, scale_archetype, loyalty_x, loyalty_y, loyalty_archetype, spend_usd, tokens_m, prompts, swears, swear_per_100,
      please_count, impatient_count, politeness_ratio, night_pct, subagents, models_tried, survival_pct, top_provider, created_at, updated_at)
      VALUES (?, ?, 2026, ?, 'cli', 1, 1, 'Backseat Driver', 1, 1, 'MRR Demon', 1, 1, 'Hype Shipper', ?, 1, 100, ?, ?, 1, 1, 1, 10, 1, 1, 50, 'Claude', ?, ?)`);
    env.DB.db.exec('BEGIN');
    for (let i = 0; i < 2600; i++) {
      const stamp = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
      const oldest = i === 0;
      ins.run(`sub_${String(i).padStart(16, '0')}`, `h${i}`, oldest ? '@old_whale' : null, oldest ? 99999 : i, oldest ? 400 : 1, oldest ? 400 : 1, stamp, stamp);
    }
    env.DB.db.exec('COMMIT');
    env.DB.statements.length = 0;
    const { body } = await matrix('?year=2026');
    assert.equal(body.total, 2600);
    assert.equal(body.points.length, 2500);
    assert.equal(body.sampled, true);
    assert.ok(!body.points.some((p) => p.handle === '@old_whale'), 'the oldest dot is past the scatter cap');
    assert.equal(body.leaderboards.biggest_whales[0].handle, '@old_whale', 'but it still tops the whale board');
    assert.equal(body.leaderboards.sweariest[0].handle, '@old_whale');
    assert.equal(body.leaderboards.biggest_whales.length, 10);
    // every read is an aggregate or a LIMITed query; nothing pulls the whole year
    const reads = env.DB.statements.filter(({ sql }) => /FROM submissions/.test(sql));
    assert.equal(reads.length, 7, 'counts + points + 5 boards');
    for (const { sql, args } of reads) {
      if (/GROUP BY source/.test(sql)) continue;
      assert.match(sql, /LIMIT \?\d/, sql);
      assert.ok(args.at(-1) <= 2500, `bound limit ${args.at(-1)}`);
    }
    assert.equal(reads.filter(({ args }) => args.at(-1) === 10).length, 5);
  });
});

// ----------------------------------------------------------------------------- edge cache

describe('edge cache (caches.default)', () => {
  let store, puts, deletes, waits, hadCaches;
  beforeEach(() => {
    store = new Map();
    puts = 0;
    deletes = [];
    waits = [];
    hadCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
    const keyOf = (k) => (typeof k === 'string' ? k : k.url);
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        default: {
          async match(k) { const hit = store.get(keyOf(k)); return hit ? hit.clone() : undefined; },
          async put(k, res) { puts++; store.set(keyOf(k), res.clone()); },
          async delete(k) { deletes.push(keyOf(k)); return store.delete(keyOf(k)); },
        },
      },
    });
  });
  const restore = () => {
    if (hadCaches) Object.defineProperty(globalThis, 'caches', hadCaches);
    else delete globalThis.caches;
  };
  const ctx = () => ({ waitUntil: (p) => waits.push(p) });

  test('a miss is stored under the normalized key, a hit skips D1 entirely', async () => {
    try {
      await submit(payload());
      const first = await call('GET', '/api/matrix?year=2026&source=all', { ctx: ctx() });
      assert.equal(first.status, 200);
      assert.equal(first.res.headers.get('X-Matrix-Cache'), 'MISS');
      await Promise.all(waits);
      assert.deepEqual([...store.keys()], ['https://matrix.cache/api/matrix?year=2026&source=all']);
      assert.equal(store.get('https://matrix.cache/api/matrix?year=2026&source=all').headers.get('Cache-Control'), 'public, max-age=30');
      assert.equal(store.get('https://matrix.cache/api/matrix?year=2026&source=all').headers.get('Access-Control-Allow-Origin'), null, 'CORS is never cached');

      env.DB.statements.length = 0;
      // extra params and a foreign origin map onto the same key and cannot poison it
      const hit = await worker.fetch(req('GET', '/api/matrix?source=all&year=2026&junk=1', { origin: 'https://evil.example' }), env, ctx());
      assert.equal(hit.status, 200);
      assert.equal(hit.headers.get('X-Matrix-Cache'), 'HIT');
      assert.equal(hit.headers.get('Cache-Control'), 'public, max-age=30');
      assert.equal(hit.headers.get('Access-Control-Allow-Origin'), null);
      assertSecurityHeaders(hit);
      assert.deepEqual(await hit.json(), first.body);
      assert.equal(env.DB.statements.length, 0, 'no D1 reads on a hit');
      const own = await call('GET', '/api/matrix?year=2026&source=all');
      assert.equal(own.res.headers.get('Access-Control-Allow-Origin'), ORIGIN, 'CORS added per request on hits');
      assert.equal(puts, 1);
    } finally {
      restore();
    }
  });

  test('errors are never cached; each source has its own entry', async () => {
    try {
      assert.equal((await matrix('?year=1999')).status, 400);
      assert.equal(store.size, 0);
      await call('GET', '/api/matrix?year=2026&source=cli', { ctx: ctx() });
      await call('GET', '/api/matrix?year=2026&source=chat', { ctx: ctx() });
      await Promise.all(waits);
      assert.deepEqual([...store.keys()].sort(), ['https://matrix.cache/api/matrix?year=2026&source=chat', 'https://matrix.cache/api/matrix?year=2026&source=cli']);
    } finally {
      restore();
    }
  });

  test('POST and DELETE drop every cached variant for that year via waitUntil', async () => {
    try {
      await call('GET', '/api/matrix?year=2026&source=all', { ctx: ctx() });
      await Promise.all(waits);
      assert.equal(store.size, 1);
      waits = [];
      const posted = await submit(payload(), { ctx: ctx() });
      assert.equal(posted.status, 200);
      assert.ok(waits.length >= 1, 'invalidation handed to ctx.waitUntil');
      await Promise.all(waits);
      assert.equal(store.size, 0);
      for (const s of ['all', 'cli', 'export', 'memory', 'chat']) assert.ok(deletes.includes(`https://matrix.cache/api/matrix?year=2026&source=${s}`), s);
      const fresh = await call('GET', '/api/matrix?year=2026&source=all', { ctx: ctx() });
      assert.equal(fresh.body.total, 1, 'the next read sees the new dot');
      await Promise.all(waits);
      deletes = [];
      waits = [];
      await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' }, ctx: ctx() });
      await Promise.all(waits);
      assert.ok(deletes.includes('https://matrix.cache/api/matrix?year=2026&source=all'));
      assert.equal(store.size, 0);
    } finally {
      restore();
    }
  });

  test('works without caches or ctx (Node, tests, workers.dev)', async () => {
    restore();
    await submit(payload());
    const { status, res } = await matrix('?year=2026');
    assert.equal(status, 200);
    assert.equal(res.headers.get('X-Matrix-Cache'), 'MISS');
  });
});

// ----------------------------------------------------------------------------- validation

describe('validation', () => {
  const rejects = async (overrides, label) => {
    const { status, body } = await submit(payload(overrides));
    assert.equal(status, 400, `${label} should be rejected`);
    assert.equal(body.error, 'invalid_submission');
    assert.ok(Array.isArray(body.details) && body.details.length > 0);
    assert.equal(env.DB.rows('SELECT * FROM submissions').length, 0, `${label} must not be stored`);
  };

  test('allowlists match src/compass.mjs quadrant names', async () => {
    const src = readFileSync(new URL('../../src/compass.mjs', import.meta.url), 'utf8');
    for (const [wire, key] of [['command', 'command'], ['scale', 'vibe'], ['loyalty', 'stack']]) {
      const block = src.match(new RegExp(`\\n  ${key}: \\{[\\s\\S]*?quadrants: \\{([^}]*)\\}`))[1];
      const names = [...block.matchAll(/'[a-z-]+': '([^']+)'/g)].map((m) => m[1]);
      assert.deepEqual([...ALLOWED_ARCHETYPES[wire]].sort(), names.sort(), wire);
      // quadrant by quadrant, not just the same set of names
      const byQuadrant = Object.fromEntries([...block.matchAll(/'([a-z-]+)': '([^']+)'/g)].map((m) => [m[1], m[2]]));
      assert.deepEqual({ ...ARCHETYPE_QUADRANTS[wire] }, byQuadrant, `${wire} quadrants`);
    }
    assert.deepEqual([...ALLOWED_SOURCES], ['cli', 'export', 'memory']);
    assert.deepEqual([...ALLOWED_PROVIDERS], ['Claude', 'Codex', 'Antigravity', 'OpenCode', 'Gemini', 'Grok', 'Pi', 'ChatGPT', 'Other']);
  });

  test('rejects XSS and malformed handles', async () => {
    for (const handle of ['<script>alert(1)</script>', '@a"onmouseover="x', 'a b', 'bad\u0000name', 'tab\tname', '@' + 'a'.repeat(31), 'émoji', '@@double', 42, ['x'], { a: 1 }, 'admin']) {
      await rejects({ handle }, `handle ${JSON.stringify(handle)}`);
    }
  });

  test('accepts a 30-char handle', () => {
    const r = validateSubmission(payload({ handle: 'a'.repeat(30) }));
    assert.equal(r.ok, true);
    assert.equal(r.value.handle, '@' + 'a'.repeat(30));
  });

  test('rejects unknown archetypes, including ones from another compass', async () => {
    await rejects({ command: { x: 1, y: 1, archetype: 'Overlord' } }, 'unknown archetype');
    await rejects({ scale: { x: 1, y: 1, archetype: 'Anxious Senior' } }, 'cross-compass archetype');
    await rejects({ loyalty: { x: 1, y: 1, archetype: '<img src=x onerror=alert(1)>' } }, 'xss archetype');
    await rejects({ command: null }, 'missing compass');
    await rejects({ loyalty: [1, 2] }, 'array compass');
  });

  test('archetypes are derived from (x, y) with the exact quadrant rule of src/compass.mjs', async () => {
    // a known name from the wrong quadrant is overwritten by the right one
    const r = await submit(payload({ command: { x: -3, y: 4, archetype: 'Anxious Senior' }, scale: { x: 0, y: 0 }, loyalty: { x: 5, y: -0.001 } }));
    assert.equal(r.status, 200);
    const [row] = env.DB.rows('SELECT command_archetype, scale_archetype, loyalty_archetype, loyalty_y FROM submissions');
    assert.equal(row.command_archetype, 'Hands-Off Boss', 'top-left, whatever the client said');
    assert.equal(row.scale_archetype, 'MRR Demon', '(0, 0) is top-right, as in compass.mjs');
    assert.equal(row.loyalty_y, 0, 'rounded to 0 first');
    assert.equal(row.loyalty_archetype, 'Hype Shipper', 'derived from the stored (rounded) coordinates');
    // parity with compass.mjs on a grid of points, including the axes
    const values = [-10, -5.5, -0.01, 0, 0.01, 3, 10];
    for (const x of values) for (const y of values) {
      const v = validateSubmission(payload({ command: { x, y }, scale: { x, y }, loyalty: { x, y } }));
      assert.ok(v.ok, `${x},${y}`);
      const q = compassQuadrantOf(v.value.command_x, v.value.command_y);
      assert.equal(v.value.command_archetype, ARCHETYPE_QUADRANTS.command[q]);
      assert.equal(v.value.scale_archetype, ARCHETYPE_QUADRANTS.scale[q]);
      assert.equal(v.value.loyalty_archetype, ARCHETYPE_QUADRANTS.loyalty[q]);
    }
  });

  test('rejects unknown extra keys on the body and on each compass', async () => {
    await rejects({ is_admin: true }, 'unknown top-level key');
    await rejects({ id: 'sub_0000000000000000' }, 'client-chosen id');
    await rejects({ created_at: '2020-01-01' }, 'client-chosen timestamp');
    await rejects({ command: { x: 1, y: 1, archetype: 'Backseat Driver', label: 'x' } }, 'unknown compass key');
    await rejects({ scale: { x: 1, y: 1, z: 2 } }, 'unknown compass key without archetype');
    const v = validateSubmission(payload({ a: 1, b: 2 }));
    assert.equal(v.ok, false);
    assert.match(v.errors.join(' '), /unknown field\(s\): a, b/);
  });

  test('rejects out-of-range and non-numeric coordinates', async () => {
    await rejects({ command: { x: 11, y: 0, archetype: 'Anxious Senior' } }, 'x > 10');
    await rejects({ scale: { x: 0, y: -10.5, archetype: 'Compute Goblin' } }, 'y < -10');
    await rejects({ loyalty: { x: '1', y: 0, archetype: 'Purist' } }, 'string x');
  });

  test('rejects unknown providers and sources', async () => {
    await rejects({ top_provider: 'Skynet' }, 'unknown provider');
    await rejects({ top_provider: '<b>Claude</b>' }, 'html provider');
    await rejects({ source: 'api' }, 'unknown source');
    await rejects({ source: undefined }, 'missing source');
  });

  test('rejects NaN, Infinity, negative, fractional and huge values', async () => {
    // NaN/Infinity cannot be expressed in JSON, so check them through validateSubmission directly.
    for (const field of ['spend_usd', 'tokens_m', 'night_pct', 'survival_pct', 'prompts']) {
      for (const bad of [NaN, Infinity, -Infinity]) {
        assert.equal(validateSubmission(payload({ [field]: bad })).ok, false, `${field}=${bad}`);
      }
    }
    const cases = [
      ['spend_usd', -1], ['spend_usd', 500001], ['spend_usd', '12'],
      ['tokens_m', -0.5], ['tokens_m', 1e9],
      ['prompts', -1], ['prompts', 2000001], ['prompts', 1.5],
      ['swears', -1], ['swears', 2.5], ['swears', 2001], // > prompts*5 (400*5)
      ['please_count', 801], ['impatient_count', 801], // > prompts*2
      ['night_pct', 101], ['night_pct', -1],
      ['subagents', 500001], ['subagents', -3],
      ['models_tried', 201], ['models_tried', 1.2],
      ['survival_pct', 100.1],
      ['year', 2023], ['year', 2101], ['year', 2026.5], ['year', '2026'],
    ];
    for (const [field, value] of cases) await rejects({ [field]: value }, `${field}=${value}`);
  });

  test('ratio caps have a floor of 50 for small prompt counts', () => {
    assert.equal(validateSubmission(payload({ prompts: 3, swears: 50, please_count: 50, impatient_count: 50 })).ok, true);
    assert.equal(validateSubmission(payload({ prompts: 3, swears: 51 })).ok, false);
  });

  test('rejects empty submissions but allows token-only ones', () => {
    assert.equal(validateSubmission(payload({ prompts: 0, tokens_m: 0, swears: 0, please_count: 0, impatient_count: 0 })).ok, false);
    const tokenOnly = validateSubmission(payload({ prompts: 0, tokens_m: 2, swears: 0, please_count: 0, impatient_count: 0 }));
    assert.equal(tokenOnly.ok, true);
    assert.equal(tokenOnly.value.swear_per_100, 0);
    assert.equal(tokenOnly.value.politeness_ratio, 0);
  });

  test('rejects bad client_id', async () => {
    for (const client_id of [undefined, 'short', 'x'.repeat(65), 'has spaces in it ok', 'semi;colon;semicolon', 12345678901234567]) {
      await rejects({ client_id }, `client_id ${client_id}`);
    }
  });

  test('rejects non-object payloads and invalid JSON cleanly', async () => {
    for (const body of ['[]', '"str"', '42', 'null', 'true']) {
      const { status, body: out } = await submit(body);
      assert.equal(status, 400, body);
      assert.equal(out.ok, false);
    }
    const garbage = await submit('{not json');
    assert.equal(garbage.status, 400);
    assert.equal(garbage.body.error, 'invalid_json');
    const empty = await submit('');
    assert.equal(empty.status, 400);
    assert.equal(validateSubmission(null).ok, false);
    assert.equal(validateSubmission(Object.create(null)).ok, false);
  });

  test('requires application/json content type', async () => {
    const plain = await submit(payload(), { contentType: 'text/plain' });
    assert.equal(plain.status, 415);
    const form = await submit('a=1', { contentType: 'application/x-www-form-urlencoded' });
    assert.equal(form.status, 415);
    const charset = await submit(payload(), { contentType: 'application/json; charset=utf-8' });
    assert.equal(charset.status, 200);
  });

  test('rejects bodies over 4096 bytes, measured from the stream', async () => {
    const big = JSON.stringify(payload({ padding: 'x'.repeat(5000) }));
    // 1) declared Content-Length
    const declared = await submit(big, { headers: { 'Content-Length': String(big.length) } });
    assert.equal(declared.status, 413);
    // 2) no Content-Length, chunked stream
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < 6; i++) c.enqueue(encoder.encode('x'.repeat(1000)));
        c.close();
      },
    });
    const h = new Headers({ Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': freshIp() });
    const streamed = await worker.fetch(new Request(`${BASE}/api/submit`, { method: 'POST', headers: h, body: stream, duplex: 'half' }), env);
    assert.equal(streamed.status, 413);
    assertSecurityHeaders(streamed);
    // 3) lying Content-Length (claims small, sends big)
    const liar = await submit(big, { headers: { 'Content-Length': '10' } });
    assert.equal(liar.status, 413);
    assert.equal(env.DB.rows('SELECT * FROM submissions').length, 0);
  });

  test('accepts a body just under the cap', async () => {
    const base = JSON.stringify(payload());
    const body = base + ' '.repeat(4096 - base.length); // JSON allows trailing whitespace

    assert.equal(Buffer.byteLength(body), 4096);
    assert.equal((await submit(body)).status, 200);
  });
});

// ----------------------------------------------------------------------------- CORS + origin

describe('CORS and origin enforcement', () => {
  test('POST and DELETE from evil, missing or null origins are rejected with 403', async () => {
    for (const origin of ['https://evil.example', 'https://wrapped.afloresep.com.evil.example', 'http://wrapped.afloresep.com', 'null', '' /* no Origin header */, 'http://localhost:5173']) {
      const post = await submit(payload(), { origin });
      assert.equal(post.status, 403, `POST ${origin}`);
      assert.equal(post.res.headers.get('Access-Control-Allow-Origin'), null);
      assertSecurityHeaders(post.res);
      const del = await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' }, origin });
      assert.equal(del.status, 403, `DELETE ${origin}`);
    }
    assert.equal(env.DB.rows('SELECT * FROM submissions').length, 0);
  });

  test('GET from a foreign origin works but gets no ACAO header (never *)', async () => {
    const res = await worker.fetch(req('GET', '/api/matrix?year=2026', { origin: 'https://evil.example' }), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
    const ok = await worker.fetch(req('GET', '/api/matrix?year=2026'), env);
    assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.notEqual(ok.headers.get('Access-Control-Allow-Origin'), '*');
  });

  test('preflight echoes only the allowed origin', async () => {
    const good = await worker.fetch(req('OPTIONS', '/api/submit', { headers: { 'Access-Control-Request-Method': 'POST' } }), env);
    assert.equal(good.status, 204);
    assert.equal(good.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.match(good.headers.get('Access-Control-Allow-Methods'), /POST/);
    assert.match(good.headers.get('Access-Control-Allow-Methods'), /DELETE/);
    assert.match(good.headers.get('Access-Control-Allow-Headers'), /Content-Type/i);
    assertSecurityHeaders(good);
    const evil = await worker.fetch(req('OPTIONS', '/api/submit', { origin: 'https://evil.example' }), env);
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get('Access-Control-Allow-Origin'), null);
  });

  test('localhost is allowed only when ALLOW_LOCALHOST is "true"', async () => {
    env.ALLOW_LOCALHOST = 'true';
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:8787', 'http://localhost']) {
      const r = await submit(payload({ client_id: `local_${origin.length}_aaaaaaaaaaaa` }), { origin });
      assert.equal(r.status, 200, origin);
      assert.equal(r.res.headers.get('Access-Control-Allow-Origin'), origin);
    }
    for (const origin of ['https://localhost:5173', 'http://localhost.evil.com', 'http://127.0.0.1.evil.com', 'http://localhost:5173/x']) {
      assert.equal((await submit(payload(), { origin })).status, 403, origin);
    }
  });

  test('ALLOWED_ORIGIN falls back to the production origin when unset', async () => {
    delete env.ALLOWED_ORIGIN;
    assert.equal((await submit(payload())).status, 200);
    assert.equal((await submit(payload(), { origin: 'https://other.example' })).status, 403);
  });
});

// ----------------------------------------------------------------------------- rate limiting

describe('rate limiting', () => {
  test('429 after 15 POSTs per hour from the same IP, other IPs unaffected', async () => {
    const ip = '198.51.100.7';
    for (let i = 0; i < 15; i++) {
      const r = await submit(payload(), { ip });
      assert.equal(r.status, 200, `request ${i + 1}`);
    }
    const limited = await submit(payload(), { ip });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error, 'rate_limited');
    assert.ok(Number(limited.res.headers.get('Retry-After')) > 0);
    assertSecurityHeaders(limited.res);
    // another IP is fine
    assert.equal((await submit(payload(), { ip: '198.51.100.8' })).status, 200);
  });

  test('DELETE has its own, larger budget: a POST flood never blocks removing your dot', async () => {
    const ip = '198.51.100.70';
    for (let i = 0; i < 15; i++) await submit(payload(), { ip });
    assert.equal((await submit(payload(), { ip })).status, 429);
    const del = await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' }, ip });
    assert.equal(del.status, 200);
    assert.deepEqual(del.body, { ok: true, deleted: true });
    for (let i = 1; i < 30; i++) assert.equal((await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' }, ip })).status, 200, `delete ${i + 1}`);
    assert.equal((await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' }, ip })).status, 429, 'the 31st DELETE');
    const rows = env.DB.rows('SELECT ip_hash, hits FROM rate_limits ORDER BY ip_hash');
    assert.deepEqual(rows.map((r) => [r.ip_hash.split(':')[0], r.hits]), [['del', 30], ['post', 15]]);
  });

  test('a saturated counter answers 429 from one read, without writing to D1', async () => {
    const ip = '198.51.100.71';
    for (let i = 0; i < 15; i++) await submit(payload(), { ip });
    env.DB.statements.length = 0;
    for (let i = 0; i < 5; i++) assert.equal((await submit(payload(), { ip })).status, 429);
    assert.equal(env.DB.statements.length, 5, 'one statement per rejected request');
    for (const { sql } of env.DB.statements) assert.match(sql, /^SELECT hits FROM rate_limits/);
    assert.equal(env.DB.rows('SELECT hits FROM rate_limits')[0].hits, 15, 'never counts past the limit');
  });

  test('a lost race (read says under, row already saturated) still refuses without counting past the limit', async () => {
    const ip = '198.51.100.72';
    for (let i = 0; i < 15; i++) await submit(payload(), { ip });
    // make the pre-check read stale, as if another request saturated the row right after it
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      const stmt = prepare(sql);
      if (!sql.startsWith('SELECT hits FROM rate_limits')) return stmt;
      return { bind: (...a) => ({ ...stmt.bind(...a), first: async () => ({ hits: 0 }) }) };
    };
    const r = await submit(payload(), { ip });
    assert.equal(r.status, 429);
    assert.equal(env.DB.rows('SELECT hits FROM rate_limits')[0].hits, 15);
  });

  test('invalid requests still consume the budget', async () => {
    const ip = '198.51.100.9';
    for (let i = 0; i < 15; i++) assert.equal((await submit(payload({ top_provider: 'nope' }), { ip })).status, 400);
    assert.equal((await submit(payload(), { ip })).status, 429);
  });

  test('raw IPs are never stored; digests are salted and scoped to the hour bucket', async () => {
    const ip = '198.51.100.10';
    const realNow = Date.now;
    const t0 = Date.UTC(2026, 5, 1, 10, 30);
    const rows = [];
    try {
      Date.now = () => t0;
      await submit(payload(), { ip });
      rows.push(...env.DB.rows('SELECT * FROM rate_limits'));
      Date.now = () => t0 + 3_600_000; // the next hour (its first write sweeps the old bucket)
      await submit(payload(), { ip });
      rows.push(...env.DB.rows('SELECT * FROM rate_limits'));
    } finally {
      Date.now = realNow;
    }
    assert.equal(rows.length, 2);
    for (const r of rows) assert.match(r.ip_hash, /^post:[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(rows).includes(ip));
    const bucket = Math.floor(t0 / 3_600_000);
    assert.equal(rows[0].ip_hash, `post:${createHashHex(`test-salt:${bucket}:${ip}`)}`);
    assert.equal(rows[0].ip_hash, await rateLimitKey('test-salt', 'post', bucket, ip));
    assert.notEqual(rows[0].ip_hash.slice(5), rows[1].ip_hash.slice(5), 'the same IP cannot be linked across hours');
    assert.notEqual(rows[0].ip_hash.slice(5), createHashHex(ip), 'not an unsalted hash');
    assert.notEqual(rows[0].ip_hash.slice(5), createHashHex(`test-salt:${ip}`), 'not an hour-independent hash');
  });

  test('without RATE_LIMIT_SALT, production write routes fail closed with 503', async () => {
    delete env.RATE_LIMIT_SALT;
    const post = await submit(payload());
    assert.equal(post.status, 503);
    assert.deepEqual(post.body, { ok: false, error: 'server_misconfigured' });
    assertSecurityHeaders(post.res);
    const del = await call('DELETE', '/api/submit', { body: { client_id: 'client_aaaaaaaaaaaaaaaa' } });
    assert.equal(del.status, 503);
    assert.equal(env.DB.rows('SELECT * FROM rate_limits').length + env.DB.rows('SELECT * FROM submissions').length, 0, 'nothing written');
    assert.equal((await matrix('?year=2026')).status, 200, 'reads keep working');
    // local development may fall back to the public salt
    env.ALLOW_LOCALHOST = 'true';
    assert.equal((await submit(payload())).status, 200);
  });

  test('expired buckets are swept opportunistically, at most 100 rows per sweep', async () => {
    const current = Math.floor(Date.now() / 3_600_000);
    const ins = env.DB.db.prepare('INSERT INTO rate_limits (ip_hash, bucket, hits) VALUES (?, ?, ?)');
    for (let i = 0; i < 150; i++) ins.run(`post:old${i}`, current - 1 - (i % 7), 3);
    await submit(payload(), { ip: '198.51.100.11' }); // a new bucket triggers a sweep
    assert.equal(env.DB.rows('SELECT * FROM rate_limits WHERE bucket < ?', current).length, 50, '100 swept, 50 left');
    await submit(payload(), { ip: '198.51.100.12' });
    assert.equal(env.DB.rows('SELECT * FROM rate_limits WHERE bucket < ?', current).length, 0);
    assert.ok(env.DB.rows('SELECT bucket FROM rate_limits').every((r) => r.bucket >= current));
  });
});

function createHashHex(s) {
  return createHash('sha256').update(s).digest('hex');
}
