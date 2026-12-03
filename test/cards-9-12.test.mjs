// The four later cards (slides 6, 7, 8 and 10 of the story): weekly rhythm, word economy, real-world units, awards.
// Run: node --test test/cards-9-12.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { computeRhythm, computeRhythmFromPayload, RHYTHM_LABELS, TIME_BANDS } from '../src/rhythm.mjs';
import { computeEconomyAndUnits } from '../src/economy.mjs';
import { computeAwards, AWARD_POOL, AWARD_ICONS } from '../src/awards.mjs';

const src = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
const sample = JSON.parse(readFileSync(new URL('../sample-payload.json', import.meta.url), 'utf8'));

// ----------------------------------------------------------------------------- helpers
/** Every string and number anywhere inside a value. */
function leaves(value, out = { strings: [], numbers: [] }) {
  if (typeof value === 'string') out.strings.push(value);
  else if (typeof value === 'number') out.numbers.push(value);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) leaves(v, out);
  return out;
}

const SLOP = /\b(?:delve|tapestry|journey|unleash|testament|elevate|seamless|game.changer|supercharge|unlock)\b/i;
const THE_ADJ_NOUN = /^The\s+\S+(?:\s+\S+)?$/i; // "The Orchestrator", "The Midnight Architect"

/** No em dashes, no NaN / Infinity, no stock phrases anywhere in a result. */
function assertClean(result, where) {
  const { strings, numbers } = leaves(result);
  for (const n of numbers) assert.ok(Number.isFinite(n), `${where}: non-finite number ${n}`);
  for (const s of strings) {
    assert.ok(!s.includes('—'), `${where}: em dash in "${s}"`);
    assert.ok(!SLOP.test(s), `${where}: stock phrase in "${s}"`);
    assert.ok(!/\bNaN\b|Infinity|undefined|\bnull\b/.test(s), `${where}: leaked value in "${s}"`);
  }
}

function assertAwards(result, where) {
  assert.equal(result.awards.length, 4, `${where}: four awards`);
  assert.equal(new Set(result.awards.map((a) => a.id)).size, 4, `${where}: four different awards`);
  for (const a of result.awards) {
    assert.deepEqual(Object.keys(a), ['id', 'title', 'detail', 'icon', 'score', 'earned'], `${where}: award shape`);
    assert.ok(AWARD_POOL.some((x) => x.id === a.id && x.title === a.title), `${where}: ${a.id} is in the pool`);
    assert.ok(a.detail && typeof a.detail === 'string', `${where}: ${a.id} has a detail`);
    assert.match(a.icon, /^[a-z]+$/, `${where}: ${a.id} icon is a plain key`);
    assert.ok(a.score >= 0 && a.score <= 100, `${where}: ${a.id} score in range`);
    assert.ok(!THE_ADJ_NOUN.test(a.title), `${where}: "${a.title}" is a The-X title`);
    assert.equal(a.earned ? a.score >= 50 : a.score < 50, true, `${where}: ${a.id} score matches earned`);
  }
  const scores = result.awards.map((a) => a.score);
  assert.deepEqual(scores, [...scores].sort((x, y) => y - x), `${where}: best first`);
  assertClean(result, where);
}

/** All three modules on one payload, each result checked. */
function runAll(payload, where, extra) {
  const rhythm = computeRhythmFromPayload(payload);
  const economy = computeEconomyAndUnits(payload, extra);
  const awards = computeAwards(payload, { rhythm, economy });
  assertClean(rhythm, `${where} rhythm`);
  assertClean(economy, `${where} economy`);
  assertAwards(awards, `${where} awards`);
  assert.equal(rhythm.weekdays.length, 7);
  assert.deepEqual(Object.keys(rhythm.time_bands), ['morning', 'afternoon', 'evening', 'night']);
  if (rhythm.rhythm_label !== null) assert.ok(RHYTHM_LABELS.includes(rhythm.rhythm_label), `${where}: label "${rhythm.rhythm_label}"`);
  return { rhythm, economy, awards };
}

const ids = (r) => r.awards.awards.map((a) => a.id);
const award = (r, id) => r.awards.earned.find((a) => a.id === id);

