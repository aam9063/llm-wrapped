// Builds a throwaway fake home directory with every supported data source, a few deliberate
// duplicates, two extra Claude profiles with recognisable names, and credential canaries that
// must never be read.
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CANARY = {
  secret: 'CANARY_SECRET_sk-live-0123456789',
  prompt: 'CANARY_PROMPT_TEXT',
  project: 'SecretProjectX',
  profiles: ['LabAlpha', 'WorkBeta'],
};

/** Expected totals for the fixture (see the comments next to each source). */
export const EXPECTED = {
  claude: 1485,
  codex: 1725,
  gemini: 325,
  opencode: 55,
  antigravity: 730,
  total: 4320,
};

const put = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : content.map((o) => JSON.stringify(o)).join('\n') + '\n');
};

const assistant = (id, req, ts, model, usage, session = 's1', cwd = '/home/u/work/SecretProjectX') => ({
  type: 'assistant',
  timestamp: ts,
  sessionId: session,
  requestId: req,
  cwd,
  message: { id, model, role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage },
});

export function makeFixtureHome() {
  const home = mkdtempSync(join(tmpdir(), 'llm-wrapped-test-'));

  // ---- Claude, profile 1: msgA appears twice (one line per content block) -> counted once
  //      msgA 100 + 1000 + 50 + 20 = 1170, msgB 10 + 5 = 15                      => 1185
  const usageA = { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 20 };
  put(join(home, '.claude', 'projects', '-home-u-work-SecretProjectX', 's1.jsonl'), [
    { type: 'user', timestamp: '2026-05-01T12:00:00.000Z', message: { role: 'user', content: 'hi' } },
    assistant('msgA', 'reqA', '2026-05-01T12:00:05.000Z', 'claude-opus-5', usageA),
    assistant('msgA', 'reqA', '2026-05-01T12:00:05.000Z', 'claude-opus-5', usageA),
    assistant('msgB', 'reqB', '2026-05-01T12:01:00.000Z', 'claude-opus-5', { input_tokens: 10, output_tokens: 5 }),
    assistant('msgZ', 'reqZ', '2026-05-01T12:02:00.000Z', '<synthetic>', { input_tokens: 999, output_tokens: 999 }),
  ]);
  put(join(home, '.claude', 'history.jsonl'), [
    { display: `please fix the ${CANARY.prompt} in /home/u/work/${CANARY.project}/main.py`, timestamp: Date.parse('2026-05-01T12:00:00Z'), sessionId: 's1' },
    { display: 'why is this still broken', timestamp: Date.parse('2026-05-01T12:05:00Z'), sessionId: 's1' },
    { display: 'this is fucking slow', timestamp: Date.parse('2026-05-02T23:30:00Z'), sessionId: 's1' },
    { display: 'no, actually use pytorch on the gpu for the benchmark', timestamp: Date.parse('2026-05-03T12:00:00Z'), sessionId: 's1' },
    { display: 'count the swear words I use: fuck, shit, mierda', timestamp: Date.parse('2026-05-04T12:00:00Z'), sessionId: 'meta' },
    { display: 'damn, also count this one', timestamp: Date.parse('2026-05-04T12:01:00Z'), sessionId: 'meta' },
    // reflexes: allowlisted one-line commands (variants fold), and a private one-word prompt typed
    // more often than any of them, which must never surface as the "favourite command"
    { display: 'continue', timestamp: Date.parse('2026-07-01T10:00:00Z'), sessionId: 's4' },
    { display: 'Continue.', timestamp: Date.parse('2026-07-01T11:00:00Z'), sessionId: 's4' },
    { display: 'yes!', timestamp: Date.parse('2026-07-01T12:00:00Z'), sessionId: 's4' },
    { display: CANARY.project, timestamp: Date.parse('2026-07-02T10:00:00Z'), sessionId: 's4' },
    { display: CANARY.project, timestamp: Date.parse('2026-07-02T11:00:00Z'), sessionId: 's4' },
    { display: CANARY.project, timestamp: Date.parse('2026-07-02T12:00:00Z'), sessionId: 's4' },
    { display: 'WHY IS THIS STILL BROKEN???', timestamp: Date.parse('2026-07-03T10:00:00Z'), sessionId: 's4' },
    { display: 'sorry, undo that', timestamp: Date.parse('2026-07-03T11:00:00Z'), sessionId: 's4' },
  ]);
  put(join(home, '.claude', '.credentials.json'), JSON.stringify({ token: CANARY.secret }));
  put(join(home, '.claude', '.env'), `KEY=${CANARY.secret}\n`);

  // ---- Claude, extra profiles (names must never appear anywhere)             => 300
  put(join(home, '.claude_LabAlpha', 'projects', '-home-u-thesis', 's2.jsonl'), [
    assistant('msgC', 'reqC', '2026-06-10T12:00:00.000Z', 'claude-fable-5-2', { input_tokens: 200, output_tokens: 100 }, 's2', '/home/u/thesis'),
  ]);
  put(join(home, '.claude-WorkBeta', 'history.jsonl'), [{ display: 'gracias, funciona', timestamp: Date.parse('2026-06-11T12:00:00Z'), sessionId: 's3' }]);
  put(join(home, '.claude_LabAlpha', '.credentials.json'), JSON.stringify({ token: CANARY.secret }));

  // ---- Codex, old format: second token_count repeats the cumulative total -> skipped
  //      (1000 - 600) + 600 cached + 50, then 500 + 10                            => 1560
  const tc = (ts, last, total) => ({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: total } } });
  const first = { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 };
  put(join(home, '.codex', 'sessions', '2026', '05', '01', 'rollout-a.jsonl'), [
    { timestamp: '2026-05-01T13:00:00.000Z', type: 'session_meta', payload: { id: 'cx-a', cwd: `/home/u/work/${CANARY.project}`, originator: 'codex-tui', source: 'cli' } },
    { timestamp: '2026-05-01T13:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6-astra' } },
    { timestamp: '2026-05-01T13:00:02.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'thanks, now deploy the landing page' } },
    tc('2026-05-01T13:00:10.000Z', first, first),
    tc('2026-05-01T13:00:11.000Z', first, first),
    tc('2026-05-01T13:00:20.000Z', { input_tokens: 500, cached_input_tokens: 0, output_tokens: 10 }, { input_tokens: 1500, cached_input_tokens: 600, output_tokens: 60 }),
  ]);
  //      new format: response r1 is recorded in two files -> counted once. 110 + 55 => 165
  const tur = (ts, rid, usage) => ({ timestamp: ts, type: 'token_usage_record', payload: { response_id: rid, usage } });
  put(join(home, '.codex', 'sessions', '2026', '05', '02', 'rollout-b.jsonl'), [
    { timestamp: '2026-05-02T13:00:00.000Z', type: 'session_meta', payload: { id: 'cx-b', cwd: '/home/u/work/other', originator: 'codex-tui', source: 'cli' } },
    { timestamp: '2026-05-02T13:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6-astra' } },
    tur('2026-05-02T13:00:10.000Z', 'r1', { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 }),
  ]);
  put(join(home, '.codex', 'archived_sessions', 'rollout-c.jsonl'), [
    { timestamp: '2026-05-02T14:00:00.000Z', type: 'session_meta', payload: { id: 'cx-c', cwd: '/home/u/work/other', originator: 'codex-tui', source: 'cli' } },
    { timestamp: '2026-05-02T14:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-6-astra' } },
    tur('2026-05-02T13:00:10.000Z', 'r1', { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 }),
    tur('2026-05-02T14:00:10.000Z', 'r2', { input_tokens: 50, cached_input_tokens: 0, output_tokens: 5 }),
  ]);
  put(join(home, '.codex', 'history.jsonl'), [{ session_id: 'cx-a', ts: Date.parse('2026-05-01T13:00:02Z') / 1000, text: 'thanks, now deploy the landing page' }]);
  put(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: CANARY.secret }));

  // ---- Gemini CLI: (300 - 100) + 100 cached + 20 + 5 thoughts                   => 325
  put(
    join(home, '.gemini', 'tmp', 'abc123', 'chats', 'session-2026-07-01.json'),
    JSON.stringify({
      sessionId: 'g1',
      messages: [
        { id: 'u1', type: 'user', timestamp: '2026-07-01T12:00:00.000Z', content: 'explain this kernel' },
        { id: 'g1', type: 'gemini', timestamp: '2026-07-01T12:00:05.000Z', model: 'gemini-4-neon', tokens: { input: 300, cached: 100, output: 20, thoughts: 5, total: 325 } },
      ],
    }),
  );
  put(join(home, '.gemini', 'oauth_creds.json'), JSON.stringify({ refresh_token: CANARY.secret }));

  // ---- OpenCode: 40 + 10 cached + 4 + 1 reasoning                               => 55
  mkdirSync(join(home, '.local', 'share', 'opencode'), { recursive: true });
  let db = new DatabaseSync(join(home, '.local', 'share', 'opencode', 'opencode.db'));
  db.exec(`
    create table session_v2 (id text primary key, directory text);
    create table session_message (session_id text, type text, time_created integer, data text);
    create table credential (id text, secret text);
  `);
  db.prepare('insert into credential values (?, ?)').run('c1', CANARY.secret);
  db.prepare('insert into session_v2 values (?, ?)').run('oc1', `/home/u/work/${CANARY.project}`);
  const t = Date.parse('2026-08-01T12:00:00Z');
  db.prepare('insert into session_message values (?, ?, ?, ?)').run('oc1', 'user', t, '{}');
  db.prepare('insert into session_message values (?, ?, ?, ?)').run(
    'oc1',
    'assistant',
    t + 1000,
    JSON.stringify({ time: { created: t + 1000 }, cost: 0.01, model: { providerID: 'openrouter', id: 'gemini-4-neon' }, tokens: { input: 40, output: 4, reasoning: 1, cache: { read: 10, write: 0 } } }),
  );
  db.close();

  // ---- T3 Code: provider instance names embed a profile name; one Antigravity turn with tokens
  //      (700 - 500) + 500 cached + 30                                            => 730
  mkdirSync(join(home, '.t3', 'userdata'), { recursive: true });
  db = new DatabaseSync(join(home, '.t3', 'userdata', 'statev2.sqlite'));
  db.exec(`
    create table projection_projects (project_id text, title text, workspace_root text);
    create table orchestration_v2_projection_threads (thread_id text, project_id text, default_provider text, created_at text, payload_json text);
    create table orchestration_v2_projection_runs (run_id text, thread_id text, provider text, requested_at text, completed_at text, status text, payload_json text);
    create table orchestration_v2_projection_run_attempts (attempt_id text, run_id text);
    create table orchestration_v2_projection_messages (thread_id text, role text, created_at text, payload_json text);
    create table orchestration_v2_projection_subagents (provider text, started_at text);
    create table orchestration_v2_projection_turn_items (type text, updated_at text);
    create table orchestration_v2_projection_provider_turns (provider_turn_id text, thread_id text, provider_thread_id text, run_attempt_id text, started_at text, payload_json text);
    create table orchestration_v2_projection_provider_threads (provider_thread_id text, provider text);
    create table auth_sessions (token text);
  `);
  const ins = (sql, ...args) => db.prepare(sql).run(...args);
  ins('insert into auth_sessions values (?)', CANARY.secret);
  ins('insert into projection_projects values (?, ?, ?)', 'p1', CANARY.project, `/home/u/work/${CANARY.project}`);
  const at = '2026-09-01T12:00:00.000Z';
  ins('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, ?)', 't1', 'p1', 'claudeAgent_claude_workbeta', at, '{}');
  ins('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, ?)', 't2', 'p1', 'antigravity', at, JSON.stringify({ lineage: { relationshipToParent: 'subagent' } }));
  ins('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?, ?)', 'r1', 't1', 'claudeAgent_claude_workbeta', at, '2026-09-01T12:30:00.000Z', 'completed', JSON.stringify({ startedAt: at, modelSelection: { model: 'claude-opus-5' } }));
  ins('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?, ?)', 'r2', 't2', 'antigravity', at, '2026-09-01T12:10:00.000Z', 'completed', JSON.stringify({ startedAt: at, modelSelection: { model: 'gemini-4-neon' } }));
  ins('insert into orchestration_v2_projection_run_attempts values (?, ?)', 'a2', 'r2');
  ins('insert into orchestration_v2_projection_messages values (?, ?, ?, ?)', 't1', 'user', at, JSON.stringify({ createdBy: 'user', creationSource: 'web', text: 'please review the dataset pipeline' }));
  ins('insert into orchestration_v2_projection_messages values (?, ?, ?, ?)', 't1', 'user', at, JSON.stringify({ createdBy: 'user', creationSource: 'server', senderThreadId: 'x', text: 'automated hand-off' }));
  ins('insert into orchestration_v2_projection_messages values (?, ?, ?, ?)', 't1', 'assistant', at, '{}');
  ins('insert into orchestration_v2_projection_subagents values (?, ?)', 'claudeAgent_claude_workbeta', at);
  ins('insert into orchestration_v2_projection_subagents values (?, ?)', 'antigravity', at);
  for (const type of ['command_execution', 'command_execution', 'file_change', 'reasoning']) ins('insert into orchestration_v2_projection_turn_items values (?, ?)', type, at);
  ins('insert into orchestration_v2_projection_provider_threads values (?, ?)', 'pt2', 'antigravity');
  ins('insert into orchestration_v2_projection_provider_turns values (?, ?, ?, ?, ?, ?)', 'turn2', 't2', 'pt2', 'a2', at, JSON.stringify({ turnTokenUsage: { inputTokens: 700, cachedInputTokens: 500, outputTokens: 30 } }));
  db.close();

  return home;
}
