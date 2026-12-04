# Pi adapter for llm-wrapped

Add `Pi` (`@earendil-works/pi-coding-agent`) as a first-class usage source, so the 2026 wrapped
counts tokens, activity and list-value spend that happened in Pi.
Branch `aam9063/pi-update`, base commit `105f048`.

## Specs

**S1 — Pi queda integrado como proveedor propio.**
> "este es un fork de un proyecto que es para hacer el AI Wrapped de 2026 de gasto en proveedores
> de IA, pero solo tiene a los principales, entonces quiero que averigües e investigues si es
> posible integrar para que tambiém coja el gasto por ejemplo hecho en Pi"

The provider key is `pi`, the label is `Pi`, and it appears in the same places as `Grok`:
`providers_merged`, `sessionsBy`, `sources`, the CLI "found" list and `PROVIDER_ORDER`.

**S2 — El adapter es completo, no mínimo.**
> "Adapter completo + resolver precios"

It reports tokens per model per day, session count, the user's real prompts (for prompt length,
language, swears, commands, retries, rollbacks), tool calls and subagents spawned.

**S3 — El gasto es un número real, nunca un `$0` silencioso.**
Verified list prices (2026-12-04), per 1M tokens, `[input, output, cache_read, cache_write]`:
`deepseek-v4-flash` → `[0.30, 1.20, 0.006, 0]` (models.litellm.ai), `deepseek-v4-pro` →
`[1.32, 3.96, 0.044, 0]` (models.litellm.ai), `glm-5.3-flash` → `[0.15, 0.50, 0.03, 0]` (docs.z.ai).
Pi's own ids differ (`glm5.3-flash`), so an explicit alias resolves them. When Pi reports its own
`usage.cost.total` with `totalFromProvider: true`, that billed figure wins over list pricing.
A model with no price keeps the existing `no list price found: costed at $0` note.

**S4 — Las garantías de privacidad se mantienen.**
No prompt text, file path, project name or home path reaches the payload; text is scanned in memory
and only counts are kept, checked by the existing payload self-check.

**S5 — Solo cuentan prompts que escribió la persona.**
Pi writes harness injections as `type: "custom_message"` records (`customType` such as
`gentle-pi.verifier-settle-reminder`). Only `type: "message"` with `message.role === "user"` counts as
a prompt.

## Tasks

| ID | Spec | Work | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | S1 | `src/fsguard.mjs`: add `.pi` to the allowed roots | inline | U1 |
| T2 | S2,S5 | `src/adapters/pi.mjs`: `readPi(guard, period)` → `{records, prompts, sessions, toolCalls, subagents}` | inline | U1 |
| T3 | S1,S2 | `src/index.mjs`: invoke, merge records/prompts, `sessionsBy`, tool-call and subagent wiring, provenance, `sources` | inline | U1 |
| T4 | S1 | `src/util.mjs`: `PROVIDER_LABEL.pi`, `PROVIDER_ORDER`, `foldProvider` | inline | U1 |
| T5 | S1 | `bin/llm-wrapped.mjs`: `Pi` in the found list | inline | U1 |
| T6 | S2 | `test/pi.test.mjs`: fixture home, per-field totals, privacy canaries, absence when no dir | inline | U1 |
| T7 | S3 | `src/pricing.mjs`: verified-price table, model alias, provider-reported cost passthrough | inline | U2 |
| T8 | S3 | `test/pi-pricing.test.mjs`: verified ids cost what the list price says, alias resolves, unknown stays $0 with a note | inline | U2 |
| T9 | S1,S3 | `web/src/core/util.js` resync, `web/src/matrix.js`, `worker/src/validate.js`, `README.md`, `skills/llm-wrapped/SKILL.md` | worker | U3 |

## Log

**L1 — user request (verbatim)**
> este es un fork de un proyecto que es para hacer el AI Wrapped de 2026 de gasto en proveedores de IA, pero solo tiene a los principales, entonces quiero que averigües e investigues si es posible integrar para que tambiém coja el gasto por ejemplo hecho en Pi