/** A small, ordinary CLI payload: nothing in it earns an award on its own. */
function basePayload(over = {}) {
  const hours = [0, 0, 0, 0, 0, 0, 2, 10, 30, 60, 80, 80, 60, 70, 80, 80, 60, 40, 30, 20, 10, 5, 2, 1]; // 730
  const p = {
    schemaVersion: 1,
    meta: { year: 2026 },
    headline: {
      total_tokens: 900_000_000,
      output_tokens: 6_000_000,
      cache_hit_rate_pct: 70,
      est_api_cost_usd: 480,
      models_used: 4,
      active_days: 120,
      days_in_period: 337,
      longest_streak_days: 6,
      human_prompts: 730,
      subagents_spawned: 4,
    },
    top_models: [{ display_name: 'Model A', share_pct: 55 }, { display_name: 'Model B', share_pct: 30 }],
    peak_chaos: { longest_session: { messages: 120 }, longest_streak: { days: 6 }, hourly_prompts_local: hours, night_owl_pct_00_05: 0 },
    prompts: { total_human_prompts: 730, hourly_local: hours, weekday_local: { Mon: 130, Tue: 130, Wed: 130, Thu: 130, Fri: 120, Sat: 45, Sun: 45 } },
    reflexes: {
      top_command: { phrase: 'continue', count: 8 },
      median_chars: 160,
      max_chars: 4200,
      short_prompts_pct: 4,
      apologies_count: 1,
      rollback_count: 2,
      all_caps_yells: 0,
      panic_punctuation: 1,
      retry_loop_count: 30,
    },
    swear_jar: { total_occurrences: 2, prompts_with_swears: 2, swear_rate_pct: 0.27, one_every_n_prompts: 365, by_lang: [{ lang: 'en', count: 2 }] },
    prompt_audit: {
      prompts_audited: 730,
      language: { english: 700, spanish: 0, mixed_en_es: 0, other: {} },
      swears: { total_by_language: { en: 2, es: 0 } },
      politeness: { prompts_with_please_or_thanks: 20 },
      frustration: { prompts_with_why_fix_or_still: 90 },
    },
  };
  for (const [k, v] of Object.entries(over)) p[k] = v && typeof v === 'object' && !Array.isArray(v) && p[k] ? { ...p[k], ...v } : v;
  return p;
}

// ----------------------------------------------------------------------------- the real payload
test('sample payload: exact cards 9-12', () => {
  const { rhythm, economy, awards } = runAll(sample, 'sample');
  const we = economy.word_economy;
  const ru = economy.real_world_units;

  console.log('\n=== CARD 9: WEEKLY RHYTHM ===');
  console.log(`label            ${rhythm.rhythm_label} (${rhythm.rhythm_reason})`);
  console.log(`weekdays         ${rhythm.weekdays.map((d) => `${d.short} ${d.count} (${d.pct}%)`).join(' | ')}`);
  console.log(`busiest weekday  ${rhythm.busiest_weekday.name}, ${rhythm.busiest_weekday.share_pct}%   quietest: ${rhythm.quietest_weekday.name}, ${rhythm.quietest_weekday.share_pct}%`);
  console.log(`weekend          ${rhythm.weekend_pct}% on Sat + Sun`);
  console.log(`time bands       ${Object.values(rhythm.time_bands).map((b) => `${b.label} ${b.range}: ${b.count} (${b.pct}%)`).join(' | ')}`);
  console.log(`peak hour        ${rhythm.peak_hour}:00   basis: weekdays=${rhythm.basis.weekdays}, hours=${rhythm.basis.hours}`);
  console.log('\n=== CARD 10: WORD ECONOMY ===');
  console.log(`human words      ${we.human_words} (${we.human_words_basis}: ${we.method.human_words})`);
  console.log(`ai words         ${we.ai_words} (${we.ai_words_basis}: ${we.method.ai_words})`);
  console.log(`ratio            ${we.ratio_label}   ai words per prompt: ${we.ai_words_per_prompt}`);
  console.log(`novels           human ${we.human_novels}, ai ${we.ai_novels}`);
  console.log(`longest prompt   ${we.longest_prompt_chars} chars   (human words incl. pastes: ${we.human_words_incl_pastes})`);
  console.log(`verdict          ${we.verdict}`);
  console.log('\n=== CARD 11: REAL-WORLD UNITS ===');
  console.log(`spotify premium  ${ru.spotify_premium_months} months = ${ru.spotify_premium_years} years (list price $${ru.list_api_usd})`);
  console.log(`reading nonstop  ${ru.reading_days_nonstop} days   typing: ${ru.typing_hours} hours`);
  console.log(`war and peace    ${ru.war_and_peace_full} (all tokens), ${ru.war_and_peace_output} (output only)`);
  console.log(`units            ${ru.units.map((u) => u.text).join(' | ')}`);
  console.log('\n=== CARD 12: TOP 4 AWARDS ===');
  for (const a of awards.awards) console.log(`${String(a.score).padStart(5)}  ${a.title.padEnd(20)} ${a.detail}  [${a.icon}]`);
  console.log(`earned ${awards.earned_count} of ${awards.pool_size}: ${awards.earned.map((a) => `${a.id} ${a.score}`).join(', ')}\n`);

  // card 9, against the payload's own counts
  assert.deepEqual(rhythm.weekdays.map((d) => d.count), [924, 936, 900, 927, 822, 517, 692]);
  assert.deepEqual(rhythm.busiest_weekday, { name: 'Tuesday', short: 'Tue', index: 1, count: 936, share_pct: 16.4 });
  assert.equal(rhythm.weekend_pct, sample.prompts.weekend_pct);
  assert.equal(rhythm.total, sample.prompts.total_human_prompts);
  assert.deepEqual(Object.values(rhythm.time_bands).map((b) => b.count), [1282, 2550, 1780, 106]);
  assert.equal(Object.values(rhythm.time_bands).reduce((a, b) => a + b.count, 0), sample.prompts.total_human_prompts);
  assert.equal(rhythm.peak_hour, sample.prompts.peak_hour_local);
  assert.equal(rhythm.rhythm_label, 'Daylight Grinder');
  assert.equal(rhythm.estimated, false);

  // card 10
  assert.equal(we.human_words, Math.round(5718 * ((85 * 1.4) / 5)));
  assert.equal(we.human_words_basis, 'median_estimate');
  assert.equal(we.human_words_exact, false);
  assert.equal(we.ai_words, sample.fun.output_words_est);
  assert.equal(we.ratio_ai_to_human, Math.round(we.ai_words / we.human_words));
  assert.equal(we.longest_prompt_chars, 26372);
  assert.equal(we.verdict, 'Short inputs, massive output.');

  // card 11
  assert.equal(ru.spotify_premium_months, Math.round(12049.33 / 11.99));
  assert.equal(ru.spotify_premium_years, 83.7);
  assert.equal(ru.war_and_peace_full, sample.fun.war_and_peace_750k_tokens_all);
  assert.equal(ru.war_and_peace_output, sample.fun.war_and_peace_written_by_ai_output_only);
  assert.equal(ru.reading_days_nonstop, Math.round((we.ai_words / 360000) * 10) / 10);
  assert.equal(ru.typing_hours, Math.round((we.human_words / 3600) * 10) / 10);
  assert.equal(ru.mode, 'tokens');

  // card 12
  assert.equal(awards.awards[0].id, 'delegation_overlord');
  assert.equal(awards.awards[0].detail, '818 subagents spawned');
  assert.equal(award({ awards }, 'echo_chamber').detail, 'Typed "yes" 50 times');
  assert.equal(award({ awards }, 'cache_whisperer').detail, '95.8% cache hit rate');
  assert.equal(award({ awards }, 'bilingual_restraint').detail, '43 EN swears, 0 in Spanish');
  assert.equal(award({ awards }, 'model_tourist').detail, '33 models tried in one year');
  assert.equal(award({ awards }, 'marathon_runner').detail, '28-day streak · 2,247-turn session');
  assert.equal(award({ awards }, 'retry_veteran').detail, '505 prompts with still, wrong, again');
  assert.equal(award({ awards }, 'token_whale').detail, '14.76B tokens processed');
  assert.equal(award({ awards }, 'few_words').detail, '85-char median prompt');
  assert.ok(awards.awards.every((a) => a.earned));
  for (const id of ['three_am_regular', 'potty_mouth', 'polite_survivor', 'weekend_warrior', 'touches_grass', 'monogamous']) {
    assert.equal(award({ awards }, id), undefined, `${id} is not earned`);
  }
});

