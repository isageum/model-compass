// Upgrade loop: checks whether the lineup changed, moves the judge to the current highest seat, and measures again after the move.
//
//   read the lineup → record what changed → (hold unknown families aside and notify) → pick the candidate judge → actually call it
//   → answer the reference questions → gate → promote or hold → measure the baseline again → re-verify learned notes and seen cases → record
//
// Only two places need a person: ranking a family seen for the first time (policy), and whether to accept a candidate the gate blocked anyway.

import { createHash } from 'crypto';
import { sp, readJson, writeJson, cycleLog, setNotice, clearNotice, activeNotices, policyHash, ROOT } from './state.mjs';
import { rankOf, cmpRank, familyOf, parseVerdict, levelOf } from './core.mjs';
import { claudeBin, initialize, helpFlags, cliVersion, ask, SHAPE_ORDER } from './cli.mjs';
import { normalize, currentLineup, diffLineup } from './lineup.mjs';
import { buildRubric, judgeInput, activeNotes, wantedSeat } from './judge.mjs';
import { golden, rubricHash, runGolden, makeBaseline, gate, gateRuns, gateLine, complete } from './gate.mjs';
import { caseInput } from './transcript.mjs';
import { noteEffect, effective } from './learn.mjs';
import { join } from 'path';

const now = () => new Date().toISOString();
const seat = (j) => `${j.id}·${j.effort}`;
const goldenHash = (items) => createHash('sha1').update(JSON.stringify(items)).digest('hex').slice(0, 12);
const advise = () => join(ROOT, 'advise.mjs');

/** Relation between the candidate and the current judge. up = higher (the policy says switch), down = lower, same, effort-gone = the effort in use disappeared, policy = the policy changed. */
export function relation(cand, inc, lineup, cfg) {
  const a = rankOf(cand.id, cfg), b = rankOf(inc.id, cfg);
  if (!b) return 'policy';
  if (!a) return 'down';
  const c = cmpRank(a, b);
  if (c) return c > 0 ? 'up' : 'down';
  const ladder = lineup.families[familyOf(cand.id, cfg)]?.efforts || [];
  const i = ladder.indexOf(cand.effort), k = ladder.indexOf(inc.effort);
  if (k < 0) return 'effort-gone';
  return i > k ? 'up' : i < k ? 'down' : 'same';
}

/** Actually calls the candidate once. Tries the clean shape first and returns the shape that worked. */
export function probe(who, lineup, cfg) {
  const bin = claudeBin();
  const system = buildRubric(lineup, cfg, []);
  let last = null;
  for (const shape of SHAPE_ORDER) {
    const r = ask({ bin, model: who.id, effort: who.effort, system, input: judgeInput('Fix the two typos in the first paragraph of the README.', ''), shape, timeoutMs: 90000 });
    last = r;
    if (r.ok && parseVerdict(r.text, lineup)) return { ok: true, shape, cost: r.cost || 0, ms: r.ms };
    if (r.ok) return { ok: false, kind: 'unparsed', error: r.text.slice(0, 80), cost: r.cost || 0 };
    if (r.kind !== 'flag') break;
  }
  return { ok: false, kind: last?.kind, error: last?.error, cost: last?.cost || 0 };
}

/** Measures the baseline. If the spending limit leaves fewer than two complete runs, nothing is written and it returns null (measured again next cycle). */
async function buildBaseline(who, lineup, cfg, items, first, budget) {
  const runs = (first || []).filter(complete);
  while (runs.length < cfg.loops.baseline_runs && budget.left > 0) {
    const r = await runGolden({ who, lineup, cfg, notes: [], items, budget });
    if (complete(r)) runs.push(r); else break;
  }
  if (runs.length < 2) return null;
  const b = { ...makeBaseline(runs, { hash: rubricHash(lineup, cfg, []), golden: goldenHash(items) }), checked: now() };
  writeJson(sp('baseline.json'), b);
  return b;
}

function promote(cand, shape, inc, why) {
  const j = {
    id: cand.id, effort: cand.effort, shape, since: now(),
    previous: inc ? { id: inc.id, effort: inc.effort } : null,
    history: [...(inc?.history || []), { at: now(), from: inc ? seat(inc) : null, to: seat(cand), why }].slice(-30),
  };
  writeJson(sp('judge.json'), j);
  return j;
}

/**
 * Re-verifies the learned notes against the new judge and new baseline (bumps the version and keeps the old one in history).
 *  1) Side effects: with all notes attached, answer the reference questions; if that strays from the new baseline, drop them all (the next learning cycle relearns from the record).
 *  2) Effect: for each note, re-judge its cited cases without and with it. If the new judge gives the same verdict without the note, the note is no longer needed, so only that one is dropped.
 *     A note whose cited cases can no longer be checked (their transcripts were deleted) is kept until it expires.
 */
