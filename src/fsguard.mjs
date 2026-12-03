// The only module allowed to touch user data. Everything is read-only and goes through
// a hard-coded allowlist; every access is counted so the CLI can print a privacy audit.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

/** File names (basename) that may be opened. Anything else throws. */
const ALLOW_FILE = [
  /^[^/\\]+\.jsonl$/, // session transcripts and prompt history
  /^stats-cache\.json$/, // Claude Code daily aggregates
  /^usage-scan-cache-v\d+\.json$/, // T3 Code usage scan cache
  /^usage-model-rates\.json$/, // T3 Code price table
  /^session-[^/\\]+\.json$/, // Gemini CLI chat sessions
];
const ALLOW_DB = [/^statev2\.sqlite$/, /^state\.sqlite$/, /^opencode\.db$/];

/** Belt and braces: never open anything that looks like a credential, whatever the allowlist says. */
const DENY = /credential|auth|token|secret|\.env|passw|oauth|cookie|apikey|api_key|private|\.pem$|\.key$|id_rsa|keychain/i;

/** SQL may only read these tables (auth/credential/account tables are not listed, so never queried). */
const ALLOW_TABLES = new Set([
  // T3 Code v2
  'orchestration_v2_projection_threads',
  'orchestration_v2_projection_runs',
  'orchestration_v2_projection_run_attempts',
  'orchestration_v2_projection_messages',
  'orchestration_v2_projection_subagents',
  'orchestration_v2_projection_turn_items',
  'orchestration_v2_projection_provider_turns',
  'orchestration_v2_projection_provider_threads',
  // T3 Code v1
  'projection_projects',
  'projection_threads',
  'projection_thread_sessions',
  'projection_turns',
  'projection_thread_activities',
  // OpenCode
  'session_v2',
  'session_message',
  // SQLite catalogue (table existence checks)
  'sqlite_master',
]);

export class PrivacyError extends Error {}

let warningFilterInstalled = false;
/** node:sqlite prints an ExperimentalWarning on some Node versions: keep the CLI output clean. */
function quietSqliteWarning() {
  if (warningFilterInstalled) return;
  warningFilterInstalled = true;
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    const text = typeof warning === 'string' ? warning : (warning?.message ?? '');
    if ((type === 'ExperimentalWarning' || warning?.name === 'ExperimentalWarning') && /sqlite/i.test(text)) return;
    return emit.call(process, warning, ...rest);
  };
}