**L2 — user decision (verbatim)**
> Adapter completo + resolver precios — Lo anterior más una tabla de rates verificada (LiteLLM/proveedor) con alias para deepseek-v4-flash, glm5.3-flash y compañía, para que el gasto sea un número real.

**L3 — evidence (research + code mapping)**
Pi session JSONL: `{type:"message", timestamp, message:{role, provider, model, usage:{input, output,
cacheRead, cacheWrite, reasoning, totalTokens, cost:{total, totalFromProvider}}, content:[thinking |
toolCall | text]}}`. `usage.totalTokens = input + output + cacheRead`, so `input` already excludes
cache reads. Measured on this machine: 69 sessions, 9,415.59M tokens, 26,119 assistant messages,
1,652 human prompts, 26,513 tool calls, 55 active days, `cost.total` 0 everywhere.
Adapter contract (from `src/adapters/grok.mjs:89`): pure function returning
`{records, prompts, sessions}` or `null`. Adapter shape has no tool-call or subagent field;
`src/index.mjs:204-207` wires those to Claude/T3 only. `src/fsguard.mjs:63-69` roots lack `.pi`.
Pricing snapshot is bare-id keyed (`src/pricing-data.mjs`); mismatch → `$0` plus a note.

**L4 — decisions**
Provider key `pi`, label `Pi`. Verified prices live in a hand-maintained table next to the generated
snapshot, not inside `pricing-data.mjs`, so regeneration never loses them. Alias map stays explicit
(`glm5.3-flash → glm-5.3-flash`) instead of fuzzy family matching.

**L5 — work units (evidence)**
- `8869333` U1 — adapter core, T1-T6 (398 authored lines).
- `5d4a904` U2 — pricing, T7-T8.
- `a52b8cb` U3 — viewer, worker allowlist, docs, T9.
Slice boundary recorded: 498 authored lines over three commits on `aam9063/pi-update`; if this ships
as a pull request it belongs in one PR (single behaviour, tests and docs alongside), not split.

**L6 — verification**
`node --test` → 137 tests, 133 pass, 4 fail. Those four fail identically on a worktree of the base
commit `105f048` (`cli: --handle … --serve`, `cards-9-12.test.mjs`, `viewer: static, self-contained`,
`viewer: the Community Matrix is wired in`), so they are pre-existing and untouched by this work.
Differential check on the repository fixture home: payload leaves identical to the base except
`meta.generated_at` and the new `provenance.sources.pi`, with `audit` byte-identical.
Real data (this machine): Pi 9,420,174,882 tokens, $209.18 list value, 69 sessions, 55 active days,
26,565 tool calls, 969 subagents, 1,785 human prompts.

**L7 — native review (RDD on)**

`assess` on `105f048..5eb15f8`: high risk (escalated item 5, delivery coupling), review due.
Lineage `review-555470418415ad70`, tier medium, three lenses (risk, readability, reliability),
`model_runs: 3` on the host relay. Outcome: **approved**, authority burned with
`review.acknowledge-approved`. Advisory (non-blocking) findings:

- R2-001 `web/src/matrix.js:186` — `\bpi\b` was fragile. Confirmed partially: it does not match
  `api`, `script`, `copilot` or `pin`, but it did classify `pi-web-access` as `Pi`. Fixed in `e2bc307`
  with an exact `pi` / `pi-coding-agent` match.
- R2-002 `src/adapters/pi.mjs:38` — claims the `.jsonl` walk filter cannot match nested paths.
  Disproven: `guard.walk` tests the basename, and the same expression returns all 69 real session
  files. No change made.

The independent verifier found one real defect beyond the reviewers: a `message.content` object
(instead of an array) threw `TypeError: object is not iterable` and aborted the whole scan. Fixed in
`e2bc307` with a fixture line that exercises it plus an unparsable line.

`e2bc307` assessed separately (`5eb15f8..e2bc307`, 12 lines): medium, `reviewDue: false`
(under budget), writer self-verification stands. Full suite after it: 137 tests, 133 pass, the same
four pre-existing failures.