async function recheckNotes(who, lineup, cfg, items, baseline, budget) {
  const notes = activeNotes();
  if (!notes.length) return null;
  const { res } = await gateRuns({ who, lineup, cfg, notes, items, baseline, mode: 'drift', budget });
  const l = readJson(sp('learned.json'), { version: 0, notes: [], history: [] });
  const retire = (keep, why) => writeJson(sp('learned.json'), { version: l.version + 1, at: now(), why, notes: keep, history: [...(l.history || []), { version: l.version, at: l.at, notes: l.notes, retired: now(), why }].slice(-20) });
  if (!res.pass) {
    retire([], `failed the gate with the new judge: ${gateLine(res)}`);
    setNotice('notes-retired', `After the judge changed, ${notes.length} learned note(s) failed verification and were dropped. The next learning cycle will relearn from the record.`, 'info');
    return { notes: notes.length, kept: false, retired: notes.length, line: gateLine(res) };
  }
  let keep = notes;
  const effects = [];
  for (const n of notes) {
    if (!n.refs?.length) { effects.push({ id: n.id, tried: 0, moved: 0 }); continue; }
    const e = await noteEffect(n, n.refs, who, lineup, cfg, keep.filter((x) => x.id !== n.id), budget);
    effects.push({ id: n.id, ...e });
    if (e.tried >= 2 && !effective(e)) keep = keep.filter((x) => x.id !== n.id);
  }
  const retired = notes.length - keep.length;
  if (retired) {
    retire(keep, `dropped ${retired} note(s) that have no effect on the new judge`);
    setNotice('notes-retired', `After the judge changed, ${retired} of ${notes.length} learned note(s) were dropped because the new judge no longer needs them (it gives the same verdict without them).`, 'info');
  }
  return { notes: notes.length, kept: true, retired, effects, line: gateLine(res) };
}

/** Asks the new judge about the cases seen: judging higher than what was actually enough, or at or below what fell short, is a contradiction. */
function recheckCases(who, lineup, cfg, limit = 12) {
  const cases = readJson(sp('cases.json'), { cases: [] }).cases.slice(-limit);
  const bin = claudeBin();
  const system = buildRubric(lineup, cfg, activeNotes());
  let n = 0, contra = 0, cost = 0;
  for (const c of cases) {
    const inp = caseInput(c.transcript, c.at);
    if (!inp) continue;
    const r = ask({ bin, model: who.id, effort: who.effort, system, input: judgeInput(inp.prompt, inp.lastText), shape: who.shape || 'clean', timeoutMs: 90000 });
    cost += r.cost || 0;
    const v = r.ok ? parseVerdict(r.text, lineup) : null;
    if (!v) continue;
    n++;
    const ran = levelOf({ model: familyOf(c.ran.model, cfg), effort: c.ran.effort }, lineup, cfg);
    const fit = levelOf(v, lineup, cfg);
    if (ran == null || fit == null) { n--; continue; }
    if ((c.label === 'sufficient' && fit > ran) || (c.label === 'insufficient' && fit <= ran)) contra++;
  }
  return { n, contra, cost: +cost.toFixed(4) };
}

/**
 * One cycle. opts: { force = always measure the baseline again, accept = a person accepted the held candidate }
 * Returns the line written to the loop record.
 */