export function createGuard({ home = homedir() } = {}) {
  const HOME = resolve(home);
  const roots = [
    '.claude',
    '.codex',
    '.gemini',
    '.cursor',
    '.t3',
    join('.local', 'share', 'opencode'),
  ].map((r) => join(HOME, r));

  const audit = {
    filesRead: 0,
    bytesRead: 0,
    dbsOpened: 0,
    blocked: 0,
    sqliteUnavailable: false,
    bySource: {},
  };

  const insideRoots = (p) => {
    const full = resolve(p);
    if (roots.some((r) => full === r || full.startsWith(r + sep))) return true;
    // extra Claude profiles live in sibling dirs: ~/.claude_<name> or ~/.claude-<name>
    const rel = full.startsWith(HOME + sep) ? full.slice(HOME.length + 1).split(sep)[0] : '';
    return /^\.claude[_-][^/\\]+$/.test(rel);
  };

  function check(path, allow) {
    const name = basename(path);
    if (DENY.test(name) || !allow.some((rx) => rx.test(name)) || !insideRoots(path)) {
      audit.blocked++;
      throw new PrivacyError(`blocked by allowlist: ${name}`);
    }
  }

  const note = (source, bytes) => {
    audit.filesRead++;
    audit.bytesRead += bytes;
    const s = (audit.bySource[source] ??= { files: 0, bytes: 0, dbs: 0 });
    s.files++;
    s.bytes += bytes;
  };

  return {
    home: HOME,
    audit,
    exists: (p) => insideRoots(p) && existsSync(p),

    /** Merge the access counters of a guard that ran in a worker thread. */
    absorb(other) {
      if (!other) return;
      audit.filesRead += other.filesRead;
      audit.bytesRead += other.bytesRead;
      audit.dbsOpened += other.dbsOpened;
      audit.blocked += other.blocked;
      audit.sqliteUnavailable ||= !!other.sqliteUnavailable;
      for (const [k, v] of Object.entries(other.bySource)) {
        const s = (audit.bySource[k] ??= { files: 0, bytes: 0, dbs: 0 });
        s.files += v.files;
        s.bytes += v.bytes;
        s.dbs += v.dbs;
      }
    },

    /** Extra Claude profile directories next to ~/.claude (names are never reported). */
    claudeRoots() {
      const out = [];
      let entries = [];
      try {
        entries = readdirSync(HOME, { withFileTypes: true });
      } catch {
        return out;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (e.name === '.claude' || /^\.claude[_-][^/\\]+$/.test(e.name)) out.push(join(HOME, e.name));
      }
      return out.sort();
    },

    /** Read an allowlisted file fully. Returns a Buffer, or null if it does not exist. */
    readFile(path, source) {
      check(path, ALLOW_FILE);
      let buf;
      try {
        buf = readFileSync(path);
      } catch {
        return null;
      }
      note(source, buf.length);
      return buf;
    },

    readJson(path, source) {
      const buf = this.readFile(path, source);
      if (!buf) return null;
      try {
        return JSON.parse(buf.toString('utf8'));
      } catch {
        return null;
      }
    },

    size(path) {
      try {
        return statSync(path).size;
      } catch {
        return null;
      }
    },

    /** Recursively list *.jsonl (or files matching `match`) under an allowed root. Symlinks are not followed. */
    walk(dir, match = /\.jsonl$/) {
      const out = [];
      if (!insideRoots(dir)) return out;
      const stack = [dir];
      while (stack.length) {
        const d = stack.pop();
        let entries;
        try {
          entries = readdirSync(d, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          const p = join(d, e.name);
          if (e.isDirectory()) stack.push(p);
          else if (e.isFile() && match.test(e.name) && !DENY.test(e.name)) out.push(p);
        }
      }
      return out.sort();
    },

    /** Open an allowlisted SQLite database strictly read-only. Returns null when unavailable. */
    async openDb(path, source) {
      check(path, ALLOW_DB);
      if (!existsSync(path)) return null;
      let DatabaseSync;
      try {
        quietSqliteWarning();
        ({ DatabaseSync } = await import('node:sqlite'));
      } catch {
        audit.sqliteUnavailable = true; // Node without node:sqlite: the CLI reports the source as skipped
        return null;
      }
      let db;
      try {
        db = new DatabaseSync(path, { readOnly: true });
      } catch {
        return null;
      }
      audit.dbsOpened++;
      (audit.bySource[source] ??= { files: 0, bytes: 0, dbs: 0 }).dbs++;
      const guardSql = (sql) => {
        if (!/^\s*select\b/i.test(sql)) {
          audit.blocked++;
          throw new PrivacyError('only SELECT is allowed');
        }
        for (const m of sql.matchAll(/\b(?:from|join)\s+([A-Za-z_][\w]*)/gi)) {
          if (!ALLOW_TABLES.has(m[1])) {
            audit.blocked++;
            throw new PrivacyError(`table not on the allowlist: ${m[1]}`);
          }
        }
      };
      return {
        all(sql, ...params) {
          guardSql(sql);
          return db.prepare(sql).all(...params);
        },
        get(sql, ...params) {
          guardSql(sql);
          return db.prepare(sql).get(...params);
        },
        iterate(sql, ...params) {
          guardSql(sql);
          return db.prepare(sql).iterate(...params);
        },
        hasTable(name) {
          return !!db.prepare("select 1 as x from sqlite_master where type='table' and name=?").get(name);
        },
        close() {
          try {
            db.close();
          } catch {
            /* already closed */
          }
        },
      };
    },
  };
}

/**
 * Call `onLine(text)` for every line of `buf` that contains `needle` (bytes).
 * One native scan over the buffer; only matching lines are decoded.
 */
export function forEachLineWith(buf, needle, onLine) {
  let pos = 0;
  const n = buf.length;
  while (pos < n) {
    const hit = buf.indexOf(needle, pos);
    if (hit < 0) break;
    const start = buf.lastIndexOf(10, hit) + 1;
    let end = buf.indexOf(10, hit);
    if (end < 0) end = n;
    onLine(buf.toString('utf8', start, end));
    pos = end + 1;
  }
}

/** Call `onLine(head, start, end)` for every line, where head is its first `headLen` bytes (latin1). */
export function forEachLineHead(buf, headLen, onLine) {
  let start = 0;
  const n = buf.length;
  while (start < n) {
    let end = buf.indexOf(10, start);
    if (end < 0) end = n;
    if (end > start) onLine(buf.latin1Slice(start, Math.min(end, start + headLen)), start, end);
    start = end + 1;
  }
}