test('sample payload: exact words passed in win over the estimate', () => {
  const exact = computeEconomyAndUnits(sample, { human_words: 250_000, ai_words: 60_000_000 }).word_economy;
  assert.deepEqual([exact.human_words, exact.human_words_basis, exact.human_words_exact], [250_000, 'exact', true]);
  assert.deepEqual([exact.ai_words, exact.ai_words_exact, exact.ratio_ai_to_human, exact.is_estimate], [60_000_000, true, 240, false]);
  const chars = computeEconomyAndUnits(sample, { total_human_chars: 1_000_000 }).word_economy;
  assert.deepEqual([chars.human_words, chars.human_words_basis, chars.human_words_exact], [200_000, 'chars', false]);
});

test('share link view: exact weekdays travel in the link; older links fall back to the heatmap', async (t) => {
  let hash;
  try {
    hash = await import('../src/hash.mjs');
  } catch (e) {
    return t.skip(`src/hash.mjs did not load: ${e.message}`);
  }
  const packed = hash.packShare(sample);
  const view = hash.unpackShare(packed);
  const { rhythm, economy, awards } = runAll(view, 'share view');
  const full = computeRhythmFromPayload(sample);
  // the link carries the seven weekday counts, so the shared card is the same card
  assert.deepEqual(packed.wd, [924, 936, 900, 927, 822, 517, 692]);
  assert.deepEqual(view.weekday_counts, packed.wd);
  assert.equal(rhythm.basis.weekdays, 'weekday_counts');
  assert.equal(rhythm.unit, 'prompts');
  assert.equal(rhythm.estimated, false);
  assert.deepEqual(rhythm.weekdays, full.weekdays);
  assert.deepEqual(rhythm.busiest_weekday, full.busiest_weekday);
  assert.equal(rhythm.weekend_pct, full.weekend_pct);
  assert.deepEqual(rhythm.time_bands, full.time_bands);
  assert.equal(rhythm.rhythm_label, full.rhythm_label);
  // exact output tokens travel too: the ratio on the shared card is the ratio of the full payload
  assert.equal(view.totals.output_tokens, sample.headline.output_tokens);
  assert.equal(economy.word_economy.ratio_label, computeEconomyAndUnits(sample).word_economy.ratio_label);

  // a link made before the weekly clock existed has no weekday counts: active days per weekday, flagged
  const older = structuredClone(packed);
  delete older.wd;
  older.xt.length = 5;
  const oldView = hash.unpackShare(older);
  const old = computeRhythmFromPayload(oldView);
  assert.equal(oldView.weekday_counts, null);
  assert.equal(old.basis.weekdays, 'heatmap');
  assert.equal(old.unit, 'active_days');
  assert.equal(old.estimated, true);
  assert.equal(old.total, sample.headline.active_days);
  assert.ok(Math.abs(old.weekend_pct - full.weekend_pct) < 2, `heatmap weekend ${old.weekend_pct}% vs ${full.weekend_pct}%`);
  assert.deepEqual(old.time_bands, full.time_bands);
  assert.equal(old.rhythm_label, full.rhythm_label);
  assert.ok(Math.abs(computeEconomyAndUnits(oldView).word_economy.ai_words - computeEconomyAndUnits(sample).word_economy.ai_words) / economy.word_economy.ai_words < 0.01);
  for (const junk of [[1, 2, 3], 'x', { Mon: 3 }, [0, 0, 0, 0, 0, 0, 0], [-1, 'a', null, 2, 3, 4, 5]]) {
    const v = hash.unpackShare({ ...packed, wd: junk });
    assert.ok(v.weekday_counts === null || (v.weekday_counts.length === 7 && v.weekday_counts.every((n) => Number.isInteger(n) && n >= 0)), JSON.stringify(junk));
  }
  // the link rounds tokens to millions and dollars to units: the cards stay within a percent
  const a = economy.word_economy;
  const b = computeEconomyAndUnits(sample).word_economy;
  assert.equal(a.human_words, b.human_words);
  assert.ok(Math.abs(a.ai_words - b.ai_words) / b.ai_words < 0.01);
  assert.equal(economy.real_world_units.war_and_peace_full, sample.fun.war_and_peace_750k_tokens_all);
  assert.deepEqual(awards.awards.map((x) => x.id), computeAwards(sample).awards.map((x) => x.id));
  assert.equal(awards.earned_count, computeAwards(sample).earned_count, 'the link unlocks the same awards as the full payload');
});