export async function upgradeCycle(cfg, opts = {}) {
  const st = readJson(sp('cycle.json'), {});
  const budget = { left: cfg.loops.cycle_budget_usd };
  const bin = claudeBin();
  const rec = { kind: 'upgrade', steps: [] };
  const step = (name, data) => rec.steps.push({ step: name, ...data });

  // 1. read the lineup
  const old = readJson(sp('lineup.json'), null);
  const resp = initialize(bin);
  let lineup;
  if (!resp) {
    st.lineup_fail = (st.lineup_fail || 0) + 1;
    if (st.lineup_fail >= 3) setNotice('lineup-read', `model-compass could not read the model list from Claude Code ${st.lineup_fail} times in a row. Judging continues with the previous list. To check: node "${advise()}" --report`, 'hold');
    lineup = currentLineup(cfg);
    step('lineup', { ok: false, fails: st.lineup_fail, using: lineup?.source });
  } else {
    const seed = readJson(join(ROOT, 'seed-lineup.json'), {});
    lineup = normalize(resp, cfg, { bin, cli: cliVersion(bin), flags: helpFlags(bin), defaults: seed.default_effort || {} });
    const diff = diffLineup(old, lineup);
    writeJson(sp('lineup.json'), lineup);
    st.lineup_fail = 0;
    clearNotice('lineup-read');
    step('lineup', { ok: true, cli: lineup.cli, diff });
    const cli = diff.find((d) => d.kind === 'cli');
    const added = diff.find((d) => d.kind === 'flags-added')?.flags || [], gone = diff.find((d) => d.kind === 'flags-gone')?.flags || [];
    if (cli && (added.length || gone.length)) {
      setNotice('cli-changed', `Claude Code changed from ${cli.from} to ${cli.to}.${added.length ? ` ${added.length} new option(s): ${added.slice(0, 8).join(', ')}.` : ''}${gone.length ? ` Removed options: ${gone.slice(0, 8).join(', ')}.` : ''} model-compass has finished checking itself.`, 'info', 72);
    }
  }
  if (!lineup?.order?.length) { cycleLog({ ...rec, result: 'no-lineup' }); writeJson(sp('cycle.json'), { ...st, last: now(), bin, policy: policyHash(cfg) }); return rec; }

  // 2. unknown families: hold them aside without ranking them
  const unknown = lineup.unknown || [];
  for (const n of activeNotices()) if (n.key.startsWith('unknown-family:') && !unknown.some((u) => `unknown-family:${u.guess}` === n.key)) clearNotice(n.key);
  for (const u of unknown) setNotice(`unknown-family:${u.guess}`, `A new model family "${u.guess}" (${u.id}) appears in the Claude Code list. model-compass does not rank families on its own, so it is left out of recommendations for now. To include it, add "${u.guess}" to families (lowest first) in ~/.claude/model-compass/config.json (if that file does not exist, copy the plugin's config.json there); to leave it out, add it to exclude.`, 'hold');
  if (unknown.length) step('unknown-family', { held: unknown.map((u) => u.id) });

  // 3. pick the candidate
  const items = golden();
  const want = wantedSeat(cfg, lineup);
  const cand = { id: want.id, effort: want.effort };
  let inc = readJson(sp('judge.json'), null);
  let base = readJson(sp('baseline.json'), null);
  const baseOk = () => base && base.hash === rubricHash(lineup, cfg, []) && base.golden === goldenHash(items) && base.who?.id === inc?.id && base.who?.effort === inc?.effort;
  let rel = inc ? relation(cand, inc, lineup, cfg) : 'first';
  if (want.pinned && rel === 'down') rel = 'policy'; // a seat a person pinned in the policy is moved to even if lower (it still goes through the gate's order and floor checks)
  step('seat', { incumbent: inc ? seat(inc) : null, candidate: seat(cand), relation: rel });

  let changed = false;
  if (rel !== 'same') {
    const held = st.held && st.held.seat === seat(cand) && st.held.hash === rubricHash(lineup, cfg, []) && !opts.accept && !opts.force;
    let mustMove = rel === 'effort-gone' || rel === 'policy' || rel === 'first';
    if (rel === 'down') { // move down to a lower candidate only when the current judge can no longer be called
      const alive = probe(inc, lineup, cfg);
      budget.left -= alive.cost || 0;
      step('probe-incumbent', { ok: alive.ok, kind: alive.kind });
      if (alive.ok) { if (alive.shape !== inc.shape) { inc = { ...inc, shape: alive.shape }; writeJson(sp('judge.json'), inc); } }
      else if (['model', 'effort', 'swap'].includes(alive.kind)) mustMove = true;
    }
    if (held) step('candidate', { skipped: 'held', since: st.held.at });
    else if (rel !== 'down' || mustMove) {
      const p = probe(cand, lineup, cfg);
      budget.left -= p.cost || 0;
      step('probe-candidate', { ok: p.ok, shape: p.shape, kind: p.kind, error: p.error });
      if (!p.ok) {
        setNotice('judge-candidate', `Tried calling the new judge candidate ${seat(cand)}, but it failed (${p.kind || 'unknown'}). ${inc ? `Keeping the current judge ${seat(inc)}.` : 'No judge could be set.'} It will be tested again at the next check.`, 'info', 24 * 7);
      } else {
        const who = { ...cand, shape: p.shape };
        const comparable = inc && base && base.golden === goldenHash(items);
        // A higher candidate (or a move forced by a policy or ladder change) is checked on order and floor only. Otherwise it is also checked for drift from the baseline.
        const mode = rel === 'up' || rel === 'first' || rel === 'policy' || rel === 'effort-gone' ? 'sanity' : 'drift';
        const { res, runs } = await gateRuns({ who, lineup, cfg, items, baseline: comparable ? base : null, mode, budget });
        const line = gateLine(res);
        step('gate', { mode, pass: res.pass, checks: res.checks.filter((c) => !c.ok), drift: res.drift, cost: +runs.reduce((n, r) => n + r.cost, 0).toFixed(4) });
        const forced = !res.pass && (opts.accept || (rel === 'down' && mustMove && res.checks.filter((c) => !c.ok).every((c) => c.drift)));
        if (res.pass || forced) {
          const why = opts.accept && !res.pass ? 'accepted by a person' : rel === 'down' ? 'current judge cannot be called' : rel;
          const from = inc ? seat(inc) : null;
          inc = promote(who, p.shape, inc, why);
          base = await buildBaseline(inc, lineup, cfg, items, runs, budget);
          delete st.held;
          clearNotice('judge-candidate'); clearNotice('judge-held');
          changed = true;
          step('promote', { to: seat(inc), why, baseline_runs: base?.runs ?? 0 });
          if (from) setNotice('judge-changed', `model-compass's judge changed from ${from} to ${seat(inc)}${rel === 'down' ? ' (moved down because the previous judge can no longer be called)' : ''}. ${line}${base ? ` Measured the baseline again ${base.runs} times.` : ''}`, 'info', 72);
        } else {
          st.held = { seat: seat(cand), at: now(), hash: rubricHash(lineup, cfg, []), line };
          setNotice('judge-held', `The new judge candidate ${seat(cand)} did not pass the verification gate, so ${inc ? `the current judge ${seat(inc)} stays` : 'no judge could be set'}. ${line} To accept it anyway: node "${advise()}" --accept-judge`, 'hold');
          step('hold', { candidate: seat(cand), line });
        }
      }
    }
  }

  // 4. same seat: restore the shape, measure the baseline again, periodic check
  if (inc && !changed) {
    if (inc.shape !== SHAPE_ORDER[0]) { // see whether the clean shape works again
      const p = probe(inc, lineup, cfg);
      budget.left -= p.cost || 0;
      if (p.ok && p.shape !== inc.shape) { inc = { ...inc, shape: p.shape }; writeJson(sp('judge.json'), inc); clearNotice('judge-shape'); step('shape', { restored: p.shape }); }
      else if (p.ok) setNotice('judge-shape', `Judgment calls are running in the older shape (${inc.shape}). An option seems to have been removed or renamed in Claude Code. Judging works normally.`, 'info', 24 * 7);
    }
    const due = !base?.checked || Date.now() - Date.parse(base.checked) > cfg.loops.recheck_days * 86400e3;
    if (!baseOk() || opts.force) {
      const prev = base && base.golden === goldenHash(items) && base.who?.id === inc.id && base.who?.effort === inc.effort ? base : null;
      const run = await runGolden({ who: inc, lineup, cfg, notes: [], items, budget });
      const res = prev ? gate({ runs: [run], baseline: prev, items, lineup, cfg, mode: 'drift' }) : null;
      base = await buildBaseline(inc, lineup, cfg, items, [run], budget);
      changed = !!base;
      step('rebaseline', { why: opts.force ? 'forced' : 'rubric-or-golden-changed', runs: base?.runs ?? 0, vs_previous: res ? gateLine(res) : null });
    } else if (due) {
      // Even with the lineup unchanged, a model can change quietly. Answer once with the rubric exactly as it is now, learned notes included, and compare with the baseline.
      const { res } = await gateRuns({ who: inc, lineup, cfg, notes: activeNotes(), items, baseline: base, mode: 'drift', budget });
      base.checked = now(); writeJson(sp('baseline.json'), base);
      step('recheck', { pass: res.pass, line: gateLine(res) });
      if (!res.pass) {
        setNotice('judge-drift', `The verdicts of judge ${seat(inc)} drifted from the baseline (the model or the rubric seems to have changed quietly). ${gateLine(res)} Measuring the baseline again.`, 'info', 72);
        const fresh = await buildBaseline(inc, lineup, cfg, items, [], budget);
        if (fresh) { base = fresh; changed = true; }
      }
    }
  }

  // 5. if the judge or the baseline changed: re-verify learned notes and seen cases
  if (inc && changed && base) {
    const n = await recheckNotes(inc, lineup, cfg, items, base, budget);
    if (n) step('notes', n);
    const c = budget.left > 0 ? recheckCases(inc, lineup, cfg) : { n: 0, contra: 0, cost: 0 };
    budget.left -= c.cost;
    if (c.n) {
      step('cases', c);
      if (c.n >= 5 && c.contra / c.n > 0.5) setNotice('cases-contra', `The new judge ${seat(inc)} contradicts ${c.contra} of ${c.n} cases actually seen (judging higher than what was enough, or at or below what fell short). To check: node "${advise()}" --report`, 'hold');
      else clearNotice('cases-contra');
    }
  }

  rec.spent = +(cfg.loops.cycle_budget_usd - budget.left).toFixed(4);
  rec.result = changed ? 'changed' : 'steady';
  cycleLog(rec);
  writeJson(sp('cycle.json'), { ...st, last: now(), bin, last_upgrade: now(), policy: policyHash(cfg) });
  return rec;
}
