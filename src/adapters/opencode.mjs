// OpenCode adapter: ~/.local/share/opencode/opencode.db, opened read-only.
// Only session_v2 and session_message are queried (the credential/account tables are off the allowlist).
import { join } from 'node:path';
import { normModel, localDay } from '../util.mjs';

export async function readOpenCode(guard, period) {
  const db = await guard.openDb(join(guard.home, '.local', 'share', 'opencode', 'opencode.db'), 'opencode');
  if (!db) return null;
  try {
    if (!db.hasTable('session_message')) return null;
    const dirs = new Map();
    if (db.hasTable('session_v2')) {
      for (const r of db.all('select id, directory from session_v2')) dirs.set(r.id, r.directory);
    }
    const out = { records: [], sessions: 0, userMessages: 0, billedCostUsd: 0, reasoningTokens: 0 };
    const sessions = new Set();
    for (const r of db.iterate('select session_id, type, time_created, data from session_message')) {
      if (r.type === 'user') {
        if (period.has(Number(r.time_created))) out.userMessages++;
        continue;
      }
      if (r.type !== 'assistant') continue;
      let o;
      try {
        o = JSON.parse(r.data);
      } catch {
        continue;
      }
      const tk = o.tokens || {};
      const ts = Number(o.time?.created || r.time_created);
      if (!period.has(ts)) continue;
      const mo = o.model || {};
      const reasoning = tk.reasoning || 0;
      out.reasoningTokens += reasoning;
      out.billedCostUsd += o.cost || 0;
      sessions.add(r.session_id);
      out.records.push({
        ts,
        provider: 'opencode',
        model: normModel(mo.id || 'unknown'),
        rawModel: `${mo.providerID}/${mo.id}`,
        inp: tk.input || 0,
        cr: tk.cache?.read || 0,
        cw: tk.cache?.write || 0,
        out: (tk.output || 0) + reasoning, // OpenCode stores reasoning tokens apart from output
        cw1h: 0,
        session: `opencode:${r.session_id}`,
        day: localDay(ts),
        proj: { cwd: dirs.get(r.session_id) ?? null },
      });
    }
    out.sessions = sessions.size;
    return out.records.length || out.userMessages ? out : null;
  } finally {
    db.close();
  }
}
