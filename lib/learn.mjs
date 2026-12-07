// Learning loop: the judge model looks back over the accumulated judgment record, proposes notes to append to the rubric, and only notes that pass verification are attached.
//
//   fill in outcomes (what actually happened after each judgment) → pick the useful rows → if the evidence is too thin, record "no change" and stop
//   → show the judge model the table and get note proposals → machine check (evidence rules) → effect (re-judge the cited cases without and with the note)
//   → side effects (reference-question gate) → adopt or reject → record
//
// Safeguards so it does not learn the user's habits:
//  - Rows where the user "ran higher than recommended" cannot be used as evidence. That is a habit, not proof the verdict was wrong.
//  - Notes are only appended to the end of the rubric. They cannot touch the policy (the judge, the one-step margin, how waiting works, family ranks).
//  - Every note has a minimum number of cited cases, an expiry date and a version number, and can be rolled back to an earlier version.

import { sp, readJson, writeJson, readLines, log, cycleLog, setNotice } from './state.mjs';
import { familyOf, recommend, parseVerdict, levelOf, SIZES } from './core.mjs';
import { claudeBin, ask, askAsync } from './cli.mjs';
import { currentLineup } from './lineup.mjs';
import { activeJudge, activeNotes, buildRubric, judgeInput } from './judge.mjs';
import { golden, gateRuns, gateLine } from './gate.mjs';
import { findTranscript, turnsOf, summarizeTurn, sizeClass, caseInput, mtimeOf } from './transcript.mjs';

const now = () => new Date().toISOString();
const isJudgment = (r) => !r.kind && !!r.verdict && !!r.session; // judgment rows written by the hook (not next-task, outcome or switch rows)
const idOf = (r) => r.id || `h${Date.parse(r.ts).toString(36)}`;
const t0Of = (r) => (r.t0 ? Date.parse(r.t0) : Date.parse(r.ts) - (r.ms || 0));

/**
 * Fill in outcomes. For each judgment, read from the transcript what actually happened from that judgment until just before the next judgment in the same session, and append it to the log.
 * (Short replies such as "proceed" in between, and turns woken by the watcher, are bundled into the same chunk.) It does not read the instruction text; it only counts.
 */
export function backfill() {
  const all = readLines(sp('log.jsonl'));
  const done = new Set(all.filter((r) => r.kind === 'outcome').map((r) => r.ref));
  const bySession = {};
  for (const r of all) if (isJudgment(r)) (bySession[r.session] ||= []).push(r);
  let wrote = 0;
  for (const [sid, recs] of Object.entries(bySession)) {
    recs.sort((a, b) => t0Of(a) - t0Of(b));
    if (recs.every((r) => done.has(idOf(r)))) continue;
    const file = recs.map((r) => r.tp).filter(Boolean).pop() || findTranscript(sid);
    if (!file) continue;
    const idle = Date.now() - mtimeOf(file) > 6 * 3600e3;
    let turns = null;
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (done.has(idOf(r)) || r.mid) continue;
      const next = recs[i + 1];
      if (!next && !idle) continue; // for the last judgment we do not yet know whether its turn has ended
      turns ||= turnsOf(file);
      const from = t0Of(r) - 10000, to = next ? t0Of(next) - 10000 : Infinity;
      const mine = turns.filter((t) => { const at = Date.parse(t.at); return at >= from && at < to; });
      if (!mine.length) { log({ kind: 'outcome', ref: idOf(r), session: sid, none: true }); wrote++; continue; }
      const merged = { at: mine[0].at, reqs: mine.flatMap((t) => t.reqs), interjections: mine.reduce((n, t) => n + t.interjections, 0), interrupted: mine.some((t) => t.interrupted) };
      const s = summarizeTurn(merged);
      const work = Math.max(0, s.requests - (r.waited ? 2 : 0)); // a judgment that made the session wait spends two requests on "write the recommendation and start the watcher"
      log({ kind: 'outcome', ref: idOf(r), session: sid, ...s, turns: mine.length, size_actual: s.requests ? sizeClass(work) : null, prev: next?.verdict?.prev ?? null });
      wrote++;
    }
  }
  return wrote;
}

