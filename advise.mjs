// model-compass: a model and effort recommender
//
// -- Why it exists --------------------------------------------------------------
// The harder a task looks to a person (coding, analysis), the more likely they pick the highest model. But what is hard for a person and what is hard for an AI differ.
// So for every instruction, "the highest model available right now" judges which model and effort fit the work, and the answer's first line shows it.
// Whether to switch is the user's call, in the on-screen menu (a session cannot change its own model).
//
// -- Policy (config.json; people set it) -----------------------------------------
// 1. The judge is the highest model at its deepest effort.
// 2. The recommendation is one effort step above the judge's "exact fit". This code adds the step, not the judge. At the top of the ladder it stays.
// 3. Only substantive instructions are judged (short continuations such as "proceed" or "ok" are skipped).
// 4. It never blocks. If the model differs, it writes the recommendation and waits; when the user switches in the menu, it carries on with the original instruction as given.
//
// -- Three loops (they keep going round) -----------------------------------------
//  judging loop    instruction → verdict → one-line recommendation → one line in the log (reason and outcome) → next instruction
//  learning loop   the judge model reviews the log → proposes notes → verification (reference questions, past cases) → adopt or reject → record → used in the next verdicts
//  upgrade loop    Claude Code's lineup (models, efforts, options) changes → detected → judge candidate verified → promoted → baseline, notes and cases re-verified → record
// The hook starts the last two in the background (--cycle). No scheduled job is needed; one hook is enough.
//
//   node advise.mjs --hook            hook entry point (UserPromptSubmit)
//   node advise.mjs --task            judges a next-task description read from standard input (/next-model)
//   node advise.mjs --wait-switch     watches until the model or effort changes (the session's Claude starts it in the background)
//   node advise.mjs --cycle           runs one loop cycle (--force: measure the baseline again, --learn: run learning now too)
//   node advise.mjs --report          shows the current state in plain words
//   node advise.mjs --accept-judge    accepts a judge candidate the gate blocked
//   node advise.mjs --rollback-notes  rolls the learned notes back to the previous version
//   node advise.mjs --self-test       checks the calculation code against problems with known answers
//   echo "instruction" | node advise.mjs --try   judges one instruction (without the hook)

import { readFileSync } from 'fs';
import { spawn } from 'child_process';
import { join } from 'path';
import { ROOT, sp, readJson, writeJson, readLines, log, cycleLog, config, lock, setNotice, clearNotice, activeNotices, noticesFor, sweepSessions, policyHash } from './lib/state.mjs';
import { DEFAULT_LADDER, cap, familyOf, guessFamily, versionOf, rankOf, cmpRank, bump, fitToLadder, shouldJudge, typedPart, isBrief, parseVerdict, recommend, message, matches, shouldStop, shouldShow, waitContext, plainContext, levelOf } from './lib/core.mjs';
import { claudeBin } from './lib/cli.mjs';
import { normalize, currentLineup, seedLineup, topSeat, diffLineup } from './lib/lineup.mjs';
import { judge, activeJudge, activeNotes, buildRubric } from './lib/judge.mjs';
import { readState, findTranscript, findAppRecord, appCurrent, sizeClass, readTail, humanSince } from './lib/transcript.mjs';
import { gate, makeBaseline, orderViolations } from './lib/gate.mjs';
import { upgradeCycle, relation } from './lib/upgrade.mjs';
import { learnCycle, backfill, keepCases, table, checkNote, rollbackNotes } from './lib/learn.mjs';

const ADVISE = join(ROOT, 'advise.mjs');
const now = () => new Date().toISOString();

