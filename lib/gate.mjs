// Verification gate. When the judge or the rubric changes, the reference questions (golden.json) decide whether the change may go in.
//
// The reference questions have no answer key (who knows the right answer?). Instead it looks at three things.
//  1. Order: if a question from an easier tier is judged higher (by two or more effort steps) than a question two or more tiers harder, that is a violation. Any judge must respect this.
//  2. Floor: questions such as a one-line question or a typo fix must not be judged at the highest family. The answers must not collapse into one value either.
//  3. Drift: the same judge answers the same questions several times to measure the noise band (the baseline), and a new candidate is checked for straying beyond that band.
// 1 and 2 catch "wrong"; 3 catches "different".
//  - If the new candidate is a higher model than the current judge (sanity): it passes on 1 and 2 alone, because the policy is that the higher AI's verdict becomes the standard.
//    How much it differs (3) is only measured and reported.
//  - For a candidate that is the same or lower, and when appending learned notes (drift): it must pass 3 as well. Straying from the baseline is not accepted.

import { readFileSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { ROOT } from './state.mjs';
import { parseVerdict, levelOf } from './core.mjs';
import { askAsync, claudeBin } from './cli.mjs';
import { buildRubric, judgeInput } from './judge.mjs';

export const golden = () => JSON.parse(readFileSync(join(ROOT, 'golden.json'), 'utf8')).items;
// Fingerprint of the rubric text. If the text changes by even one character, the baseline is measured again.
export const rubricHash = (lineup, cfg, notes) => createHash('sha1').update(buildRubric(lineup, cfg, notes)).digest('hex').slice(0, 12);

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1)); };

/**
 * Answers the reference questions once. Returns { at, who, items: { id: {model, effort, size, level, ms} | {error} }, cost, median_ms, failed }
 * Calls four questions at a time. If budget.left drops below 0, the remaining questions are skipped (the spending limit).
 */