/** Pairs judgment rows with outcomes to make table rows. */
export function table(cfg, lineup) {
  const all = readLines(sp('log.jsonl'));
  const out = new Map(all.filter((r) => r.kind === 'outcome' && !r.none).map((r) => [r.ref, r]));
  const rows = [];
  for (const r of all) {
    if (!isJudgment(r)) continue;
    const o = out.get(idOf(r));
    if (!o || !o.ran?.model || !lineup.order.includes(r.verdict.model)) continue;
    const rec = recommend(r.verdict, lineup, cfg);
    const ranFam = familyOf(o.ran.model, cfg);
    const ranL = cfg.families.includes(ranFam) ? levelOf({ model: ranFam, effort: o.ran.effort }, lineup, cfg) : null;
    const recL = levelOf(rec, lineup, cfg), fitL = levelOf(r.verdict, lineup, cfg);
    const rel = ranL == null || recL == null ? null : ranL > recL ? 'above' : ranL === recL ? 'at' : 'below';
    const clean = !o.mixed && !o.interrupted && o.stop === 'end_turn';
    rows.push({
      id: idOf(r), ts: r.ts, session: r.session, tp: r.tp || null, t0: new Date(t0Of(r)).toISOString(), why: r.verdict.why || '',
      fit: r.verdict, rec, ran: { model: ranFam, effort: o.ran.effort }, rel, fitL, ranL,
      size_pred: r.verdict.size || null, size_actual: o.size_actual, requests: o.requests, prev: o.prev,
      // a row that counts as evidence of sufficiency: it ran at or below the recommendation, the turn ended properly, and the next instruction showed a reaction
      label: rel && rel !== 'above' && clean && (o.prev === 'ok' || o.prev === 'redo') ? (o.prev === 'ok' ? 'sufficient' : 'insufficient') : null,
    });
  }
  return rows;
}

const SYSTEM = (minCases) => `You are the reviewer who looks back over the judgment record of model-compass. You receive a table of the verdicts the judge gave over the past period and what actually happened afterwards.
Task: propose 0 to 2 "notes" to append to the end of the rubric. The judge reads the notes from the next judgment on.

Rules:
- Only two kinds of note are allowed.
  size: some kind of instruction turned out bigger or smaller than its predicted size.
  fit: some kind of instruction was fine with a lower value than the verdict (next reaction ok), or it ran at or below the recommendation and had to be redone (next reaction redo).
- A fit note may cite only rows whose "evidence" column is sufficient or insufficient. Rows that ran higher than recommended (above) are only the user's habit, not proof that the verdict was wrong.
- Each note must cite at least ${minCases} rows that point the same way. If there are not enough, do not propose it. Proposing nothing is also a correct answer.
- Write a note as a general rule about "a kind of instruction". Leave out names of people, files and projects. One English sentence, under 140 characters.
- You cannot touch the policy. Do not write about who the judge is, the one-step margin, how waiting works, or the model ranking.
- If a note attached now conflicts with this table, put its id in drop.

Output only one JSON object:
{"notes":[{"text":"…","kind":"size|fit","expect":"size_up|size_down|model_up|model_down|effort_up|effort_down","cases":["row id"]}],"drop":["note id"],"summary":"one sentence"}`;

const fmt = (v) => `${v.model}·${v.effort}`;
const tableText = (rows, notes) => `[Notes attached now]\n${notes.length ? notes.map((n) => `${n.id}: ${n.text}`).join('\n') : '(none)'}\n\n[Table] id | verdict reason | verdict | recommended | actually ran | vs recommendation | evidence | predicted size | actual size (requests) | next reaction\n${rows.map((r) => `${r.id} | ${r.why} | ${fmt(r.fit)} | ${fmt(r.rec)} | ${fmt(r.ran)} | ${r.rel ?? '?'} | ${r.label ?? '-'} | ${r.size_pred ?? '?'} | ${r.size_actual ?? '?'}(${r.requests}) | ${r.prev ?? '?'}`).join('\n')}`;