/** Starts one loop cycle in the background. The hook does not wait for it. Reasons to start one: the check interval passed, the app's claude changed, the policy file changed, a judgment looked wrong. */
function kickCycle(cfg, why = null) {
  if (!cfg.loops.enabled || process.env.MODEL_ADVISOR_NO_CYCLE) return;
  try {
    const st = readJson(sp('cycle.json'), {});
    const due = !st.last || Date.now() - Date.parse(st.last) > cfg.loops.check_hours * 3600e3;
    const reason = why || (st.bin && st.bin !== claudeBin() ? 'binary-changed' : st.policy && st.policy !== policyHash(cfg) ? 'policy-changed' : due ? 'due' : null);
    if (!reason) return;
    if (st.kicked && Date.now() - Date.parse(st.kicked) < 15 * 60e3) return; // just started one
    writeJson(sp('cycle.json'), { ...st, kicked: now(), kick_why: reason });
    spawn(process.execPath, [ADVISE, '--cycle'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {}
}

function tokens(u = {}) {
  return { in: u.input_tokens, out: u.output_tokens, cache_read: u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens };
}

/** When a judgment looked wrong: report what was fixed automatically, and start the loop right away so it reads the lineup again. */
function afterJudge(res, current, cfg, lineup) {
  let why = null;
  if (res.healed?.shape) { why = 'shape-healed'; setNotice('judge-shape', `One option of the judgment call did not work, so the judgment used the older shape (${res.healed.shape}). Judging is fine; it will be tested again at the next check.`, 'info', 24 * 7); }
  if (res.healed?.judge) { why = 'judge-fallback'; setNotice('judge-fallback', `The judge model ${res.healed.was} could not be called, so the previous judge ${res.healed.judge} judged instead. model-compass is reading the lineup again.`, 'info', 24); }
  if (!res.verdict && ['model', 'effort', 'flag', 'swap'].includes(res.kind)) why = `judge-${res.kind}`;
  if (current?.model) {
    const fam = familyOf(current.model, cfg);
    if (!fam) {
      const g = guessFamily(current.model);
      why ||= 'unknown-family';
      setNotice(`unknown-family:${g}`, `This session is running on a model family model-compass does not know, "${g}" (${String(current.model).replace(/[^A-Za-z0-9.\-_\[\]]/g, '')}). model-compass does not rank families on its own. To include it, add "${g}" to families (lowest first) in ~/.claude/model-compass/config.json (if that file does not exist, copy the plugin's config.json there); to leave it out, add it to exclude.`, 'hold');
    } else if (res.judgeId) {
      const a = rankOf(current.model, cfg), b = rankOf(res.judgeId, cfg);
      if (a && b && cmpRank(a, b) > 0) {
        why ||= 'judge-below';
        setNotice('judge-below', `This session's model (${String(current.model).replace(/[^A-Za-z0-9.\-_\[\]]/g, '')}) is higher than the judge (${res.judgeId}). model-compass is reading the lineup again to move the judge up.`, 'info', 24);
      } else clearNotice('judge-below');
    }
  }
  if (why) kickCycle(cfg, why);
}

function hook() {
  if (process.env.MODEL_ADVISOR_CHILD) return;
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  if (input.hook_event_name !== 'UserPromptSubmit') return;
  const cfg = config();
  const sid = input.session_id || 'none';
  const prompt = String(input.prompt || '');
  kickCycle(cfg);
  // The app sometimes sends an instruction with a note in front of it (in a session with linked sessions, almost every time). Strip it and decide on what the person typed.
  const { text: typed, noted } = typedPart(prompt);
  if (!shouldJudge(typed, cfg.min_prompt_chars)) return;
  const lineup = currentLineup(cfg);
  if (!lineup) return;
  const t0 = new Date();
  const st = readState(input.transcript_path, prompt, input.session_id);
  const rec = findAppRecord(sid);
  const app = rec ? appCurrent(rec) : null;
  // The first message another session sent when it started this one is not a person's instruction. It is not judged; only the fact that it was skipped goes into the log (no text).
  if (isBrief(noted, st.fresh, app?.titleSource)) { log({ kind: 'skip', why: 'brief', session: sid }); return; }
  // Current model and effort: from the hook input if it says (it does not today), otherwise the app's session record (same values as the menu, correct right after a switch), otherwise the last response in the transcript.
  const given = input.model ? { model: typeof input.model === 'string' ? input.model : input.model.id, effort: typeof input.effort === 'string' ? input.effort : input.effort?.level ?? null } : null;
  const current = given?.model ? given : app || st.current;
  const res = judge({ prompt: typed, lastText: st.lastText, cfg, lineup }); // the judge gets only what the person typed (a note carries the titles of other sessions)
  const wait = !!rec && shouldStop(res.verdict, current, { lineup, policy: cfg, mode: cfg.block_on || 'model', midTurn: st.midTurn, contextTokens: st.contextTokens ?? (st.fresh ? 0 : null), smallContext: cfg.worth?.small_context_tokens }); // the first instruction of a new session has no conversation to re-read (the cheapest moment to switch); that is not the same as "could not read it"
  // No line for minor work (policy show_on: main). The judgment and the log line still happen: the learning loop can check later whether hiding it was right.
  const show = shouldShow(res.verdict, current, wait, { policy: cfg, show: cfg.show_on });
  log({
    id: `${sid.slice(0, 8)}-${t0.getTime().toString(36)}`, t0: t0.toISOString(), session: sid, tp: input.transcript_path || undefined, ms: res.ms,
    verdict: res.verdict, current: current && { model: current.model, effort: current.effort }, judge: res.judgeId, effort: res.effort, shape: res.shape, cost: res.cost,
    waited: wait, shown: res.verdict && !show ? false : undefined, mid: st.midTurn || undefined, ctx: st.contextTokens ?? undefined, noted: noted || undefined, fresh: st.fresh || undefined,
    healed: res.healed || undefined, error: res.error, tokens: tokens(res.usage || {}),
  });
  afterJudge(res, current, cfg, lineup);

  let msg;
  if (res.verdict) msg = show ? message(res.verdict, current, lineup, cfg) : undefined;
  else if (res.kind === 'auth') msg = '🧭 model-compass: the judge model call failed. Sign in to claude in a terminal (claude auth login).';
  const notes = noticesFor(sid);
  if (!msg && !notes.length) return; // other failures stay quiet; they are in the log
  const extra = notes.length ? `\nAlso, at the very end of your answer, add each notice below on its own line, exactly as written (these are messages from model-compass to the user):\n${notes.map((t) => `🔔 ${t}`).join('\n')}` : '';
  // A notice line (systemMessage) is folded away in the app and not seen. So the session's Claude copies the line into the first line of its answer.
  const ctx = !msg ? `[model-compass] Carry out the user's instruction as usual.${extra}`
    : wait ? waitContext(msg, sid, ADVISE) + extra
      : plainContext(msg) + extra;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ctx } }));
}

/**
 * /next-model entry point: judges the "next task" description that the session's Claude took from the task order, read from standard input.
 * Uses the same judge and the same one-step addition as the on-screen hook. The answer is one line for a person to read (standard output).
 */