// ----------------------------------------------------------------------------- rhythm
test('rhythm: local timestamps, year filter, ISO strings and seconds', () => {
  const at = (month, day, hour) => new Date(2026, month - 1, day, hour, 30).getTime();
  const stamps = [
    at(6, 1, 9), // Mon morning
    at(6, 2, 14), // Tue afternoon
    at(6, 2, 15),
    at(6, 6, 20), // Sat evening
    at(6, 7, 2), // Sun night
    new Date(2026, 5, 3, 10).toISOString(), // Wed morning, as a string
    Math.floor(at(6, 4, 13) / 1000), // Thu afternoon, in seconds
    new Date(2025, 5, 2, 9).getTime(), // another year: dropped
    'not a date',
  ];
  const r = computeRhythm({ timestamps: stamps, year: 2026 });
  assert.deepEqual(r.weekdays.map((d) => d.count), [1, 2, 1, 1, 0, 1, 1]);
  assert.deepEqual(r.weekdays.map((d) => d.short), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
  assert.equal(r.total, 7);
  assert.deepEqual(r.busiest_weekday, { name: 'Tuesday', short: 'Tue', index: 1, count: 2, share_pct: 28.6 });
  assert.equal(r.weekend_pct, 28.6);
  assert.deepEqual(Object.values(r.time_bands).map((b) => b.count), [2, 3, 1, 1]);
  assert.deepEqual(r.basis, { weekdays: 'timestamps', hours: 'timestamps' });
  assert.equal(r.low_sample, true);
  assert.equal(computeRhythm({ timestamps: stamps }).total, 8); // no year: nothing dropped
});

test('rhythm: bands cover every hour once', () => {
  const covered = TIME_BANDS.flatMap((b) => Array.from({ length: b.to - b.from + 1 }, (_, i) => b.from + i)).sort((a, b) => a - b);
  assert.deepEqual(covered, Array.from({ length: 24 }, (_, i) => i));
  const r = computeRhythm({ hourCounts: Array.from({ length: 24 }, (_, h) => h + 1) });
  assert.deepEqual(Object.values(r.time_bands).map((b) => b.count), [57, 93, 129, 21]);
  assert.equal(r.hours_total, 300);
  assert.equal(r.peak_hour, 23);
});

test('rhythm: every label is reachable', () => {
  const hours = (fn) => Array.from({ length: 24 }, (_, h) => fn(h));
  const label = (input) => computeRhythm(input).rhythm_label;
  assert.equal(label({ hourCounts: hours((h) => (h >= 9 && h < 18 ? 100 : 2)) }), 'Daylight Grinder');
  assert.equal(label({ hourCounts: hours((h) => (h >= 18 ? 100 : h >= 12 ? 40 : 2)) }), 'Evening Builder');
  assert.equal(label({ hourCounts: hours((h) => (h >= 18 ? 100 : h < 2 ? 40 : 10)) }), 'Night Shift');
  assert.equal(label({ hourCounts: hours((h) => (h < 5 ? 100 : 20)) }), '3 AM Regular');
  assert.equal(label({ hourCounts: hours(() => 50) }), 'Always On');
  assert.equal(label({ hourCounts: hours((h) => (h >= 9 && h < 18 ? 100 : 2)), weekdayCounts: [10, 10, 10, 10, 10, 40, 40] }), 'Weekend Warrior');
  assert.equal(label({ weekdayCounts: { Sat: 5, Sun: 5, Mon: 1 } }), 'Weekend Warrior');
  assert.equal(label({}), null);
});

test('rhythm: nothing to read gives nulls, not invented weekdays', () => {
  const r = computeRhythm();
  assertClean(r, 'empty rhythm');
  assert.equal(r.total, 0);
  assert.equal(r.busiest_weekday, null);
  assert.equal(r.weekend_pct, null);
  assert.equal(r.rhythm_label, null);
  assert.deepEqual(r.basis, { weekdays: 'none', hours: 'none' });
  // hours alone never turn into weekdays
  const hoursOnly = computeRhythm({ hourCounts: new Array(24).fill(10) });
  assert.equal(hoursOnly.busiest_weekday, null);
  assert.equal(hoursOnly.hours_total, 240);
});

test('rhythm: heatmap fallback puts each day on its weekday', () => {
  // 2026-01-01 is a Thursday: day 0 = Thu, day 2 = Sat, day 3 = Sun, day 4 = Mon
  const r = computeRhythm({ heatmap: { year: 2026, levels: '1034200' } });
  assert.deepEqual(r.weekdays.map((d) => d.count), [1, 0, 0, 1, 0, 1, 1]);
  assert.equal(r.weekend_pct, 50);
  assert.equal(r.unit, 'active_days');
  assert.equal(r.estimated, true);
});

// ----------------------------------------------------------------------------- synthetic users
test('edge: ordinary user fills four awards from the closest ones', () => {
  const r = runAll(basePayload(), 'ordinary');
  assert.equal(r.awards.earned_count, 0);
  assert.ok(r.awards.awards.every((a) => !a.earned && a.score < 50));
  assert.equal(r.rhythm.rhythm_label, 'Daylight Grinder');
});

test('edge: heavy swearer', () => {
  const r = runAll(
    basePayload({
      swear_jar: { total_occurrences: 410, prompts_with_swears: 61, swear_rate_pct: 8.4, one_every_n_prompts: 12, by_lang: [{ lang: 'en', count: 410 }] },
      prompt_audit: { swears: { total_by_language: { en: 410 } }, politeness: { prompts_with_please_or_thanks: 3 }, frustration: { prompts_with_why_fix_or_still: 260 } },
      reflexes: { all_caps_yells: 44, panic_punctuation: 61, retry_loop_count: 240 },
    }),
    'swearer',
  );
  assert.equal(award(r, 'potty_mouth').title, 'Sailor');
  assert.equal(award(r, 'potty_mouth').detail, '1 swear every 12 prompts');
  assert.equal(award(r, 'caps_lock').detail, 'Yelled in ALL CAPS 44 times');
  assert.equal(award(r, 'question_crisis').detail, '61 prompts with ??? or !!!');
  assert.ok(ids(r).includes('potty_mouth'));
  assert.equal(award(r, 'polite_survivor'), undefined);
});

test('edge: ultra-polite user', () => {
  const r = runAll(
    basePayload({
      swear_jar: { total_occurrences: 0, prompts_with_swears: 0, swear_rate_pct: 0, one_every_n_prompts: null, by_lang: [] },
      prompt_audit: { swears: { total_by_language: { en: 0 } }, politeness: { prompts_with_please_or_thanks: 520 }, frustration: { prompts_with_why_fix_or_still: 40 } },
      reflexes: { apologies_count: 88 },
    }),
    'polite',
  );
  assert.equal(award(r, 'polite_survivor').detail, 'More pleases than complaints');
  assert.equal(award(r, 'serial_apologizer').detail, 'Said sorry to an LLM 88 times');
  assert.ok(ids(r).includes('polite_survivor') && ids(r).includes('serial_apologizer'));
  assert.equal(award(r, 'potty_mouth'), undefined);
});

test('edge: 3 AM night owl', () => {
  const hours = [70, 90, 110, 120, 80, 40, 5, 2, 0, 0, 0, 0, 0, 5, 10, 10, 10, 15, 20, 30, 40, 50, 60, 70]; // 837
  const r = runAll(basePayload({ prompts: { total_human_prompts: 837, hourly_local: hours }, peak_chaos: { hourly_prompts_local: hours } }), 'night owl');
  assert.equal(r.rhythm.rhythm_label, '3 AM Regular');
  assert.equal(r.rhythm.peak_hour, 3);
  assert.equal(r.rhythm.time_bands.night.count, 510);
  assert.equal(r.rhythm.time_bands.night.pct, 60.9);
  assert.equal(award(r, 'three_am_regular').detail, '60.9% of prompts after midnight');
  assert.equal(r.awards.awards[0].id, 'three_am_regular');
});

test('edge: weekend warrior, bilingual, monogamous, wall of text', () => {
  const r = runAll(
    basePayload({
      prompts: { weekday_local: { Mon: 60, Tue: 60, Wed: 60, Thu: 60, Fri: 60, Sat: 220, Sun: 210 } },
      top_models: [{ display_name: 'Model A', share_pct: 96.4 }],
      reflexes: { median_chars: 780 },
      prompt_audit: { language: { english: 400, spanish: 300, mixed_en_es: 10, other: {} }, swears: { total_by_language: { en: 2, es: 57 } } },
    }),
    'weekend',
  );
  assert.equal(r.rhythm.rhythm_label, 'Weekend Warrior');
  assert.equal(award(r, 'weekend_warrior').detail, '58.9% of prompts on Sat & Sun');
  assert.equal(award(r, 'bilingual_restraint').detail, '57 ES swears, 2 in English');
  assert.equal(award(r, 'monogamous').detail, '96.4% of the year on one model');
  assert.equal(award(r, 'wall_of_text').detail, 'Median prompt 780 characters');
  assert.equal(r.economy.word_economy.verdict, 'You write essays, it writes libraries.');
});

test('edge: ChatGPT web export (0 tokens, exact words)', () => {
  const hours = [2, 0, 0, 0, 0, 0, 5, 20, 40, 60, 70, 60, 50, 60, 70, 60, 50, 60, 80, 90, 70, 40, 20, 10]; // 917
  const web = {
    schemaVersion: 1,
    meta: { year: 2026 },
    headline: { total_tokens: 0, output_tokens: 0, cache_hit_rate_pct: 0, est_api_cost_usd: 0, models_used: 3, sessions: 310, active_days: 190, days_in_period: 337, longest_streak_days: 12, human_prompts: 917, subagents_spawned: 0, tool_calls: 0 },
    top_models: [{ display_name: 'GPT-6 Astra', share_pct: 82.5, total_tokens: 0 }],
    peak_chaos: { busiest_token_day: null, longest_streak: { days: 12 }, longest_session: { messages: 64 }, hourly_prompts_local: hours, night_owl_pct_00_05: 0.2 },
    heatmap: { year: 2026, levels: '1'.repeat(190), basis: 'prompts' },
    prompts: { total_human_prompts: 917, hourly_local: hours, weekday_local: { Mon: 150, Tue: 140, Wed: 150, Thu: 140, Fri: 130, Sat: 100, Sun: 107 }, total_prompt_chars: 190_000 },
    reflexes: { top_command: { phrase: 'thanks', count: 31 }, median_chars: 140, max_chars: 5100, short_prompts_pct: 6, apologies_count: 3, rollback_count: 0, all_caps_yells: 0, panic_punctuation: 2, retry_loop_count: 12 },
    swear_jar: { total_occurrences: 0, prompts_with_swears: 0, swear_rate_pct: 0, one_every_n_prompts: null, by_lang: [] },
    prompt_audit: { prompts_audited: 917, language: { english: 900, spanish: 0, mixed_en_es: 0, other: {} }, politeness: { prompts_with_please_or_thanks: 140 }, frustration: { prompts_with_why_fix_or_still: 60 } },
    web_export: { source: 'ChatGPT', conversations: 310, user_messages: 917, assistant_messages: 905, words_typed: 31_400, words_received: 412_000 },
  };
  const r = runAll(web, 'web export');
  const we = r.economy.word_economy;
  const ru = r.economy.real_world_units;
  assert.deepEqual([we.human_words, we.human_words_exact, we.ai_words, we.ai_words_exact, we.is_estimate], [31_400, true, 412_000, true, false]);
  assert.equal(we.ratio_ai_to_human, 13);
  assert.equal(we.ratio_label, '1 : 13');
  assert.deepEqual([we.human_novels, we.ai_novels], [0.4, 5.2]);
  assert.equal(ru.mode, 'words');
  assert.deepEqual([ru.list_api_usd, ru.spotify_premium_months, ru.spotify_premium_years, ru.war_and_peace_full, ru.war_and_peace_output], [null, null, null, null, null]);
  assert.equal(ru.reading_hours_nonstop, 27.5);
  assert.equal(ru.typing_hours, 8.7);
  assert.deepEqual(ru.messages, { human: 917, ai: 905, total: 1822, per_active_day: 9.6 });
  assert.deepEqual(ru.units.map((u) => u.key), ['reading', 'typing', 'novels', 'messages']);
  assert.equal(ru.units[0].text, '27 hours of nonstop reading'); // 412,000 words / 250 wpm = 27.47 h
  assert.equal(ru.units[3].text, '1,822 messages sent and received');
  assert.equal(award(r, 'token_whale'), undefined);
  assert.equal(award(r, 'cache_whisperer'), undefined);
  assert.equal(award(r, 'touches_grass'), undefined); // 190 active days
  assert.equal(award(r, 'echo_chamber').detail, 'Typed "thanks" 31 times');
  assert.equal(award(r, 'monogamous').detail, '82.5% of the year on one model');
  assert.equal(award(r, 'polite_survivor').detail, 'More pleases than complaints');
});

test('edge: estimate from chat memory (no tokens, no words, one peak hour)', () => {
  const hourly = new Array(24).fill(0);
  hourly[2] = 1;
  const memory = {
    schemaVersion: 1,
    is_memory_estimate: true,
    meta: { year: 2026 },
    headline: { total_tokens: 0, output_tokens: 0, cache_hit_rate_pct: 0, est_api_cost_usd: 0, models_used: 2, active_days: 150, days_in_period: 337, longest_streak_days: 0, human_prompts: 2400, subagents_spawned: 0 },
    top_models: [{ display_name: 'Claude Opus 5.5', share_pct: 70 }],
    peak_chaos: { longest_streak: { days: 0 }, longest_session: null, hourly_prompts_local: hourly, peak_hour_local: 2, night_owl_pct_22_06: 30, night_owl_pct_00_05: 0 },
    heatmap: null,
    reflexes: { top_command: null, top_commands: [], median_chars: 0, short_prompts_pct: 0, max_chars: 0, apologies_count: 4, rollback_count: 0, all_caps_yells: 0, panic_punctuation: 0, retry_loop_count: 0 },
    swear_jar: { total_occurrences: 6, prompts_with_swears: 6, swear_rate_pct: 0.3, one_every_n_prompts: 400, top_word: null, by_lang: [] },
    prompt_audit: { prompts_audited: 2400, politeness: { prompts_with_please_or_thanks: 300 }, frustration: { prompts_with_why_fix_or_still: 500 }, language: { prompts_with_any_spanish: 0 } },
    web_export: { source: 'Claude', conversations: 0, user_messages: 2400, assistant_messages: 0, words_typed: 0, words_received: 0, is_memory_estimate: true },
  };
  const r = runAll(memory, 'memory estimate');
  assert.equal(r.rhythm.estimated, true);
  assert.equal(r.rhythm.low_sample, true);
  assert.equal(r.rhythm.busiest_weekday, null);
  assert.equal(r.rhythm.weekend_pct, null);
  const we = r.economy.word_economy;
  assert.deepEqual([we.human_words_basis, we.ai_words_basis, we.is_estimate], ['assumed_prompt_length', 'assumed_reply_length', true]);
  assert.deepEqual([we.human_words, we.ai_words], [2400 * 22.4, 2400 * 250]);
  assert.equal(r.economy.real_world_units.mode, 'words');
  // one guessed peak hour is not "100% of prompts after midnight"
  assert.equal(award(r, 'three_am_regular'), undefined);
  assert.ok(!ids(r).includes('three_am_regular'));
});

test('edge: light user touches grass', () => {
  const r = runAll(
    basePayload({
      headline: { total_tokens: 21_000_000, output_tokens: 310_000, est_api_cost_usd: 14.2, active_days: 23, human_prompts: 96, models_used: 2, longest_streak_days: 3 },
      prompts: { total_human_prompts: 96 },
    }),
    'light',
  );
  const grass = award(r, 'touches_grass');
  assert.equal(grass.detail, 'Healthy relationship with sunlight');
  assert.equal(grass.icon, 'sun');
  assert.equal(r.awards.awards[0].id, 'touches_grass');
  assert.equal(award(r, 'token_whale'), undefined);
  const ru = r.economy.real_world_units;
  assert.deepEqual([ru.spotify_premium_months, ru.spotify_premium_years], [1, 0.1]);
  assert.equal(ru.units[0].text, '1 month of Spotify Premium');
  assert.equal(ru.war_and_peace_full, 28);
});

test('edge: empty and broken payloads still give four awards and clean numbers', () => {
  for (const [name, payload] of [
    ['empty', {}],
    ['null', null],
    ['undefined', undefined],
    ['nulls', { headline: { total_tokens: null, output_tokens: null, est_api_cost_usd: null, human_prompts: null, active_days: null }, reflexes: null, swear_jar: null, prompt_audit: null, heatmap: null, peak_chaos: null, web_export: null }],
    ['garbage', { headline: { total_tokens: 'abc', output_tokens: NaN, est_api_cost_usd: Infinity, human_prompts: -5, cache_hit_rate_pct: '95.5' }, reflexes: { median_chars: NaN, top_command: { phrase: null, count: 'x' } }, prompts: { hourly_local: [NaN, -3, 'x'], weekday_local: 7 }, heatmap: { levels: 12 } }],
  ]) {
    const r = runAll(payload, name);
    assert.equal(r.economy.word_economy.ratio_ai_to_human, null, name);
    assert.equal(r.economy.word_economy.verdict, 'Not enough words on record to call it.', name);
    assert.equal(r.rhythm.rhythm_label, null, name);
  }
  const empty = runAll({}, 'empty');
  assert.deepEqual(ids(empty), ['touches_grass', 'monogamous', 'few_words', 'polite_survivor']);
  assert.deepEqual(empty.economy.real_world_units.units, []);
});

// ----------------------------------------------------------------------------- the pool and the files
test('awards: pool of twenty, deadpan titles, plain icon keys', () => {
  assert.equal(AWARD_POOL.length, 20);
  assert.equal(new Set(AWARD_POOL.map((a) => a.id)).size, 20);
  assert.equal(new Set(AWARD_POOL.map((a) => a.title)).size, 20);
  assert.deepEqual(
    AWARD_POOL.map((a) => a.id),
    ['delegation_overlord', 'echo_chamber', 'cache_whisperer', 'bilingual_restraint', 'three_am_regular', 'serial_apologizer', 'ctrl_z', 'monogamous', 'model_tourist', 'wall_of_text', 'few_words', 'potty_mouth', 'polite_survivor', 'weekend_warrior', 'marathon_runner', 'caps_lock', 'question_crisis', 'retry_veteran', 'token_whale', 'touches_grass'],
  );
  for (const a of AWARD_POOL) {
    assert.ok(!THE_ADJ_NOUN.test(a.title), `"${a.title}" is a The-X title`);
    assert.ok(!/^the\b/i.test(a.title), `"${a.title}" opens with The`);
    assert.match(a.icon, /^[a-z]+$/);
    assert.ok(AWARD_ICONS.includes(a.icon));
  }
  for (const label of RHYTHM_LABELS) assert.ok(!/^the\b/i.test(label) && label.split(' ').length <= 3, label);
  // titles describe a habit, never a person
  assert.equal(AWARD_POOL.find((a) => a.id === 'few_words').title, 'Short & Blunt');
  for (const a of AWARD_POOL) assert.doesNotMatch(a.title, /\b(?:man|woman|guy|girl|boy|king|queen|lord|lady|he|she|his|her)\b/i, a.title);
});

test('awards: every award can be earned, each with a clean line', () => {
  const hours = new Array(24).fill(0);
  hours[1] = 300;
  hours[14] = 400;
  const maxed = basePayload({
    headline: { total_tokens: 9e9, subagents_spawned: 300, cache_hit_rate_pct: 97, models_used: 20, longest_streak_days: 40 },
    top_models: [{ share_pct: 91 }],
    prompts: { hourly_local: hours, weekday_local: [10, 10, 10, 10, 10, 30, 30] },
    reflexes: { top_command: { phrase: 'continue', count: 90 }, median_chars: 60, short_prompts_pct: 25, apologies_count: 30, rollback_count: 25, all_caps_yells: 15, panic_punctuation: 18, retry_loop_count: 400 },
    swear_jar: { total_occurrences: 90, swear_rate_pct: 5, one_every_n_prompts: 20 },
    prompt_audit: { language: { english: 400, spanish: 200, mixed_en_es: 0, other: {} }, swears: { total_by_language: { en: 90, es: 1 } }, politeness: { prompts_with_please_or_thanks: 200 }, frustration: { prompts_with_why_fix_or_still: 50 } },
  });
  const earned = new Set(runAll(maxed, 'maxed').awards.earned.map((a) => a.id));
  earned.add(runAll(basePayload({ reflexes: { median_chars: 900 } }), 'wall').awards.earned.find((a) => a.id === 'wall_of_text')?.id);
  earned.add(runAll(basePayload({ headline: { total_tokens: 1e6, active_days: 10 } }), 'grass').awards.earned.find((a) => a.id === 'touches_grass')?.id);
  assert.deepEqual([...earned].sort(), AWARD_POOL.map((a) => a.id).sort());
});

test('awards: a further-past-the-bar value scores higher, and scores stop at 100', () => {
  const score = (subagents) => computeAwards(basePayload({ headline: { subagents_spawned: subagents } })).earned.find((a) => a.id === 'delegation_overlord')?.score;
  assert.equal(score(49), undefined);
  assert.equal(score(50), 50);
  assert.ok(score(200) > score(60));
  assert.equal(score(5_000_000), 100);
});

test('source files: pure ESM that a browser can load', () => {
  for (const name of ['rhythm.mjs', 'economy.mjs', 'awards.mjs']) {
    const code = src(name);
    const imports = [...code.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const spec of imports) assert.match(spec, /^\.\/(?:rhythm|economy)\.mjs$/, `${name} imports ${spec}`);
    assert.ok(!/\bnode:|\brequire\s*\(|\bprocess\.|\bBuffer\b|__dirname|__filename|\bimport\s*\(/.test(code), `${name} uses a Node-only API`);
    assert.ok(!code.includes('—'), `${name} contains an em dash`);
    assert.ok(/^export /m.test(code), `${name} has exports`);
  }
  assert.deepEqual([...src('rhythm.mjs').matchAll(/^\s*import\s/gm)], []);
  assert.deepEqual([...src('economy.mjs').matchAll(/^\s*import\s/gm)], []);
});