const oneLine = (s, n) => String(s || '').replace(/[`"\\]/g, "'").replace(/\s+/g, ' ').trim().slice(0, n);
const EXPECT = ['size_up', 'size_down', 'model_up', 'model_down', 'effort_up', 'effort_down'];

/** Machine check: does the note follow the evidence rules (no model call)? Returns a rejection reason or null. */
export function checkNote(note, rows, cfg) {
  if (!note || typeof note.text !== 'string' || note.text.trim().length < 8) return 'no text';
  if (!['size', 'fit'].includes(note.kind) || !EXPECT.includes(note.expect)) return 'wrong kind or direction';
  if ((note.kind === 'size') !== note.expect.startsWith('size')) return 'kind and direction do not match';
  // Policy words. \bjudge\b matches the noun (and the bare verb) but not "judged" or "judgment", which a reviewer writes naturally about verdicts.
  // Margin and config are narrowed to their policy sense, so everyday words such as a CSS margin or a config file do not trip it.
  if (/\bjudge\b|one-step margin|\bmargin(?: step|_steps)|one (?:effort )?step (?:up|above|higher)|\bwait|\brank|config\.json|\bpolicy\b/i.test(note.text)) return 'touches policy';
  const byId = new Map(rows.map((r) => [r.id, r]));
  const cited = [...new Set(Array.isArray(note.cases) ? note.cases : [])].map((id) => byId.get(id)).filter(Boolean);
  if (cited.length < cfg.loops.note_min_cases) return `too few cited cases: ${cited.length} (minimum ${cfg.loops.note_min_cases})`;
  const agree = cited.filter((r) => {
    if (note.kind === 'size') {
      const a = SIZES.indexOf(r.size_actual), p = SIZES.indexOf(r.size_pred);
      return a >= 0 && p >= 0 && (note.expect === 'size_up' ? a > p : a < p);
    }
    if (!r.label) return false; // rows that ran higher than recommended are not evidence
    return note.expect.endsWith('_down') ? r.label === 'sufficient' && r.ranL < r.fitL : r.label === 'insufficient';
  }).length;
  if (agree < cfg.loops.note_min_cases || agree / cited.length < 2 / 3) return `of ${cited.length} cited cases, only ${agree} point that way`;
  return null;
}

/**
 * Measures a note's effect. It re-judges the cited cases now, once with "the rubric without this note" and once with "the rubric with this note",
 * and counts whether the note moved the verdict the way the note says.
 * It does not compare with the old verdicts in the log, because other notes attached in between and run-to-run noise get mixed in
 * (measured 2026-12-05: a note the judge did not follow was counted as "moved" thanks to another note attached earlier, and passed).
 * refs: [{ file, at }]  others: the other notes, without this one  Returns { tried, moved }
 */
export async function noteEffect(note, refs, who, lineup, cfg, others, budget) {
  const bin = claudeBin();
  const systems = [buildRubric(lineup, cfg, others), buildRubric(lineup, cfg, [...others, note])];
  let tried = 0, moved = 0;
  for (const ref of (refs || []).slice(0, 6)) {
    const inp = ref?.file && caseInput(ref.file, ref.at);
    if (!inp || (budget && budget.left <= 0)) continue;
    const [a, b] = await Promise.all(systems.map((system) => askAsync({ bin, model: who.id, effort: who.effort, system, input: judgeInput(inp.prompt, inp.lastText), shape: who.shape || 'clean', timeoutMs: 90000 })));
    if (budget) budget.left -= (a.cost || 0) + (b.cost || 0);
    const x = a.ok ? parseVerdict(a.text, lineup) : null, y = b.ok ? parseVerdict(b.text, lineup) : null;
    if (!x || !y) continue;
    tried++;
    if (note.kind === 'size') {
      const p = SIZES.indexOf(x.size), q = SIZES.indexOf(y.size);
      if (p >= 0 && q >= 0 && (note.expect === 'size_up' ? q > p : q < p)) moved++;
    } else {
      const p = levelOf(x, lineup, cfg), q = levelOf(y, lineup, cfg);
      if (p != null && q != null && (note.expect.endsWith('_up') ? q > p : q < p)) moved++;
    }
  }
  return { tried, moved };
}

/** Can it be called effective: at least two cases were re-judged, and at least half of them moved the way the note says. */
export const effective = (e) => e.tried >= 2 && e.moved / e.tried >= 0.5;

/** Pushes the current notes version into history and writes a new version. */
function saveNotes(notes, why) {
  const l = readJson(sp('learned.json'), { version: 0, notes: [], history: [] });
  const next = { version: (l.version || 0) + 1, at: now(), why, notes, history: [...(l.history || []), { version: l.version || 0, at: l.at || null, notes: l.notes || [] }].slice(-20) };
  writeJson(sp('learned.json'), next);
  return next;
}

/** Rolls back to the previous version. */
export function rollbackNotes() {
  const l = readJson(sp('learned.json'), null);
  const prev = l?.history?.[l.history.length - 1];
  if (!prev) return null;
  const next = { version: (l.version || 0) + 1, at: now(), why: `rollback: to version ${prev.version}`, notes: prev.notes || [], history: [...l.history.slice(0, -1), { version: l.version, at: l.at, notes: l.notes }].slice(-20) };
  writeJson(sp('learned.json'), next);
  cycleLog({ kind: 'learn', result: 'rollback', to: prev.version });
  return next;
}

/**
 * One cycle. opts: { force = run ignoring the schedule and the evidence minimum (for rehearsal), propose = verify this proposal instead of asking the judge model (for rehearsal) }
 */
export async function learnCycle(cfg, opts = {}) {
  const st = readJson(sp('cycle.json'), {});
  const lineup = currentLineup(cfg);
  const rec = { kind: 'learn' };
  rec.backfilled = backfill();
  const rows = table(cfg, lineup);
  const since = st.last_learn || '';
  const fresh = rows.filter((r) => r.ts > since);
  const useful = (r) => r.label || (r.size_pred && r.size_actual && r.size_pred !== r.size_actual);
  rec.rows = rows.length; rec.fresh = fresh.length; rec.useful = fresh.filter(useful).length;
  rec.above = rows.filter((r) => r.rel === 'above').length; // rows that ran higher than recommended (not learned from)

  // expired notes are dropped
  const l = readJson(sp('learned.json'), { version: 0, notes: [] });
  const live = activeNotes();
  if ((l.notes || []).length !== live.length) { saveNotes(live, 'expired'); rec.expired = l.notes.length - live.length; }

  // A cycle that skipped the review for lack of evidence does not move last_learn (so evidence keeps accumulating). It only records when it tried.
  const finish = (result, extra = {}, analyzed = false) => {
    Object.assign(rec, { result, ...extra });
    cycleLog(rec);
    writeJson(sp('cycle.json'), { ...readJson(sp('cycle.json'), {}), last_learn_try: now(), ...(analyzed ? { last_learn: now() } : {}) });
    return rec;
  };
  if (!opts.force && rec.useful < cfg.loops.learn_min_cases) return finish('no-change', { why: `${rec.useful} useful new rows (minimum ${cfg.loops.learn_min_cases}). Not enough evidence, so nothing changes.` });

  const who = activeJudge(cfg, lineup);
  const base = readJson(sp('baseline.json'), null);
  if (!base) return finish('no-change', { why: 'No baseline yet (the upgrade loop measures it first).' });
  const budget = { left: cfg.loops.cycle_budget_usd };
  const view = rows.slice(-120);

  // get a proposal
  let proposal = opts.propose;
  if (!proposal) {
    // The review takes much longer than one judgment (measured 2026-12-05: over 4 minutes to look at 17 rows at the deepest effort). It runs in the background, so it waits generously.
    const effort = cfg.loops.review_effort && cfg.loops.review_effort !== 'auto' ? cfg.loops.review_effort : who.effort;
    const a = ask({ bin: claudeBin(), model: who.id, effort, system: SYSTEM(cfg.loops.note_min_cases), input: tableText(view, live), shape: who.shape || 'clean', timeoutMs: cfg.loops.review_timeout_seconds * 1000 });
    budget.left -= a.cost || 0;
    rec.review = { effort, ms: a.ms, cost: a.cost ?? null, out_tokens: a.usage?.output_tokens ?? null };
    if (!a.ok) return finish('error', { why: `${a.kind}: ${a.error}` });
    try { proposal = JSON.parse(a.text.slice(a.text.indexOf('{'), a.text.lastIndexOf('}') + 1)); } catch { return finish('error', { why: 'could not read the proposal', raw: a.text.slice(0, 200) }); }
    rec.summary = oneLine(proposal.summary, 200);
  }

  // verification, one note at a time (evidence rules → effect → side effects)
  const items = golden();
  const byId = new Map(view.map((r) => [r.id, r]));
  let keep = live.filter((n) => !(proposal.drop || []).includes(n.id));
  rec.dropped = live.length - keep.length;
  rec.adopted = []; rec.rejected = [];
  for (const raw of (proposal.notes || []).slice(0, 2)) {
    const note = { ...raw, text: oneLine(raw?.text, 160) };
    const bad = checkNote(note, view, cfg);
    if (bad) { rec.rejected.push({ text: note.text, why: bad }); continue; }
    // Effect (the cheap check first): does this note move the verdicts of the cited cases the way it says? A note the judge does not follow fails here.
    const refs = [...new Set(note.cases)].map((id) => byId.get(id)).filter(Boolean).map((r) => ({ file: r.tp || findTranscript(r.session), at: r.t0 }));
    const cited = await noteEffect(note, refs, who, lineup, cfg, keep, budget);
    if (!effective(cited)) {
      rec.rejected.push({ text: note.text, rechecked: cited, why: cited.tried < 2 ? `could not re-judge the cited cases, so the effect was not confirmed (${cited.tried} cases)` : `no effect: re-judged ${cited.tried} cited cases without and with the note, and only ${cited.moved} moved the way the note says` });
      continue;
    }
    // Side effects: with the note attached, do the reference-question verdicts stay within the baseline? A note that shakes verdicts across the board fails here.
    const cand = [...keep, note];
    const { res } = await gateRuns({ who, lineup, cfg, notes: cand, items, baseline: base, mode: 'drift', budget });
    if (!res.pass) { rec.rejected.push({ text: note.text, rechecked: cited, why: gateLine(res) }); continue; }
    keep = [...keep, { id: `n${(l.version || 0) + 1}-${rec.adopted.length + 1}`, text: note.text, kind: note.kind, expect: note.expect, cases: note.cases.length, refs: refs.slice(0, 4), adopted: now(), expires: new Date(Date.now() + cfg.loops.note_ttl_days * 86400e3).toISOString(), rechecked: cited }];
    rec.adopted.push({ text: note.text, cases: note.cases.length, ids: note.cases.slice(0, 8), gate: gateLine(res), rechecked: cited });
  }
  keep = keep.slice(-cfg.loops.max_notes);
  rec.spent = +(cfg.loops.cycle_budget_usd - budget.left).toFixed(4);
  if (!rec.adopted.length && !rec.dropped) return finish('no-change', { why: rec.rejected.length ? 'The proposals did not pass verification.' : 'The judge model saw nothing to change.' }, true);
  const saved = saveNotes(keep, `learning: adopted ${rec.adopted.length}, dropped ${rec.dropped}`);
  if (rec.adopted.length) setNotice('learned', `model-compass looked back over ${rows.length} past judgments and attached ${rec.adopted.length} note(s) to the rubric (version ${saved.version}): ${rec.adopted.map((a) => `"${a.text}"`).join(' / ')}. To undo: --rollback-notes.`, 'info', 72);
  return finish('changed', { version: saved.version }, true);
}

/** Keeps only the cases (cases seen are stored even in cycles where the notes did not change). */
export function keepCases(cfg) {
  const lineup = currentLineup(cfg);
  const rows = table(cfg, lineup);
  const cases = readJson(sp('cases.json'), { cases: [] }).cases;
  const have = new Set(cases.map((c) => c.id));
  let n = 0;
  for (const r of rows) if (r.label && !have.has(r.id)) { cases.push({ id: r.id, session: r.session, transcript: r.tp, at: r.t0, label: r.label, ran: r.ran, fit: r.fit }); n++; }
  if (n) writeJson(sp('cases.json'), { cases: cases.slice(-200) });
  return n;
}