function task(sessionId) {
  const text = readFileSync(0, 'utf8').trim();
  if (!text) { console.log('The next-task description is empty.'); return 1; }
  const cfg = config();
  const lineup = currentLineup(cfg);
  const file = findTranscript(sessionId);
  const rec = findAppRecord(sessionId);
  const current = (rec && appCurrent(rec)) || readState(file).current;
  const res = judge({ prompt: text, label: '[The task to do next, which the session\'s Claude took from the already decided task order and summarized. Judge this one task]', cfg, lineup });
  log({ kind: 'next', session: sessionId, ms: res.ms, verdict: res.verdict, current: current && { model: current.model, effort: current.effort }, judge: res.judgeId, shape: res.shape, cost: res.cost, error: res.error, tokens: tokens(res.usage || {}) });
  afterJudge(res, current, cfg, lineup);
  if (!res.verdict) {
    console.log(res.kind === 'auth' ? 'The judge model call failed: run claude auth login in a terminal.' : `Judgment failed (${res.error || 'could not read the answer'}). Log: ~/.claude/model-compass/log.jsonl`);
    return 1;
  }
  console.log(message(res.verdict, current, lineup, cfg));
  for (const t of noticesFor(sessionId || 'none')) console.log(`🔔 ${t}`);
  return 0;
}

/** --wait-switch: checks the app's session record every 2 seconds and exits when the model or effort changes (waking the session's Claude that started it in the background). */
async function waitSwitch(sid, timeoutSec) {
  const cfg = config();
  const rec = findAppRecord(sid);
  const first = rec && appCurrent(rec);
  if (!first) { console.log('direct: the app session record was not found, so there is nothing to watch. Carry out the instruction when the user says "proceed".'); return; }
  const label = (c) => `${cap(familyOf(c.model, cfg)) || c.model}·${c.effort || '?'}`;
  log({ kind: 'wait-start', session: sid, at: label(first) });
  const t0 = Date.now();
  const tf = findTranscript(sid); // whether a person spoke is read from the transcript; only if it cannot be found does it fall back to the app record's timestamp
  const until = t0 + timeoutSec * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    const cur = appCurrent(rec);
    if (!cur) continue;
    if (cur.model !== first.model || cur.effort !== first.effort) {
      log({ kind: 'switched', session: sid, from: label(first), to: label(cur) });
      console.log(`switched: ${label(first)} → ${label(cur)}. Now carry out the user's paused instruction from the start.`);
      return;
    }
    if (tf ? humanSince(readTail(tf, 256 * 1024), t0) : cur.userAt !== first.userAt) { log({ kind: 'wait-direct', session: sid }); console.log('direct: the user sent a message in the meantime. Nothing to do.'); return; }
  }
  log({ kind: 'wait-timeout', session: sid });
  console.log(`timeout: no change in ${Math.round(timeoutSec / 60)} min. Carry out the user's instruction with the current setting (${label(first)}).`);
}

/** One loop cycle: the upgrade loop every time, the learning loop when it is due. Takes a lock so two cycles never overlap. */
async function cycle(args) {
  const cfg = config();
  const release = lock('cycle');
  if (!release) { console.log('Another cycle is running.'); return 0; }
  const say = (o) => { if (args.includes('--verbose')) console.log(JSON.stringify(o, null, 1)); };
  try {
    say(await upgradeCycle(cfg, { force: args.includes('--force'), accept: args.includes('--accept') }));
    backfill();
    keepCases(cfg);
    const st = readJson(sp('cycle.json'), {});
    const due = !st.last_learn_try || Date.now() - Date.parse(st.last_learn_try) > cfg.loops.learn_every_days * 86400e3;
    if (due || args.includes('--learn')) say(await learnCycle(cfg, { force: args.includes('--learn-force') }));
    sweepSessions();
  } catch (e) {
    cycleLog({ kind: 'error', error: String(e?.stack || e).slice(0, 600) });
    say({ error: String(e?.stack || e) });
  } finally {
    release();
  }
  return 0;
}

