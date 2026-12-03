// Gemini CLI adapter (best effort): ~/.gemini/tmp/<project-hash>/chats/session-*.json.
// Returns null when ~/.gemini is absent. Only chat session files are opened: the OAuth and
// account files in ~/.gemini are not on the allowlist and are never read.
import { join } from 'node:path';
import { parseIso, normModel, localDay } from '../util.mjs';

export function readGemini(guard, period) {
  const root = join(guard.home, '.gemini');
  if (!guard.exists(root)) return null;
  const files = guard.walk(join(root, 'tmp'), /^session-.*\.json$/);
  if (!files.length) return null;

  const out = { records: [], prompts: [], sessions: 0 };
  const seen = new Set();
  for (const path of files) {
    const doc = guard.readJson(path, 'gemini');
    const messages = Array.isArray(doc?.messages) ? doc.messages : null;
    if (!messages) continue;
    const sid = `gemini:${doc.sessionId ?? path.split(/[\\/]/).pop()}`;
    let used = false;
    for (const m of messages) {
      const ts = parseIso(m?.timestamp);
      if (!period.has(ts)) continue;
      if (m.type === 'user') {
        const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p) => p?.text ?? '').join('') : '';
        if (text) out.prompts.push({ ts, text, src: 'gemini_cli', session: sid });
        continue;
      }
      const tk = m.tokens;
      if (m.type !== 'gemini' || !tk || typeof tk !== 'object') continue;
      const key = m.id ? `${sid}:${m.id}` : `${sid}:${ts}:${tk.total}`;
      if (seen.has(key)) continue; // resumed sessions repeat earlier messages
      seen.add(key);
      const cached = tk.cached || 0;
      const raw = m.model || 'gemini-unknown';
      out.records.push({
        ts,
        provider: 'gemini',
        model: normModel(raw),
        rawModel: raw,
        inp: Math.max((tk.input || 0) - cached, 0), // prompt token count includes cached tokens
        cr: cached,
        cw: 0,
        out: (tk.output || 0) + (tk.thoughts || 0),
        cw1h: 0,
        session: sid,
        day: localDay(ts),
        proj: {},
      });
      used = true;
    }
    if (used) out.sessions++;
  }
  return out.records.length || out.prompts.length ? out : null;
}
