// Codex CLI adapter: ~/.codex/sessions/**/*.jsonl, ~/.codex/archived_sessions/**/*.jsonl and
// ~/.codex/history.jsonl. Usage is deduplicated by response_id across files.
import { basename, join } from 'node:path';
import { forEachLineHead } from '../fsguard.mjs';
import { runInWorker } from '../parallel.mjs';
import { parseIso, normModel, localDay } from '../util.mjs';

const HEAD = 240;
const WANTED = ['"token_count"', '"token_usage_record"', '"turn_context"', '"session_meta"', '"user_message"'];
/** Below this much session data a single thread is faster than starting workers. */
const PARALLEL_MIN_BYTES = 64 * 1024 * 1024;
const MAX_WORKERS = 4;

/**
 * Per-response usage of one session file. Prefers `token_usage_record` lines (one per API response,
 * keyed by response_id); files from older CLIs only have `token_count` events, for which
 * `last_token_usage` is used and events with an unchanged cumulative total are skipped.
 */
export function parseCodexSession(buf) {
  const tur = [];
  const tc = [];
  const prompts = [];
  const seen = new Set();
  let meta = null;
  let model = null;
  let prevTotal = 'null';

  forEachLineHead(buf, HEAD, (head, start, end) => {
    // the record type sits at the start of the line: skip the (often huge) other lines undecoded
    if (!WANTED.some((w) => head.includes(w))) return;
    let o;
    try {
      o = JSON.parse(buf.toString('utf8', start, end));
    } catch {
      return;
    }
    const t = o.type;
    const p = o.payload && typeof o.payload === 'object' ? o.payload : {};
    if (t === 'session_meta') {
      meta ??= p;
    } else if (t === 'turn_context') {
      model = p.model || model;
    } else if (t === 'token_usage_record') {
      const rid = p.response_id;
      if (seen.has(rid)) return;
      seen.add(rid);
      tur.push({ ts: parseIso(o.timestamp), model, u: p.usage || {}, rid });
    } else if (t === 'event_msg' && p.type === 'token_count') {
      const info = p.info;
      if (!info) return;
      const last = info.last_token_usage;
      const tot = JSON.stringify(info.total_token_usage ?? null);
      if (!last || tot === prevTotal) return;
      prevTotal = tot;
      tc.push({ ts: parseIso(o.timestamp), model, u: last, rid: null });
    } else if (t === 'event_msg' && p.type === 'user_message') {
      if (typeof p.message === 'string') prompts.push({ ts: parseIso(o.timestamp), text: p.message });
    }
  });
  return { recs: tur.length ? tur : tc, meta, prompts };
}

/** Read one session file and keep only what falls inside the period (plain data: worker-safe). */
export function parseCodexFile(guard, path, period) {
  const buf = guard.readFile(path, 'codex');
  if (!buf) return null;
  const { recs, meta: m, prompts } = parseCodexSession(buf);
  const meta = m ?? {};
  const isT3 = String(meta.originator ?? 'unknown').toLowerCase().includes('t3');
  const isSub = meta.source != null && typeof meta.source !== 'string';
  return {
    sid: meta.id || basename(path),
    isT3,
    isSub,
    cwd: typeof meta.cwd === 'string' ? meta.cwd : null,
    recs: recs
      .filter((r) => period.has(r.ts))
      .map(({ ts, model, u, rid }) => ({
        ts,
        model: model || 'unknown',
        rid: rid ?? null,
        iAll: u.input_tokens || 0,
        cr: u.cached_input_tokens || 0,
        cw: u.cache_write_input_tokens || 0,
        out: u.output_tokens || 0,
        reasoning: u.reasoning_output_tokens || 0,
      })),
    // prompts typed by a human: T3-driven and sub-agent sessions are covered elsewhere / not human
    prompts: isT3 || isSub ? [] : prompts.filter((p) => period.has(p.ts)),
  };
}