/** The current state in plain words. */
function report() {
  const cfg = config();
  const lineup = currentLineup(cfg);
  const j = activeJudge(cfg, lineup);
  const base = readJson(sp('baseline.json'), null);
  const learned = readJson(sp('learned.json'), null);
  const all = readLines(sp('log.jsonl'));
  const judged = all.filter((r) => !r.kind && r.session);
  const day = (n) => new Date(Date.now() - n * 86400e3).toISOString();
  const med = (a) => { const s = a.filter((x) => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
  const L = [];
  L.push('# model-compass: current state');
  L.push('');
  L.push(`Judge: ${j.id}·${j.effort} (call shape ${j.shape}${j.status === 'bootstrap' ? ', not yet verified by the loop' : `, since ${String(j.since || '').slice(0, 10)}`})`);
  if (j.history?.length) L.push(`  Past judges: ${j.history.map((h) => `${String(h.at).slice(0, 10)} ${h.from || 'none'} → ${h.to} (${h.why})`).join(' / ')}`);
  L.push(`Lineup: Claude Code ${lineup.cli || '?'} (${lineup.source}, read ${String(lineup.at).slice(0, 16)}). ${lineup.order.map((f) => `${f}=${lineup.families[f].id}[${lineup.families[f].efforts.join(',')}]`).join('  ')}`);
  if (lineup.unknown?.length) L.push(`  Unknown families held aside: ${lineup.unknown.map((u) => u.id).join(', ')}`);
  L.push(base ? `Baseline: measured ${String(base.at).slice(0, 10)} by answering ${Object.keys(base.per).length} reference questions ${base.runs} times. Mean height ${base.mean_level} (spread ${base.mean_sd}), ${base.median_ms}ms and $${base.cost_per_judgment} per judgment. Questions that always got the same family: ${Object.values(base.per).filter((x) => x.stable).length}.` : 'Baseline: none yet (the loop measures it on its first cycle).');
  L.push('');
  for (const [name, from] of [['Last 7 days', day(7)], ['Last 30 days', day(30)]]) {
    const rs = judged.filter((r) => r.ts > from);
    const cost = rs.reduce((n, r) => n + (r.cost || 0), 0);
    L.push(`${name}: ${rs.length} judgments, median time ${med(rs.map((r) => r.ms)) ?? '-'}ms, total judging cost $${cost.toFixed(2)}${rs.some((r) => r.cost == null) ? ' (excluding old rows with no cost recorded)' : ''}, made the session wait ${rs.filter((r) => r.waited).length} times, hid the line for minor work ${rs.filter((r) => r.shown === false).length} times, mid-turn ${rs.filter((r) => r.mid).length} times, failed ${rs.filter((r) => !r.verdict).length} times.`);
  }
  const rows = table(cfg, lineup);
  const rel = (k) => rows.filter((r) => r.rel === k).length;
  L.push(`${rows.length} judgments with outcomes: ran higher than recommended ${rel('above')}, as recommended ${rel('at')}, lower than recommended ${rel('below')}. Rows that count as evidence of sufficiency: ${rows.filter((r) => r.label).length}.`);
  const sized = rows.filter((r) => r.size_pred && r.size_actual);
  if (sized.length) L.push(`Size predictions: ${sized.filter((r) => r.size_pred === r.size_actual).length} of ${sized.length} correct.`);
  L.push('');
  L.push(`Learned notes: ${learned?.notes?.length ? `version ${learned.version}, ${learned.notes.length} note(s)` : 'none'}`);
  for (const n of learned?.notes || []) L.push(`  - ${n.text} (${n.cases} cited cases, until ${String(n.expires).slice(0, 10)})`);
  L.push('');
  L.push('Recent loop records:');
  for (const c of readLines(sp('cycles.jsonl')).slice(-6)) {
    const head = `${String(c.ts).slice(0, 16)} ${c.kind}`;
    if (c.kind === 'upgrade') L.push(`  ${head}: ${c.result}${c.spent ? `, $${c.spent}` : ''} — ${c.steps.map((s) => s.step + (s.pass === false || s.ok === false ? ' (failed)' : '')).join(' → ')}`);
    else if (c.kind === 'learn') L.push(`  ${head}: ${c.result}${c.why ? ` — ${c.why}` : ''}${c.adopted?.length ? ` adopted ${c.adopted.length}` : ''}${c.rejected?.length ? ` rejected ${c.rejected.length}` : ''}`);
    else L.push(`  ${head}: ${String(c.error || '').slice(0, 120)}`);
  }
  const ns = activeNotices();
  L.push('');
  L.push(ns.length ? 'Open notices:' : 'Open notices: none');
  for (const n of ns) L.push(`  [${n.level === 'hold' ? 'needs your decision' : 'info'}] ${n.text}`);
  console.log(L.join('\n'));
}

function selfTest() {
  let fail = 0;
  const ok = (name, cond) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); if (!cond) fail++; };
  const P = { families: ['sonnet', 'opus', 'fable'], exclude: ['haiku'], margin_steps: 1, gate: config().gate, loops: config().loops };
  const L = seedLineup(P);
  // effort ladder
  ok('medium → high', bump('medium') === 'high');
  ok('xhigh → max', bump('xhigh') === 'max');
  ok('max stays max', bump('max') === 'max');
  ok('unknown effort is null', bump('huge') === null);
  ok('on a ladder with a new level, max → ultra', bump('max', [...DEFAULT_LADDER, 'ultra']) === 'ultra');
  ok('on a ladder without xhigh, high → max', bump('high', ['low', 'medium', 'high', 'max']) === 'max');
  ok('an effort not on the ladder snaps to the level above', fitToLadder('xhigh', ['low', 'medium', 'high', 'max']) === 'max' && fitToLadder('medium', ['low', 'medium', 'high', 'max']) === 'medium' && fitToLadder('zzz', DEFAULT_LADDER) === null);
  // family and height
  ok('family from the model name', familyOf('claude-opus-5-5', P) === 'opus' && familyOf('claude-fable-5-2[1m]', P) === 'fable' && familyOf('claude-haiku-5-5', P) === 'haiku' && familyOf('claude-zephyr-6', P) === null);
  ok('version numbers (date dropped)', versionOf('claude-opus-4-5-20251101').join('.') === '4.5' && versionOf('claude-fable-5-2').join('.') === '5.2');
  ok('height comparison', cmpRank(rankOf('claude-fable-5-2', P), rankOf('claude-opus-5-5', P)) > 0 && cmpRank(rankOf('claude-fable-5-2', P), rankOf('claude-fable-5-1', P)) > 0 && rankOf('claude-zephyr-6', P) === null);
  // is this an instruction to judge?
  ok('short continuations are skipped', !shouldJudge('proceed') && !shouldJudge('yes') && !shouldJudge('ok!') && !shouldJudge('ok, go ahead please'));
  ok('slash commands and tags are skipped', !shouldJudge('/code-review high look at everything that changed') && !shouldJudge('<scheduled-task name="x">'));
  ok('a new task is judged', shouldJudge('Fix the bug where the app freezes when the password is wrong on the login screen'));
  ok('the hook skips questions about the next task', !shouldJudge('Recommend a model for the next task') && !shouldJudge('In the task order, which model suits the next step?') && !shouldJudge('next task model?'));
  ok('an ordinary instruction that mentions "model" is still judged', shouldJudge('Add a refund column to the payment model table') && shouldJudge('Update the user model, then in the next step add tests'));
  // the note the app puts in front of an instruction
  const NOTE = '<system-reminder>\nTwo linked sessions: one is running and one is idle.\n</system-reminder>';
  ok('note: stripping it leaves what the person typed (one note or two)', (() => { const a = typedPart(`${NOTE}\ncommit`), b = typedPart(`${NOTE}\n${NOTE}\n\nFix the login bug`); return a.text === 'commit' && a.noted && b.text === 'Fix the login bug' && b.noted; })());
  ok('note: without one the text is unchanged', (() => { const a = typedPart('  Fix the login bug '); return a.text === 'Fix the login bug' && !a.noted; })());
  ok('an instruction after a note is judged, a short continuation after a note is skipped', shouldJudge(typedPart(`${NOTE}\nFix the bug where the app freezes when the password is wrong on the login screen`).text) && !shouldJudge(typedPart(`${NOTE}\nproceed`).text) && !shouldJudge(typedPart(`${NOTE}\n/code-review high`).text));
  ok('a note alone, or a note followed by another tag, is skipped', !shouldJudge(typedPart(NOTE).text) && !shouldJudge(typedPart(`${NOTE}\n<side-sessions-event>Another session finished its turn. Carry on with the next step.</side-sessions-event>`).text) && !shouldJudge(typedPart('<system-reminder>text after a note that is never closed is not stripped').text));
  ok('brief: only when all three hold (a note, the first message of the session, a title set by a tool)', isBrief(true, true, 'tool') && !isBrief(false, true, 'tool') && !isBrief(true, false, 'tool') && !isBrief(true, true, null) && !isBrief(true, true, 'auto'));
  // reading verdicts
  ok('extracts the JSON', parseVerdict('Answer: {"model":"sonnet","effort":"medium","why":"simple fix"}', L)?.model === 'sonnet');
  ok('reads size and reaction too', (() => { const v = parseVerdict('{"model":"opus","effort":"high","size":"large","prev":"redo","why":"x"}', L); return v.size === 'large' && v.prev === 'redo'; })());
  ok('unknown size and reaction are dropped', (() => { const v = parseVerdict('{"model":"opus","effort":"high","size":"huge","prev":"??","why":"x"}', L); return v && !('size' in v) && !('prev' in v); })());
  ok('haiku is refused', parseVerdict('{"model":"haiku","effort":"low","why":"x"}', L) === null);
  ok('a broken answer is null', parseVerdict('I am not sure', L) === null);
  ok('the reason is cut to one line', parseVerdict('{"model":"opus","effort":"high","why":"line\\nbreak"}', L).why === 'line break');
  // recommendation wording (a format that must stay exactly as written)
  const v = { model: 'sonnet', effort: 'medium', why: 'A short fix' };
  ok('same-setting wording', message(v, { model: 'claude-sonnet-5-5', effort: 'high' }, L, P) === '🧭 Recommended Sonnet·high = your current setting (fit: Sonnet·medium, plus one effort step). Why: A short fix');
  ok('different-model wording', message(v, { model: 'claude-opus-5-5', effort: 'max' }, L, P) === '🧭 Recommended Sonnet·high (fit: Sonnet·medium, plus one effort step) · now Opus·max. Switching models makes the new model re-read the conversation once. Why: A short fix');
  ok('effort-only wording', message(v, { model: 'claude-sonnet-5-5', effort: 'max' }, L, P).includes('· now Sonnet·max. Only the effort level differs.'));
  ok('unknown-setting wording', message(v, null, L, P).includes('not read yet'));
  ok('a max verdict stays max', message({ model: 'fable', effort: 'max', why: '' }, null, L, P).includes('Recommended Fable·max (fit: Fable·max, no deeper effort step)'));
  ok('the recommendation follows that model\'s ladder', recommend({ model: 'sonnet', effort: 'high' }, { ...L, families: { ...L.families, sonnet: { ...L.families.sonnet, efforts: ['low', 'medium', 'high', 'max'] } } }, P).effort === 'max');
  // should it wait?
  const C = { lineup: L, policy: P };
  ok('no stop when it matches', matches({ model: 'sonnet', effort: 'medium' }, { model: 'claude-sonnet-5-5', effort: 'high' }, L, P));
  ok('no stop when only the effort differs', !shouldStop({ model: 'opus', effort: 'high' }, { model: 'claude-opus-5-5', effort: 'high' }, C));
  ok('stops when the model differs', shouldStop({ model: 'sonnet', effort: 'medium' }, { model: 'claude-opus-5-5', effort: 'high' }, C));
  ok('no stop when the setting is unknown', !shouldStop({ model: 'opus', effort: 'high' }, null, C));
  ok('no stop for a session on an unknown family', !shouldStop({ model: 'opus', effort: 'high' }, { model: 'claude-zephyr-6', effort: 'high' }, C));
  ok('no stop for a message sent mid-turn', !shouldStop({ model: 'sonnet', effort: 'medium' }, { model: 'claude-opus-5-5', effort: 'high' }, { ...C, midTurn: true }));
  ok('any mode stops even when only the effort differs', shouldStop({ model: 'opus', effort: 'high' }, { model: 'claude-opus-5-5', effort: 'high' }, { ...C, mode: 'any' }));
  ok('never mode does not stop', !shouldStop({ model: 'sonnet', effort: 'low' }, { model: 'claude-fable-5-2', effort: 'max' }, { ...C, mode: 'never' }));
  const W = { ...C, mode: 'worth', smallContext: 60000 };
  ok('worth: going down, small work does not stop', !shouldStop({ model: 'sonnet', effort: 'low', size: 'small' }, { model: 'claude-fable-5-2', effort: 'max' }, { ...W, contextTokens: 250000 }) && !shouldStop({ model: 'sonnet', effort: 'low', size: 'answer' }, { model: 'claude-fable-5-2', effort: 'max' }, W));
  ok('worth: going down, large work stops', shouldStop({ model: 'opus', effort: 'high', size: 'large' }, { model: 'claude-fable-5-2', effort: 'max' }, { ...W, contextTokens: 250000 }));
  ok('worth: going down, medium work stops only while the conversation is short', shouldStop({ model: 'opus', effort: 'high', size: 'medium' }, { model: 'claude-fable-5-2', effort: 'max' }, { ...W, contextTokens: 30000 }) && !shouldStop({ model: 'opus', effort: 'high', size: 'medium' }, { model: 'claude-fable-5-2', effort: 'max' }, { ...W, contextTokens: 250000 }));
  ok('worth: going up always stops', shouldStop({ model: 'fable', effort: 'high', size: 'small' }, { model: 'claude-opus-5-5', effort: 'max' }, W));
  const M = { policy: P, show: 'main' };
  const onFable = { model: 'claude-fable-5-2', effort: 'xhigh' };
  ok('show always (default): a line even for minor work', shouldShow({ model: 'sonnet', effort: 'low', size: 'small' }, onFable, false, { policy: P }) && shouldShow({ model: 'sonnet', effort: 'low', size: 'answer' }, onFable, false, { policy: P, show: 'always' }));
  ok('show main: no line for minor work (answer, small)', !shouldShow({ model: 'sonnet', effort: 'low', size: 'small' }, onFable, false, M) && !shouldShow({ model: 'fable', effort: 'high', size: 'answer' }, onFable, false, M));
  ok('show main: a line for medium or larger work, and when the size is unknown', shouldShow({ model: 'sonnet', effort: 'high', size: 'medium' }, onFable, false, M) && shouldShow({ model: 'sonnet', effort: 'high', size: 'large' }, onFable, false, M) && shouldShow({ model: 'sonnet', effort: 'high' }, onFable, false, M));
  ok('show main: a line whenever the session waits, even for minor work', shouldShow({ model: 'sonnet', effort: 'low', size: 'small' }, onFable, true, M));
  ok('show main: a line for minor work when a higher model than the current one fits', shouldShow({ model: 'fable', effort: 'high', size: 'small' }, { model: 'claude-opus-5-5', effort: 'high' }, false, M) && !shouldShow({ model: 'opus', effort: 'max', size: 'small' }, { model: 'claude-opus-5-5', effort: 'high' }, false, M));
  ok('show main: minor work is hidden when the current setting is unknown or the family is unknown', !shouldShow({ model: 'opus', effort: 'high', size: 'small' }, null, false, M) && !shouldShow({ model: 'opus', effort: 'high', size: 'small' }, { model: 'claude-zephyr-6', effort: 'high' }, false, M));
  ok('show: no verdict, no line', !shouldShow(null, onFable, false, M) && !shouldShow(null, onFable, true, { policy: P }));
  ok('wait context has the watcher command and the recommendation line', waitContext('🧭 Recommended X', 'abc', '/p/advise.mjs').includes('--wait-switch --session abc') && waitContext('🧭 Recommended X', 'abc', '/p/advise.mjs').includes('🧭 Recommended X'));
  ok('odd session ids are refused', findTranscript('../../etc') === null && findAppRecord('../x', '../y') === null);
  ok('request count → size', sizeClass(1) === 'answer' && sizeClass(5) === 'small' && sizeClass(20) === 'medium' && sizeClass(21) === 'large');
  // reading the lineup
  const resp = (extra = []) => ({ claude_code_version: '9.9.9', models: [
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks', supportedEffortLevels: DEFAULT_LADDER },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Efficient', supportedEffortLevels: DEFAULT_LADDER },
    { value: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'Most capable', supportedEffortLevels: DEFAULT_LADDER },
    { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Most capable', overflow: true, supportedEffortLevels: DEFAULT_LADDER },
    ...extra] });
  const N = normalize(resp(), P);
  ok('lineup: the current model of each family', N.families.fable.id === 'claude-fable-5-2' && N.families.opus.id === 'claude-opus-5-5' && N.families.opus.name === 'Opus 5.5' && N.order.join() === 'sonnet,opus,fable');
  ok('lineup: the highest seat', topSeat(N).id === 'claude-fable-5-2' && topSeat(N).effort === 'max');
  const N2 = normalize(resp([{ value: 'claude-fable-5-3', resolvedModel: 'claude-fable-5-3', displayName: 'Fable 5.3', supportedEffortLevels: [...DEFAULT_LADDER, 'ultra'] }, { value: 'claude-zephyr-6', resolvedModel: 'claude-zephyr-6', displayName: 'Zephyr 6' }]), P);
  ok('lineup: notices a new version and a new effort level', topSeat(N2).id === 'claude-fable-5-3' && topSeat(N2).effort === 'ultra');
  ok('lineup: an unknown family is held aside (not ranked)', N2.unknown.length === 1 && N2.unknown[0].guess === 'zephyr' && !N2.order.includes('zephyr'));
  const D = diffLineup(N, N2).map((d) => d.kind);
  ok('lineup: lists every difference', D.includes('model-changed') && D.includes('efforts-changed') && D.includes('unknown-family') && D.includes('models-listed'));
  ok('the rubric text includes the new version', buildRubric(N2, { local_rules: [] }, []).includes('fable = Fable 5.3') && buildRubric(N2, { local_rules: [] }, []).includes('low|medium|high|xhigh|max|ultra'));
  ok('the rubric text does not change with the lineup read date or the model description', buildRubric(N, { local_rules: [] }, []) === buildRubric({ ...N, at: '2031-01-01T00:00:00Z', families: { ...N.families, fable: { ...N.families.fable, desc: 'different marketing copy' } } }, { local_rules: [] }, []));
  ok('learned notes are appended to the end of the rubric', buildRubric(N, { local_rules: [] }, [{ text: 'one note' }]).includes('## Learned from the record') && !buildRubric(N, { local_rules: [] }, []).includes('Learned from the record'));
  // moving the judge seat
  ok('a higher version is up', relation({ id: 'claude-fable-5-3', effort: 'max' }, { id: 'claude-fable-5-2', effort: 'max' }, N2, P) === 'up');
  ok('a deeper effort on the same model is up', relation({ id: 'claude-fable-5-3', effort: 'ultra' }, { id: 'claude-fable-5-3', effort: 'max' }, N2, P) === 'up');
  ok('a shallower effort on the same model is down', relation({ id: 'claude-fable-5-2', effort: 'medium' }, { id: 'claude-fable-5-2', effort: 'max' }, N, P) === 'down');
  ok('a lower family is down', relation({ id: 'claude-opus-5-5', effort: 'max' }, { id: 'claude-fable-5-2', effort: 'max' }, N, P) === 'down');
  ok('if the effort in use disappears, effort-gone', relation({ id: 'claude-fable-5-2', effort: 'max' }, { id: 'claude-fable-5-2', effort: 'turbo' }, N, P) === 'effort-gone');
  // gate
  const items = [{ id: 'a', tier: 0 }, { id: 'b', tier: 1 }, { id: 'c', tier: 3 }, { id: 'd', tier: 5 }];
  const mk = (m) => ({ who: { id: 'x', effort: 'max' }, cost: 0.1, median_ms: 4000, failed: 0, items: Object.fromEntries(Object.entries(m).map(([id, [model, effort]]) => [id, { model, effort, level: levelOf({ model, effort }, L, P), ms: 4000 }])) });
  const good = mk({ a: ['sonnet', 'low'], b: ['sonnet', 'low'], c: ['opus', 'high'], d: ['fable', 'high'] });
  const base = makeBaseline([good, good, good]);
  ok('counts order violations (a one-step difference is noise)', orderViolations(mk({ a: ['opus', 'high'], b: ['sonnet', 'low'], c: ['sonnet', 'low'], d: ['fable', 'max'] }), items).n === 1 && orderViolations(mk({ a: ['sonnet', 'medium'], b: ['sonnet', 'low'], c: ['sonnet', 'low'], d: ['fable', 'max'] }), items).n === 0);
  ok('gate: identical answers pass', gate({ runs: [good], baseline: base, items, lineup: L, cfg: P, mode: 'drift' }).pass);
  ok('gate: all-highest answers are blocked', !gate({ runs: [mk({ a: ['fable', 'max'], b: ['fable', 'max'], c: ['fable', 'max'], d: ['fable', 'max'] })], baseline: base, items, lineup: L, cfg: P, mode: 'sanity' }).pass);
  ok('gate: reversed order is blocked', !gate({ runs: [mk({ a: ['sonnet', 'low'], b: ['opus', 'max'], c: ['sonnet', 'low'], d: ['fable', 'high'] })], baseline: base, items, lineup: L, cfg: P, mode: 'sanity' }).pass);
  const up = mk({ a: ['sonnet', 'low'], b: ['sonnet', 'medium'], c: ['fable', 'high'], d: ['fable', 'max'] });
  ok('gate: upward-shifted answers pass for a higher candidate, blocked for the same tier', gate({ runs: [up], baseline: base, items, lineup: L, cfg: { ...P, gate: { ...P.gate, max_family_flips: 0 } }, mode: 'sanity' }).pass && !gate({ runs: [up], baseline: base, items, lineup: L, cfg: { ...P, gate: { ...P.gate, max_family_flips: 0 } }, mode: 'drift' }).pass);
  // evidence rules of the learning loop
  const row = (id, o) => ({ id, why: 'x', fit: { model: 'opus', effort: 'high' }, rec: { model: 'opus', effort: 'xhigh' }, fitL: 7, ranL: 2, rel: 'below', label: 'sufficient', size_pred: 'small', size_actual: 'large', ...o });
  const rows = [row('r1'), row('r2'), row('r3'), row('r4', { rel: 'above', label: null, ranL: 14 }), row('r5', { rel: 'above', label: null, ranL: 14 }), row('r6', { rel: 'above', label: null, ranL: 14 })];
  ok('note: accepted with three cited cases', checkNote({ text: 'Copy edits on the settings screen were fine with a lower model', kind: 'fit', expect: 'model_down', cases: ['r1', 'r2', 'r3'] }, rows, P) === null);
  ok('note: rows that ran higher than recommended are not evidence', checkNote({ text: 'Copy edits on the settings screen need a higher model', kind: 'fit', expect: 'model_up', cases: ['r4', 'r5', 'r6'] }, rows, P) !== null);
  ok('note: rejected when evidence is short', checkNote({ text: 'Copy edits on the settings screen were fine with a lower model', kind: 'fit', expect: 'model_down', cases: ['r1', 'r2'] }, rows, P) !== null);
  ok('note: rejected when it touches policy', checkNote({ text: 'The judge always answers one step higher', kind: 'fit', expect: 'model_down', cases: ['r1', 'r2', 'r3'] }, rows, P) !== null);
  ok('note: a size correction may cite rows that ran higher too', checkNote({ text: 'Instructions that change several screens were bigger than expected', kind: 'size', expect: 'size_up', cases: ['r4', 'r5', 'r6'] }, rows, P) === null);
  const at = (s) => new Date(Date.now() + s * 1000).toISOString();
  const notHuman = [
    { type: 'user', isMeta: true, timestamp: at(5), message: { role: 'user', content: '[Your previous response had no visible output. Please continue.]' } },
    { type: 'user', timestamp: at(5), message: { role: 'user', content: '<task-notification> <task-id>x</task-id>' } },
    { type: 'user', timestamp: at(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } },
    { type: 'user', timestamp: at(5), message: { role: 'user', content: '<command-name>/model</command-name>' } },
  ].map((e) => JSON.stringify(e));
  const said = JSON.stringify({ type: 'user', timestamp: at(5), message: { role: 'user', content: 'proceed' } });
  ok('watcher: app-inserted messages, task notices, tool results and command records are not a person speaking', !humanSince(notHuman, Date.now()));
  ok('watcher: only counts what a person sent after the watcher started', humanSince([...notHuman, said], Date.now()) && !humanSince([said], Date.now() + 10000));
  const saidNoted = JSON.stringify({ type: 'user', timestamp: at(5), message: { role: 'user', content: [{ type: 'text', text: NOTE }, { type: 'text', text: 'proceed' }] } });
  const notHumanNoted = [
    { type: 'user', timestamp: at(5), message: { role: 'user', content: NOTE } },
    { type: 'user', timestamp: at(5), message: { role: 'user', content: `${NOTE}\n<side-sessions-event>Another session finished its turn.</side-sessions-event>` } },
    { type: 'user', timestamp: at(5), message: { role: 'user', content: [{ type: 'text', text: NOTE }, { type: 'text', text: '<task-notification> <task-id>x</task-id>' }] } },
  ].map((e) => JSON.stringify(e));
  ok('watcher: a person\'s message with an app note in front is still a person speaking', humanSince([...notHuman, saidNoted], Date.now()));
  ok('watcher: a note alone, or a note followed by news from another session or a task notice, is not a person speaking', !humanSince(notHumanNoted, Date.now()));
  console.log(fail ? `${fail} failed` : 'all passed');
  process.exit(fail ? 1 : 0);
}