export async function runGolden({ who, lineup, cfg, notes = [], items = golden(), concurrency = 4, budget = null }) {
  const bin = claudeBin();
  const system = buildRubric(lineup, cfg, notes);
  const out = {};
  let cost = 0;
  const queue = [...items];
  const worker = async () => {
    for (;;) {
      const it = queue.shift();
      if (!it) return;
      if (budget && budget.left <= 0) { out[it.id] = { error: 'budget' }; continue; }
      let r = await askAsync({ bin, model: who.id, effort: who.effort, system, input: judgeInput(it.text, ''), shape: who.shape || 'clean' });
      if (!r.ok && ['timeout', 'api', 'output'].includes(r.kind)) r = await askAsync({ bin, model: who.id, effort: who.effort, system, input: judgeInput(it.text, ''), shape: who.shape || 'clean' });
      if (r.cost) { cost += r.cost; if (budget) budget.left -= r.cost; }
      const v = r.ok ? parseVerdict(r.text, lineup) : null;
      out[it.id] = v ? { model: v.model, effort: v.effort, size: v.size ?? null, level: levelOf(v, lineup, cfg), ms: r.ms } : { error: r.ok ? 'unparsed' : `${r.kind}: ${r.error}`.slice(0, 120) };
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const ok = Object.values(out).filter((x) => !x.error);
  return { at: new Date().toISOString(), who: { id: who.id, effort: who.effort, shape: who.shape || 'clean' }, items: out, cost: +cost.toFixed(4), median_ms: median(ok.map((x) => x.ms)), failed: items.length - ok.length };
}

/** Builds the baseline from several runs: for each question, whether the family was always the same and how much the height varied. */
export function makeBaseline(runs, meta = {}) {
  const ids = Object.keys(runs[0].items);
  const per = {};
  for (const id of ids) {
    const got = runs.map((r) => r.items[id]).filter((x) => x && !x.error);
    const fams = got.map((x) => x.model);
    const count = {};
    for (const f of fams) count[f] = (count[f] || 0) + 1;
    const mode = Object.entries(count).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    per[id] = { family: mode, stable: got.length === runs.length && fams.every((f) => f === mode), level: +mean(got.map((x) => x.level)).toFixed(2), spread: got.length ? Math.max(...got.map((x) => x.level)) - Math.min(...got.map((x) => x.level)) : null, seen: [...new Set(got.map((x) => `${x.model}·${x.effort}`))] };
  }
  const means = runs.map((r) => mean(Object.values(r.items).filter((x) => !x.error).map((x) => x.level)));
  return {
    ...meta, at: new Date().toISOString(), runs: runs.length, who: runs[0].who,
    per, mean_level: +mean(means).toFixed(3), mean_sd: +sd(means).toFixed(3),
    median_ms: median(runs.map((r) => r.median_ms)), cost_per_judgment: +(mean(runs.map((r) => r.cost)) / ids.length).toFixed(4),
  };
}

/**
 * Order violations: the number of pairs where a question two or more tiers lower was judged two or more effort steps higher.
 * A one-step difference (low vs medium) is not counted, because the same judge goes back and forth between runs (noise measured over 5 baseline runs on 2026-12-05).
 */
export function orderViolations(run, items) {
  let n = 0, pairs = 0;
  for (const a of items) for (const b of items) {
    if (b.tier - a.tier < 2) continue;
    const x = run.items[a.id], y = run.items[b.id];
    if (!x || !y || x.error || y.error) continue;
    pairs++;
    if (x.level - y.level >= 2) n++;
  }
  return { n, pairs };
}

/**
 * The gate. runs = the candidate's answers to the reference questions (one run or more). baseline = the current judge's baseline (without it, drift is not measured).
 * mode: 'sanity' = decides on order and floor only, 'drift' = also looks at how far it strays from the baseline.
 * Returns { pass, mode, checks: [{name, ok, value, limit}], drift: {...} }
 */
export function gate({ runs, baseline, items, lineup, cfg, mode }) {
  const g = cfg.gate;
  const checks = [];
  const add = (name, value, limit, ok, drift = false) => checks.push({ name, value, limit, ok, drift });
  const total = items.length * runs.length;
  const failed = runs.reduce((n, r) => n + r.failed, 0);
  add('share of questions whose answer could not be read', +(failed / total).toFixed(3), g.max_parse_fail, failed / total <= g.max_parse_fail);
  const med = median(runs.map((r) => r.median_ms).filter((x) => x != null));
  add('time per judgment (median, ms)', med, g.max_median_ms, med != null && med <= g.max_median_ms);
  const viol = Math.max(...runs.map((r) => orderViolations(r, items).n));
  add('pairs out of order', viol, g.max_order_violations, viol <= g.max_order_violations);
  const topFam = lineup.order[lineup.order.length - 1];
  const floor = items.filter((it) => it.tier <= 1);
  const floorBad = Math.max(...runs.map((r) => floor.filter((it) => r.items[it.id]?.model === topFam).length));
  add('easy questions judged at the highest family', floorBad, 0, lineup.order.length < 2 || floorBad === 0);
  const distinct = Math.min(...runs.map((r) => new Set(Object.values(r.items).filter((x) => !x.error).map((x) => x.level)).size));
  add('number of distinct verdict values', distinct, g.min_distinct_levels, distinct >= g.min_distinct_levels);

  let drift = null;
  if (baseline) {
    // If the candidate answered several times, count it as "changed" only when the family differed in a majority of runs (filters out a one-off fluke).
    const differs = (id, fam) => { const got = runs.map((r) => r.items[id]).filter((x) => x && !x.error); return got.length > 0 && got.filter((x) => x.model !== fam).length > got.length / 2; };
    const flipped = Object.entries(baseline.per).filter(([id, b]) => b.stable && differs(id, b.family)).map(([id]) => id);
    const m = mean(runs.map((r) => mean(Object.values(r.items).filter((x) => !x.error).map((x) => x.level))));
    const shift = +(m - baseline.mean_level).toFixed(3);
    const band = +Math.max(g.max_mean_shift, 3 * (baseline.mean_sd || 0)).toFixed(3);
    const same = Object.keys(baseline.per).filter((id) => { const x = runs[0].items[id]; return x && !x.error && baseline.per[id].seen.includes(`${x.model}·${x.effort}`); }).length;
    drift = { flipped, shift, band, seen_before: +(same / Object.keys(baseline.per).length).toFixed(3) };
    if (mode === 'drift') {
      add('always-same-family questions whose family changed', flipped.length, g.max_family_flips, flipped.length <= g.max_family_flips, true);
      add('shift of the mean height', Math.abs(shift), band, Math.abs(shift) <= band, true);
    }
  }
  return { pass: checks.every((c) => c.ok), mode, checks, drift };
}

/**
 * Answers the reference questions and runs the gate. If only the drift checks failed, it answers once more and looks again with two runs (one fluke does not block).
 * Returns { res, runs }
 */
export async function gateRuns({ who, lineup, cfg, notes = [], items, baseline, mode, budget, first = null }) {
  const runs = [first || await runGolden({ who, lineup, cfg, notes, items, budget })];
  let res = gate({ runs, baseline, items, lineup, cfg, mode });
  const driftOnly = !res.pass && res.checks.filter((c) => !c.ok).every((c) => c.drift);
  if (mode === 'drift' && driftOnly && (!budget || budget.left > 0)) {
    runs.push(await runGolden({ who, lineup, cfg, notes, items, budget }));
    res = { ...gate({ runs, baseline, items, lineup, cfg, mode }), confirmed: true };
  }
  return { res, runs };
}

/** Is a run complete? (A run cut short by the spending limit is not put into the baseline.) */
export const complete = (run) => !Object.values(run.items).some((x) => x.error === 'budget');

/** The gate result as one line (used in the loop record and notices; only numbers go in). */
export function gateLine(res) {
  const bad = res.checks.filter((c) => !c.ok).map((c) => `${c.name} ${c.value} (limit ${c.limit})`);
  const d = res.drift ? ` Versus baseline: ${res.drift.flipped.length} question(s) changed family, mean height ${res.drift.shift >= 0 ? '+' : ''}${res.drift.shift}.` : '';
  return res.pass ? `Gate passed.${d}` : `Gate failed: ${bad.join('; ')}.${d}`;
}