async function parseAll(guard, files, period, parallel) {
  const sizes = files.map((f) => guard.size(f) ?? 0);
  const totalBytes = sizes.reduce((a, b) => a + b, 0);
  if (parallel && files.length >= 8 && totalBytes >= PARALLEL_MIN_BYTES) {
    // balance shards by size: biggest files first, each to the lightest shard
    const n = Math.min(MAX_WORKERS, files.length);
    const shards = Array.from({ length: n }, () => ({ idx: [], bytes: 0 }));
    for (const i of files.map((_, i) => i).sort((a, b) => sizes[b] - sizes[a])) {
      const s = shards.reduce((a, b) => (b.bytes < a.bytes ? b : a));
      s.idx.push(i);
      s.bytes += sizes[i];
    }
    try {
      const outs = await Promise.all(
        shards.map((s) =>
          runInWorker('codex-files', { home: guard.home, year: period.year, until: period.endMs, files: s.idx.map((i) => files[i]) }),
        ),
      );
      const parsed = new Array(files.length);
      outs.forEach((o, k) => {
        guard.absorb(o.audit);
        shards[k].idx.forEach((i, j) => (parsed[i] = o.result[j]));
      });
      return parsed;
    } catch {
      /* worker threads unavailable: fall through to the single-threaded path */
    }
  }
  return files.map((f) => parseCodexFile(guard, f, period));
}

export async function readCodex(guard, period, { parallel = true } = {}) {
  const root = join(guard.home, '.codex');
  const names = new Set();
  const files = [...guard.walk(join(root, 'sessions')), ...guard.walk(join(root, 'archived_sessions'))].filter((p) => {
    const name = basename(p);
    if (names.has(name)) return false; // a session archived mid-scan exists in both trees
    names.add(name);
    return true;
  });
  const parsed = await parseAll(guard, files, period, parallel);
  const history = guard.readFile(join(root, 'history.jsonl'), 'codex');
  if (!files.length && !history) return null;

  const out = {
    records: [],
    prompts: [],
    sessions: 0,
    subagentSessions: 0,
    t3Sessions: 0,
    reasoningTokens: 0,
    filesScanned: 0,
    dupResponses: 0,
  };
  const seenResp = new Set();
  const seenTc = new Set();
  const sessions = new Set();

  // merge in file order, so cross-file dedupe does not depend on how the work was split
  for (const f of parsed) {
    if (!f) continue;
    out.filesScanned++;
    let used = false;
    for (const r of f.recs) {
      const key = r.rid ? null : `${r.ts}:${r.iAll}:${r.cr}:${r.out}`;
      const seen = r.rid ? seenResp : seenTc;
      const k = r.rid ?? key;
      if (seen.has(k)) {
        out.dupResponses++;
        continue;
      }
      seen.add(k);
      out.reasoningTokens += r.reasoning;
      out.records.push({
        ts: r.ts,
        provider: 'codex',
        model: normModel(r.model),
        rawModel: r.model,
        inp: Math.max(r.iAll - r.cr - r.cw, 0), // OpenAI input_tokens includes cached tokens
        cr: r.cr,
        cw: r.cw,
        out: r.out,
        cw1h: 0,
        session: f.sid,
        day: localDay(r.ts),
        proj: { cwd: f.cwd },
      });
      used = true;
    }
    if (!used) continue;
    sessions.add(f.sid);
    if (f.isSub) out.subagentSessions++;
    if (f.isT3) out.t3Sessions++;
    for (const p of f.prompts) out.prompts.push({ ts: p.ts, text: p.text, src: 'codex_cli', session: `codex:${f.sid}` });
  }
  out.sessions = sessions.size;

  if (history) {
    for (const line of history.toString('utf8').split('\n')) {
      if (!line) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof o.ts !== 'number' || typeof o.text !== 'string') continue;
      const ts = Math.trunc(o.ts * 1000);
      if (period.has(ts)) {
        out.prompts.push({ ts, text: o.text, src: 'codex_history', session: o.session_id ? `codex:${o.session_id}` : null });
      }
    }
  }
  return out;
}