const arg = process.argv[2];
const opt = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
if (arg === '--self-test') selfTest();
else if (arg === '--try') {
  const cfg = config();
  const lineup = currentLineup(cfg);
  const res = judge({ prompt: readFileSync(0, 'utf8'), cfg, lineup });
  console.log(JSON.stringify(res, null, 1));
  if (res.verdict) console.log(message(res.verdict, null, lineup, cfg));
} else if (arg === '--task') {
  let sid = opt('--session') || process.env.CLAUDE_CODE_SESSION_ID;
  if (!sid || sid.includes('$')) sid = process.env.CLAUDE_CODE_SESSION_ID; // the variable was not substituted
  process.exit(task(sid));
} else if (arg === '--wait-switch') {
  await waitSwitch(opt('--session') || '', Number(opt('--timeout')) || 600);
  process.exit(0);
} else if (arg === '--cycle') {
  process.exit(await cycle(process.argv.slice(3)));
} else if (arg === '--accept-judge') {
  process.exit(await cycle(['--accept', '--verbose']));
} else if (arg === '--rollback-notes') {
  const r = rollbackNotes();
  console.log(r ? `Rolled the learned notes back to the previous version. Now version ${r.version}, ${r.notes.length} note(s).` : 'There is no previous version to roll back to.');
} else if (arg === '--report') {
  report();
} else if (arg === '--hook') {
  try { hook(); } catch (e) { try { log({ kind: 'hook-error', error: String(e?.stack || e).slice(0, 400) }); } catch {} }
  process.exit(0);
}
