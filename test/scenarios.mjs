#!/usr/bin/env node
// Rehearsal of future scenarios.
// With a fake claude (test/fake-claude.mjs) it makes up "lineups that have not arrived yet" and checks how far the tool holds up without a person,
// and whether it stops and tells the person properly where a person must decide. It calls no model, so it costs nothing (Mac and Linux).
//
//   node test/scenarios.mjs             runs everything
//   node test/scenarios.mjs New model   only scenarios whose name contains that text
//   node test/scenarios.mjs --keep      keeps the temporary folders afterwards (for inspection)

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, appendFileSync, cpSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { caseInput, turnsOf } from '../lib/transcript.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const ADVISE = join(ROOT, 'advise.mjs');
const TODAY = JSON.parse(readFileSync(join(HERE, 'today.json'), 'utf8'));
const BASECFG = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const clone = (o) => JSON.parse(JSON.stringify(o));
const KEEP = process.argv.includes('--keep');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--')).join(' ');
const worlds = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (t) => new Date(t).toISOString();
const LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];

// -- Test world: the state folder, fake lineup, policy file, app session records and transcripts all live in a temporary folder --
function world(from = null) {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-'));
  const w = { dir, state: join(dir, 'state'), fakeState: join(dir, 'fake'), specFile: join(dir, 'spec.json'), cfgFile: join(dir, 'config.json'), app: join(dir, 'app'), home: join(dir, 'claude-home'), spec: clone(TODAY), cfg: { ...clone(BASECFG), block_on: 'model', show_on: 'always' } }; // pausing and showing are values a person sets, so the test world pins them; a scenario that needs other values sets them itself
  worlds.push(dir);
  if (from) { cpSync(join(from, 'state'), w.state, { recursive: true }); cpSync(join(from, 'fake'), w.fakeState, { recursive: true }); }
  for (const d of [w.state, w.fakeState, join(w.app, 'a', 'b'), join(w.home, 'projects', 'p')]) mkdirSync(d, { recursive: true });
  w.env = (extra = {}) => {
    const e = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CLAUDE') && !k.startsWith('MODEL_ADVISOR')) e[k] = v;
    return { ...e, CLAUDE_CODE_EXECPATH: join(HERE, 'fake-claude.mjs'), CLAUDE_CONFIG_DIR: w.home, FAKE_CLAUDE_SPEC: w.specFile, FAKE_CLAUDE_STATE: w.fakeState, MODEL_ADVISOR_STATE: w.state, MODEL_ADVISOR_CONFIG: w.cfgFile, MODEL_ADVISOR_APP_SESSIONS: w.app, MODEL_ADVISOR_NO_CYCLE: '1', ...extra };
  };
  w.run = (args, input = '', extra = {}) => {
    writeFileSync(w.specFile, JSON.stringify(w.spec)); writeFileSync(w.cfgFile, JSON.stringify(w.cfg));
    const env = w.env(extra);
    for (const [k, v] of Object.entries(env)) if (v === null) delete env[k];
    return spawnSync(process.execPath, [ADVISE, ...args], { input, encoding: 'utf8', env, timeout: 300000 });
  };
  w.read = (name) => { try { return JSON.parse(readFileSync(join(w.state, name), 'utf8')); } catch { return null; } };
  w.write = (name, o) => writeFileSync(join(w.state, name), JSON.stringify(o));
  w.lines = (name, dir2 = w.state) => { try { return readFileSync(join(dir2, name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  w.calls = (kind = 'call') => w.lines('calls.jsonl', w.fakeState).filter((c) => c.kind === kind);
  w.cycle = (...flags) => { const r = w.run(['--cycle', ...flags]); if (r.status !== 0) console.log('    cycle exited with a nonzero status:', r.stderr.slice(0, 300)); return w.lastUpgrade(); };
  w.lastUpgrade = () => w.lines('cycles.jsonl').filter((c) => c.kind === 'upgrade').pop() || { steps: [] };
  w.lastLearn = () => w.lines('cycles.jsonl').filter((c) => c.kind === 'learn').pop() || {};
  w.step = (name) => w.lastUpgrade().steps.find((s) => s.step === name);
  w.notice = (key) => (w.read('notices.json') || {})[key] || null;
  w.model = (id) => w.spec.models.find((m) => m.resolvedModel === id && m.value !== 'default');
  w.addModel = (id, name, extra = {}) => { const m = { value: id, resolvedModel: id, displayName: name, description: 'New model', supportsEffort: true, supportedEffortLevels: [...LADDER], behavior: 'replay', ...extra }; w.spec.models.push(m); return m; };
  w.dropFamily = (fam) => { for (const m of w.spec.models) if (m.resolvedModel.includes(fam)) { m.listed = false; m.behavior = 'gone'; } };
  return w;
}

/** One session: writes a transcript file and an app session record in the same shape as the real ones. */
function session(w, sid, { model = 'claude-opus-5-5', effort = 'high', appRecord = true } = {}) {
  const file = join(w.home, 'projects', 'p', `${sid}.jsonl`);
  const push = (o) => appendFileSync(file, JSON.stringify({ sessionId: sid, ...o }) + '\n');
  let n = 0;
  const s = { sid, file, model, effort };
  s.user = (text, at = Date.now()) => {
    push({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(at - 20), content: text });
    push({ type: 'queue-operation', operation: 'dequeue', timestamp: iso(at - 10) });
    push({ type: 'user', timestamp: iso(at), uuid: `u${++n}`, message: { role: 'user', content: text } });
  };
  /** `requests` responses: only the last ends with text; the earlier ones call a tool. */
  s.assistant = (text = 'Done.', { requests = 1, at = Date.now(), m = s.model, e = s.effort, stop = 'end_turn', ctx = 40000 } = {}) => {
    for (let i = 0; i < requests; i++) {
      const last = i === requests - 1;
      const usage = { input_tokens: 10, cache_read_input_tokens: ctx, cache_creation_input_tokens: 500, output_tokens: 200 }; // ctx: size of the conversation so far (tokens)
      const id = `msg_${sid}_${++n}`;
      if (last) push({ type: 'assistant', timestamp: iso(at + i * 1000), effort: e, uuid: `a${n}`, message: { id, role: 'assistant', model: m, content: [{ type: 'text', text }], stop_reason: stop, usage } });
      else {
        push({ type: 'assistant', timestamp: iso(at + i * 1000), effort: e, uuid: `a${n}`, message: { id, role: 'assistant', model: m, content: [{ type: 'tool_use', id: `t${n}`, name: 'Read', input: {} }], stop_reason: 'tool_use', usage } });
        push({ type: 'user', timestamp: iso(at + i * 1000 + 300), uuid: `r${n}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${n}`, content: 'ok' }] } });
      }
    }
  };
  /** A turn in progress: writes only a response that called a tool and its result. */
  s.midTurn = (at = Date.now()) => {
    const id = `msg_${sid}_${++n}`;
    push({ type: 'assistant', timestamp: iso(at), effort: s.effort, uuid: `a${n}`, message: { id, role: 'assistant', model: s.model, content: [{ type: 'tool_use', id: `t${n}`, name: 'Bash', input: {} }], stop_reason: 'tool_use', usage: { input_tokens: 10, cache_read_input_tokens: 40000, output_tokens: 50 } } });
    push({ type: 'user', timestamp: iso(at + 300), uuid: `r${n}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${n}`, content: 'ok' }] } });
  };
  s.queueOnly = (text, at = Date.now()) => push({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(at), content: text });
  /** A person's message that the app sent with notes in front: the content is several blocks, and the queue record carries no text (same shape as the real record). */
  s.userNoted = (notes, text, at = Date.now()) => {
    push({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(at - 20) });
    push({ type: 'queue-operation', operation: 'dequeue', timestamp: iso(at - 10) });
    push({ type: 'user', timestamp: iso(at), uuid: `u${++n}`, message: { role: 'user', content: [...notes, text].map((x) => ({ type: 'text', text: x })) } });
  };
  s.setApp = (m, e, extra = {}) => writeFileSync(join(w.app, 'a', 'b', `local_${sid}.json`), JSON.stringify({ cliSessionId: sid, model: m, effort: e, latestUserFrameAt: 1, ...extra }));
  if (appRecord) s.setApp(model, effort);
  /** Calls the hook with the real input shape. Returns the context text handed to the session's Claude ('' = nothing said). */
  s.hook = (prompt, { input = {}, env = {}, write = true } = {}) => {
    if (write) s.user(prompt);
    const r = w.run(['--hook'], JSON.stringify({ session_id: sid, transcript_path: file, cwd: w.dir, hook_event_name: 'UserPromptSubmit', prompt, ...input }), env);
    try { return JSON.parse(r.stdout).hookSpecificOutput.additionalContext; } catch { return ''; }
  };
  return s;
}

let installedFrom = null;
/** A test world that finished its first cycle on today's lineup (judge Fable 5.2·max, baseline of 5 runs). Built once and copied. */
function installed() {
  if (!installedFrom) { const w = world(); w.cycle(); installedFrom = w.dir; }
  return world(installedFrom);
}

const PROMPT = 'Fix the bug where the app freezes when the password is wrong on the login screen';
const S = [];
const scenario = (name, hypothesis, fn) => S.push({ name, hypothesis, fn });

// ---------------------------------------------------------------------------------------------------------------
scenario('First install', 'It reads the lineup on its own, makes the highest seat the judge, measures the baseline, and records learning with no evidence as "no change"', (t) => {
  const w = world();
  w.cycle();
  const j = w.read('judge.json'), b = w.read('baseline.json');
  t.ok('judge = the highest seat in the lineup (Fable 5.2·max)', j?.id === 'claude-fable-5-2' && j.effort === 'max' && j.shape === 'clean');
  t.ok('measured the baseline with five runs', b?.runs === 5 && Object.keys(b.per).length === 28);
  t.ok('the learning loop records "no change, not enough evidence"', w.lastLearn().result === 'no-change');
  t.ok('no notice when there is nothing for a person to decide', Object.values(w.read('notices.json') || {}).every((n) => n.level !== 'hold'));
  const before = w.calls().length;
  const c = w.cycle();
  t.ok('the next cycle with an unchanged lineup calls no model at all', w.calls().length === before && c.result === 'steady', `${w.calls().length - before} calls`);
});

scenario('New model: a higher version in the same family', 'When Fable 5.3 appears in the list, it calls it, verifies it with the reference questions, moves the judge up, measures the baseline again, and notifies once', (t) => {
  const w = installed();
  w.model('claude-fable-5-2').overflow = true;
  w.addModel('claude-fable-5-3', 'Fable 5.3');
  const c = w.cycle();
  const j = w.read('judge.json'), b = w.read('baseline.json');
  t.ok('noticed the lineup changed (model-changed)', w.step('lineup').diff.some((d) => d.kind === 'model-changed' && d.to === 'claude-fable-5-3'));
  t.ok('actually called the candidate', w.step('probe-candidate')?.ok === true);
  t.ok('passed on the order and floor checks alone (the higher judge becomes the standard)', w.step('gate')?.mode === 'sanity' && w.step('gate').pass);
  t.ok('the judge moved up to 5.3 and remembers the previous judge', j.id === 'claude-fable-5-3' && j.previous?.id === 'claude-fable-5-2' && j.history.length === 2);
  t.ok('measured the baseline again with the new judge', b.who.id === 'claude-fable-5-3' && b.runs === 5);
  t.ok('one line in the loop record', c.result === 'changed');
  const s = session(w, 's-new', { model: 'claude-fable-5-3', effort: 'high' });
  s.assistant();
  const ctx = s.hook(PROMPT);
  const last = w.calls().pop();
  t.ok('the new judge answers from the next judgment on', last.model === 'claude-fable-5-3' && last.effort === 'max');
  t.ok('the list handed to the judge contains the new name', (last.lineup || []).some((x) => x.startsWith('fable=Fable 5.3')), JSON.stringify(last.lineup));
  t.ok('notifies the user once (🔔)', ctx.includes('🔔') && ctx.includes('from claude-fable-5-2·max to claude-fable-5-3·max'));
  t.ok('does not notify again in the same session on the same day', !s.hook('Look into the settings screen font size option not being saved').includes('🔔'));
});

scenario('New model: a candidate whose answers collapse into one value', 'A candidate that answers only the highest value whatever it is asked is blocked by the gate; the current judge stays, and a person is asked', (t) => {
  const w = installed();
  w.model('claude-fable-5-2').overflow = true;
  w.addModel('claude-fable-5-3', 'Fable 5.3', { behavior: 'top' });
  w.cycle();
  t.ok('the gate blocked it', w.step('gate')?.pass === false, JSON.stringify(w.step('gate')?.checks.map((c) => c.name)));
  t.ok('keeps the current judge', w.read('judge.json').id === 'claude-fable-5-2');
  t.ok('shows a notice that clears only when a person decides (with the accept command)', w.notice('judge-held')?.level === 'hold' && w.notice('judge-held').text.includes('--accept-judge'));
  const n = w.calls().filter((c) => c.model === 'claude-fable-5-3').length;
  w.cycle();
  t.ok('does not retest the blocked candidate every cycle (no money burned)', w.calls().filter((c) => c.model === 'claude-fable-5-3').length === n && w.step('candidate')?.skipped === 'held');
  w.run(['--accept-judge']);
  t.ok('moves when a person accepts', w.read('judge.json').id === 'claude-fable-5-3' && w.read('judge.json').history.pop().why === 'accepted by a person');
  t.ok('the notice clears', !w.notice('judge-held'));
});

scenario('New model: cannot be called, or another model answers instead', 'If it is in the list but its answer cannot be read (an off-topic answer), or another model silently answers instead, it is not taken as a candidate', (t) => {
  for (const [behavior, kind] of [['garbage', 'unparsed'], ['swap:claude-opus-5-5', 'swap'], ['gone', 'model']]) {
    const w = installed();
    w.model('claude-fable-5-2').overflow = true;
    w.addModel('claude-fable-5-3', 'Fable 5.3', { behavior });
    w.cycle();
    t.ok(`${behavior}: filtered out by the test call (${kind})`, w.step('probe-candidate')?.ok === false && w.step('probe-candidate').kind === kind, JSON.stringify(w.step('probe-candidate')));
    t.ok(`${behavior}: keeps the current judge and notifies`, w.read('judge.json').id === 'claude-fable-5-2' && !!w.notice('judge-candidate'));
  }
});

scenario('New family: a model whose rank is unknown', 'The machine does not rank a family it has never seen. It leaves it out of recommendations and asks a person; once a person writes it into the policy, it is verified and used', (t) => {
  const w = installed();
  w.addModel('claude-zephyr-6', 'Zephyr 6');
  w.cycle();
  const l = w.read('lineup.json');
  t.ok('held aside as an unknown family', l.unknown.some((u) => u.guess === 'zephyr') && !l.order.includes('zephyr'));
  t.ok('the judge stays the same', w.read('judge.json').id === 'claude-fable-5-2');
  t.ok('a notice that clears only when a person decides', w.notice('unknown-family:zephyr')?.level === 'hold' && w.notice('unknown-family:zephyr').text.includes('families'));
  const s = session(w, 's-z');
  s.assistant();
  const ctx = s.hook(PROMPT);
  t.ok('judging runs as usual, and the notice is added at the end of the answer', ctx.includes('🧭 Recommended') && ctx.includes('🔔') && ctx.includes('zephyr'));
  // a person writes it into the policy: as the highest family
  w.cfg.families = ['sonnet', 'opus', 'fable', 'zephyr'];
  w.cycle();
  const j = w.read('judge.json');
  t.ok('once written into the policy, the family enters the lineup', w.read('lineup.json').order.join() === 'sonnet,opus,fable,zephyr');
  t.ok('the highest seat changed, so the judge also moves after verification', j.id === 'claude-zephyr-6' && j.previous.id === 'claude-fable-5-2');
  t.ok('the notice clears', !w.notice('unknown-family:zephyr'));
  // the other way: decide to leave it out
  const w2 = installed();
  w2.addModel('claude-zephyr-6', 'Zephyr 6');
  w2.cycle();
  w2.cfg.exclude = ['haiku', 'zephyr'];
  w2.cycle();
  t.ok('once written as excluded, the notice clears and the judge stays the same', !w2.notice('unknown-family:zephyr') && w2.read('judge.json').id === 'claude-fable-5-2');
});

scenario('New effort level', 'When a new level (ultra) appears above max, the judge moves up to it, and the "one step up" recommendation reaches the new level too', (t) => {
  const w = installed();
  for (const m of w.spec.models) if (m.resolvedModel === 'claude-fable-5-2') m.supportedEffortLevels = [...LADDER, 'ultra'];
  w.cycle();
  const j = w.read('judge.json');
  t.ok('noticed the effort ladder changed', w.step('lineup').diff.some((d) => d.kind === 'efforts-changed' && d.family === 'fable'));
  t.ok('the judge moves up to the deepest new level', j.id === 'claude-fable-5-2' && j.effort === 'ultra');
  w.spec.answers = [{ match: 'Design the move', verdict: { model: 'fable', effort: 'max', size: 'large' } }];
  const s = session(w, 's-u', { model: 'claude-fable-5-2', effort: 'max' });
  s.assistant();
  const ctx = s.hook('Design the move of the whole payment system to a new structure');
  t.ok('the recommendation for a max verdict becomes ultra', ctx.includes('🧭 Recommended Fable·ultra (fit: Fable·max, plus one effort step)'), ctx.split('\n').pop());
  t.ok('the output format handed to the judge includes the new level too', (w.calls().pop().lineup || []).some((x) => x.endsWith('ultra')));
});

scenario('A model missing an effort level', 'If a model has no xhigh, its recommendation follows that model\'s ladder to the next level up', (t) => {
  const w = installed();
  for (const m of w.spec.models) if (m.resolvedModel === 'claude-sonnet-5-5') m.supportedEffortLevels = ['low', 'medium', 'high', 'max'];
  w.cycle();
  t.ok('the rubric text changed, so the baseline was measured again', w.step('rebaseline')?.runs === 5, JSON.stringify(w.lastUpgrade().steps.map((s) => s.step)));
  const s = session(w, 's-l', { model: 'claude-sonnet-5-5', effort: 'high' });
  s.assistant();
  w.spec.answers = [{ match: 'help text', verdict: { model: 'sonnet', effort: 'high' } }, { match: 'button colors', verdict: { model: 'sonnet', effort: 'xhigh' } }];
  t.ok('the recommendation for a high verdict skips xhigh to max', s.hook('Change the help text on the settings screen to a polite tone').includes('🧭 Recommended Sonnet·max'));
  t.ok('if the judge gives a missing level (xhigh), it snaps to the level above', s.hook('Switch the button colors to theme variables').includes('fit: Sonnet·max, no deeper effort step'));
});

scenario('Judge model gone: the whole family', 'If the judge model in use can no longer be called, judging continues even if that means moving down to the highest seat left in the lineup', (t) => {
  const w = installed();
  w.dropFamily('fable');
  const s = session(w, 's-g');
  s.assistant();
  const ctx = s.hook(PROMPT);
  const rec = w.lines('log.jsonl').pop();
  t.ok('meanwhile judgments fail quietly (work is not blocked) and the reason stays in the log', ctx === '' && rec.verdict === null && /selected model/.test(rec.error || ''));
  w.cycle();
  const j = w.read('judge.json');
  t.ok('called the current judge and confirmed it cannot be called', w.step('probe-incumbent')?.ok === false && w.step('probe-incumbent').kind === 'model');
  t.ok('moved down to the highest seat left (Opus 5.5·max)', j.id === 'claude-opus-5-5' && j.effort === 'max' && j.history.pop().why === 'current judge cannot be called');
  t.ok('notifies that it moved down', w.notice('judge-changed')?.text.includes('moved down'));
  t.ok('judging runs again', s.hook('Find out why the order list screen is slow').includes('🧭 Recommended'));
});

scenario('Judge model gone: falling back to the previous judge', 'If the new judge suddenly cannot be called, the previous judge makes that judgment instead, and the loop soon reads the lineup again and fixes the seat', (t) => {
  const w = installed();
  w.model('claude-fable-5-2').overflow = true;
  w.addModel('claude-fable-5-3', 'Fable 5.3');
  w.cycle();
  // 5.3 was withdrawn
  w.model('claude-fable-5-3').listed = false; w.model('claude-fable-5-3').behavior = 'gone';
  w.model('claude-fable-5-2').overflow = false;
  const s = session(w, 's-f');
  s.assistant();
  const ctx = s.hook(PROMPT);
  const rec = w.lines('log.jsonl').pop();
  t.ok('the previous judge (5.2) made that judgment instead', ctx.includes('🧭 Recommended') && rec.judge === 'claude-fable-5-2' && rec.healed?.judge === 'claude-fable-5-2');
  t.ok('notifies that it stood in', ctx.includes('🔔') && ctx.includes('previous judge'));
  w.cycle();
  t.ok('the next cycle sets the judge back to 5.2', w.read('judge.json').id === 'claude-fable-5-2');
});

scenario('A Claude Code option disappears', 'If an option used in the judgment call (--safe-mode) disappears, it switches to the older shape and keeps judging, and goes back to the clean shape when the option returns', (t) => {
  const w = installed();
  w.spec.flags = w.spec.flags.filter((f) => f !== '--safe-mode');
  w.spec.version = '2.2.0';
  const s = session(w, 's-flag');
  s.assistant();
  const ctx = s.hook(PROMPT);
  t.ok('from that judgment on, it switches to the older shape and answers', ctx.includes('🧭 Recommended') && w.lines('log.jsonl').pop().healed?.shape === 'legacy');
  t.ok('the next judgment calls with the older shape from the start (no wasted attempt)', w.read('judge.json').shape === 'legacy');
  const c = w.cycle();
  t.ok('reading the lineup also holds up with the older shape', w.step('lineup').ok === true);
  t.ok('records that the options changed', w.step('lineup').diff.some((d) => d.kind === 'flags-gone' && d.flags.includes('--safe-mode')) && c.result === 'steady');
  w.spec.flags = TODAY.flags;
  w.cycle();
  t.ok('when the option returns, it goes back to the clean shape', w.read('judge.json').shape === 'clean' && w.step('shape')?.restored === 'clean');
  // installing on an old version from the start
  const w2 = world();
  w2.spec.flags = w2.spec.flags.filter((f) => f !== '--safe-mode');
  w2.cycle();
  t.ok('a first install on a version without --safe-mode works too (older shape, through the baseline)', w2.read('judge.json')?.shape === 'legacy' && w2.read('baseline.json')?.runs === 5);
});

scenario('Reading the lineup is blocked', 'If Claude Code gives no model list or the response shape changes, judging continues with the previous lineup, and a person is told after three times in a row', (t) => {
  for (const mode of ['fail', 'moved']) {
    const w = installed();
    w.spec.initialize = mode;
    w.cycle(); w.cycle();
    t.ok(`${mode}: up to twice it quietly holds on with the previous lineup`, !w.notice('lineup-read') && w.step('lineup').ok === false);
    w.cycle();
    t.ok(`${mode}: notifies on the third time`, w.notice('lineup-read')?.level === 'hold');
    const s = session(w, `s-${mode}`);
    s.assistant();
    t.ok(`${mode}: judging keeps running meanwhile`, s.hook(PROMPT).includes('🧭 Recommended'));
    w.spec.initialize = 'ok';
    w.cycle();
    t.ok(`${mode}: once readable again, the notice clears`, !w.notice('lineup-read'));
  }
  const w = world();
  w.spec.initialize = 'fail';
  const s = session(w, 's-seed');
  s.assistant();
  t.ok('even if it was never readable, it judges with the seed lineup in the repository', s.hook(PROMPT).includes('🧭 Recommended'));
});

scenario('Quiet change: same name, different verdicts', 'If the model name and lineup stay the same but the verdicts change, the periodic check catches it against the baseline and measures the baseline again', (t) => {
  const w = installed();
  const old = w.read('baseline.json');
  w.write('baseline.json', { ...old, checked: iso(Date.now() - 31 * 86400e3) });
  w.cycle();
  t.ok('if nothing changed, it only checks and moves on', w.step('recheck')?.pass === true && !w.notice('judge-drift'));
  w.write('baseline.json', { ...w.read('baseline.json'), checked: iso(Date.now() - 31 * 86400e3) });
  w.model('claude-fable-5-2').behavior = 'shift:2';
  w.cycle();
  t.ok('if it changed, it catches it', w.step('recheck')?.pass === false, w.step('recheck')?.line);
  t.ok('notifies and measures the baseline again', !!w.notice('judge-drift') && w.read('baseline.json').mean_level > old.mean_level + 1);
});

scenario('The list runs ahead: claude does not know the effort name yet', 'If the list shows a new effort but calling it only warns and runs at the default effort, the silent downgrade counts as a failure and the judge does not move', (t) => {
  const w = installed();
  w.spec.efforts = [...LADDER];
  for (const m of w.spec.models) if (m.resolvedModel === 'claude-fable-5-2') m.supportedEffortLevels = [...LADDER, 'ultra'];
  w.cycle();
  t.ok('filtered out by the test call (effort)', w.step('probe-candidate')?.ok === false && w.step('probe-candidate').kind === 'effort');
  t.ok('the judge stays at max', w.read('judge.json').effort === 'max');
});

scenario('The way to read the current model changes', 'If the app session record (an undocumented file) disappears, it falls back to the transcript without making the session wait. If the hook ever reports the model directly, it uses that', (t) => {
  const w = installed();
  w.spec.answers = [{ match: 'bug', verdict: { model: 'sonnet', effort: 'medium', size: 'small' } }];
  const a = session(w, 's-app', { model: 'claude-opus-5-5', effort: 'high' });
  a.assistant();
  const ctxA = a.hook(PROMPT);
  t.ok('with the app record: gives a moment to switch when the model differs', ctxA.includes('--wait-switch --session s-app') && ctxA.includes('· now Opus·high'));
  const b = session(w, 's-noapp', { model: 'claude-opus-5-5', effort: 'xhigh', appRecord: false });
  b.assistant();
  const ctxB = b.hook(PROMPT);
  t.ok('without the app record: reads the current model from the transcript and does not make it wait', ctxB.includes('· now Opus·xhigh') && !ctxB.includes('--wait-switch'));
  const c = session(w, 's-given', { appRecord: false });
  const ctxC = c.hook(PROMPT, { input: { model: { id: 'claude-fable-5-2' }, effort: { level: 'max' } } });
  t.ok('if the hook input reports the model and effort, it uses that', ctxC.includes('· now Fable·max'));
  const d = session(w, 's-z2', { model: 'claude-zephyr-6', effort: 'high' });
  d.assistant();
  const ctxD = d.hook(PROMPT);
  t.ok('a session on an unknown family is not paused, and a notice asking a person is added', !ctxD.includes('--wait-switch') && ctxD.includes('🔔') && ctxD.includes('zephyr'));
});

scenario('A message sent mid-turn', 'A message sent while work is running does not pause it even if the model differs (that would cut off the work in progress)', (t) => {
  const w = installed();
  w.spec.answers = [{ match: 'bug', verdict: { model: 'sonnet', effort: 'medium', size: 'small' } }];
  const s = session(w, 's-mid', { model: 'claude-opus-5-5', effort: 'high' });
  s.user('Rewrite the whole order screen'); s.midTurn();
  s.queueOnly(PROMPT);
  const ctx = s.hook(PROMPT, { write: false });
  t.ok('the recommendation shows but it does not wait', ctx.includes('🧭 Recommended Sonnet·high') && !ctx.includes('--wait-switch'));
  t.ok('recorded in the log as "mid-turn"', w.lines('log.jsonl').pop().mid === true);
});

scenario('The app puts a note in front of an instruction', 'In a session with linked sessions the app sends the person\'s instruction with a note in front. The typed text is still judged. The first message another session sent when it started this one is not judged; only the fact that it was skipped is recorded', (t) => {
  const w = installed();
  // If the note text reached the judge, the first answer (Fable·max) would come out. If only the typed text reaches it, the second answer (Sonnet·medium) comes out.
  w.spec.answers = [{ match: 'linked sessions', verdict: { model: 'fable', effort: 'max', size: 'large' } }, { match: 'bug', verdict: { model: 'sonnet', effort: 'medium', size: 'small' } }];
  const NOTE = '<system-reminder>\nTwo linked sessions: one is running and one is idle.\n</system-reminder>';
  const judged = () => w.calls().length;
  const rows = () => w.lines('log.jsonl');

  // A. An instruction with a note in front, in a conversation already under way
  const a = session(w, 's-noted', { model: 'claude-opus-5-5', effort: 'high' });
  a.user('Take a look around the order screen', Date.now() - 60000); a.assistant('Looked around.', { at: Date.now() - 50000 });
  const atA = Date.now();
  a.userNoted([NOTE], PROMPT, atA);
  const ctxA = a.hook(`${NOTE}\n${PROMPT}`, { write: false });
  const rowA = rows().pop();
  t.ok('an instruction with a note in front is judged too, and gets a moment to switch when the model differs', ctxA.includes('🧭 Recommended Sonnet·high') && ctxA.includes('--wait-switch --session s-noted'), ctxA.slice(0, 160));
  t.ok('the judge received only what the person typed (the note did not reach it)', w.calls().pop()?.answer === 'sonnet·medium', w.calls().pop()?.answer);
  t.ok('the log records that a note was attached, and holds none of the note text', rowA.noted === true && rowA.waited === true && !rowA.mid && !rowA.fresh && !JSON.stringify(rowA).includes('linked sessions'), JSON.stringify(rowA).slice(0, 300));
  t.ok('when the learning loop takes a past instruction back out, it takes only the typed text', caseInput(a.file, iso(atA))?.prompt === PROMPT);
  const turns = turnsOf(a.file);
  t.ok('a message with a note in front starts a new turn too (it is not folded into the turn before)', turns.length === 2 && turns[1].len === PROMPT.length, `${turns.length} turns`);

  // B. A short continuation after a note, or news from another session after a note, is skipped (no model call)
  a.assistant();
  const n1 = judged(), l1 = rows().length;
  a.userNoted([NOTE, NOTE], 'commit');
  const ctxB = a.hook(`${NOTE}\n${NOTE}\ncommit`, { write: false });
  const ctxC = a.hook(`${NOTE}\n<side-sessions-event>\nA session you started finished its turn. It says it fixed the login bug.\n</side-sessions-event>`, { write: false });
  t.ok('a short continuation after a note is skipped', ctxB === '' && ctxC === '' && judged() === n1 && rows().length === l1);

  // C. A message sent while work is running, with a note in front: recognized as "mid-turn" even though the queue record carries no text
  const m = session(w, 's-noted-mid', { model: 'claude-opus-5-5', effort: 'high' });
  m.user('Rewrite the whole order screen'); m.midTurn();
  m.queueOnly(undefined);
  const ctxD = m.hook(`${NOTE}\n${PROMPT}`, { write: false });
  t.ok('mid-turn: the recommendation shows but it does not wait', ctxD.includes('🧭 Recommended Sonnet·high') && !ctxD.includes('--wait-switch') && rows().pop().mid === true);

  // D. A session another session started: its first message (the brief) is not a person's instruction
  const BRIEF = 'Take over the release preparation. Sort the login screen bug list and translate the manual into English. When done, report what you changed.';
  const b = session(w, 's-launched', { model: 'claude-opus-5-5', effort: 'high' });
  b.setApp('claude-opus-5-5', 'high', { titleSource: 'tool' });
  const n2 = judged();
  const ctxE = b.hook(`${NOTE}\n\n${BRIEF}`, { write: false }); // while the transcript file does not exist yet
  const rowE = rows().pop();
  t.ok('the first message of a started session is not judged (no model call, nothing said to the session)', ctxE === '' && judged() === n2);
  t.ok('the fact that it was skipped stays in the log, with no text', rowE.kind === 'skip' && rowE.why === 'brief' && rowE.session === 's-launched' && !JSON.stringify(rowE).includes('release preparation'), JSON.stringify(rowE));
  b.user(`${NOTE}\n\n${BRIEF}`); // the same holds when the hook runs after that message is already written to the record
  const ctxE2 = b.hook(`${NOTE}\n\n${BRIEF}`, { write: false });
  t.ok('the same holds when the first message is already in the record', ctxE2 === '' && judged() === n2 && rows().pop().why === 'brief');
  b.assistant('The release preparation is done.');
  b.userNoted([NOTE], PROMPT);
  const ctxF = b.hook(`${NOTE}\n${PROMPT}`, { write: false });
  t.ok('even in a started session, an instruction a person comes and types is judged', ctxF.includes('🧭 Recommended Sonnet·high') && rows().pop().noted === true);

  // D-2. A fork: a session started from a copy of another session's conversation. The record is long, so only its end is read; if no response of this session follows the copied lines (which carry the original session's id), it is still the first message
  const f = session(w, 's-forked', { model: 'claude-opus-5-5', effort: 'high' });
  f.setApp('claude-opus-5-5', 'high', { titleSource: 'tool' });
  const raw = (o) => appendFileSync(f.file, JSON.stringify(o) + '\n');
  for (let k = 0; k < 70; k++) {
    raw({ sessionId: 's-parent', type: 'user', timestamp: iso(Date.now() - 9e6 + k * 2000), uuid: `pu${k}`, message: { role: 'user', content: `Old instruction ${k} ${'x'.repeat(9000)}` } });
    raw({ sessionId: 's-parent', type: 'assistant', timestamp: iso(Date.now() - 9e6 + k * 2000 + 1000), effort: 'high', uuid: `pa${k}`, message: { id: `msg_p${k}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', usage: { input_tokens: 10, cache_read_input_tokens: 40000, output_tokens: 20 } } });
  }
  raw({ sessionId: 's-forked', type: 'assistant', timestamp: iso(Date.now() - 1000), uuid: 'syn', message: { id: 'msg_syn', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }], stop_reason: 'stop_sequence' } });
  const n3 = judged();
  const ctxK = f.hook(`${NOTE}\n\n${BRIEF}`, { write: false });
  t.ok('the first message of a session started from a copied conversation is not judged either', ctxK === '' && judged() === n3 && rows().pop().why === 'brief', JSON.stringify(rows().pop()).slice(0, 200));
  f.user(`${NOTE}\n\n${BRIEF}`); f.assistant('The work is done.');
  f.userNoted([NOTE], PROMPT);
  t.ok('once that session has responded, an instruction a person types is judged', f.hook(`${NOTE}\n${PROMPT}`, { write: false }).includes('🧭 Recommended Sonnet·high') && !rows().pop().fresh);
  // D-3. A started session that has run for a long time: even when no response line shows in the end of the record (after a very long paste), it is not taken for a first message
  const g = session(w, 's-long', { model: 'claude-opus-5-5', effort: 'high' });
  g.setApp('claude-opus-5-5', 'high', { titleSource: 'tool' });
  g.user(`${NOTE}\n\n${BRIEF}`, Date.now() - 80000); g.assistant('The work is done.', { at: Date.now() - 70000 });
  g.user(`Use this record for reference ${'y'.repeat(600000)}`, Date.now() - 60000);
  g.userNoted([NOTE], PROMPT);
  t.ok('a long-running session is not taken for a first message even when no response shows in the end of the record; it is judged', g.hook(`${NOTE}\n${PROMPT}`, { write: false }).includes('🧭 Recommended Sonnet·high') && !rows().pop().fresh);
  // D-4. The day the session id the hook receives stops matching the id written in the record: treating every line as copied would mean "always the first message", and a person's messages would be skipped from then on. That does not happen
  const x = session(w, 's-mismatch', { model: 'claude-opus-5-5', effort: 'high' });
  x.setApp('claude-opus-5-5', 'high', { titleSource: 'tool' });
  const rawX = (o) => appendFileSync(x.file, JSON.stringify({ sessionId: 's-other-id', ...o }) + '\n');
  rawX({ type: 'user', timestamp: iso(Date.now() - 60000), uuid: 'xu', message: { role: 'user', content: `${NOTE}\n\n${BRIEF}` } });
  rawX({ type: 'assistant', timestamp: iso(Date.now() - 50000), effort: 'high', uuid: 'xa', message: { id: 'msg_x', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'The work is done.' }], stop_reason: 'end_turn', usage: { input_tokens: 10, cache_read_input_tokens: 40000, output_tokens: 20 } } });
  t.ok('even when the session id does not match the record, a person\'s message after a response is judged', x.hook(`${NOTE}\n${PROMPT}`, { write: false }).includes('🧭 Recommended Sonnet·high') && !rows().pop().fresh);

  // E. The first message of a session a person opened: judged even with a note in front (no tool set the title)
  const h = session(w, 's-human-first', { model: 'claude-opus-5-5', effort: 'high' });
  const ctxG = h.hook(`${NOTE}\n${PROMPT}`, { write: false });
  const rowG = rows().pop();
  t.ok('the first message of a session a person opened is judged even with a note in front, and recorded as a first message', ctxG.includes('🧭 Recommended Sonnet·high') && rowG.noted === true && rowG.fresh === true, JSON.stringify(rowG).slice(0, 300));
  // F. Known limit: when the first message of a started session arrives without a note, nothing tells it apart from a person's message, so it is judged as before
  const p = session(w, 's-plain-first', { model: 'claude-opus-5-5', effort: 'high' });
  p.setApp('claude-opus-5-5', 'high', { titleSource: 'tool' });
  const ctxH = p.hook(PROMPT, { write: false });
  t.ok('a first message with no note is judged as before (known limit)', ctxH.includes('🧭 Recommended Sonnet·high') && !rows().pop().noted);

  // G. While waiting, if the person sends a message with a note in front, the watcher notices and steps back (it used to miss it and keep waiting)
  a.userNoted([NOTE], 'Just go ahead with the current settings', Date.now() + 1500);
  const r = w.run(['--wait-switch', '--session', 's-noted', '--timeout', '8']);
  t.ok('the watcher notices a person\'s message that has a note in front', r.stdout.startsWith('direct:') && rows().pop().kind === 'wait-direct', r.stdout.slice(0, 120));
});

scenario('Minor work stays quiet', 'Recommendations and pauses are for the main work, the part that spends the tokens. Questions, checks, commits and pushes inside that work get no line and no pause. Large work, and work that is too much for the current model, are still announced', (t) => {
  const w = installed();
  w.cfg.block_on = 'worth'; w.cfg.show_on = 'main';
  t.ok('the shipped policy file has known values for pausing and showing', ['model', 'worth', 'any', 'never'].includes(BASECFG.block_on) && ['always', 'main', undefined].includes(BASECFG.show_on), `${BASECFG.block_on} / ${BASECFG.show_on}`);
  w.spec.answers = [
    { match: 'Convert all', verdict: { model: 'sonnet', effort: 'high', size: 'large', prev: 'na' } },
    { match: 'commit and push', verdict: { model: 'sonnet', effort: 'medium', size: 'small', prev: 'ok' } },
    { match: 'in one line', verdict: { model: 'sonnet', effort: 'low', size: 'answer', prev: 'ok' } },
    { match: 'Add a caption', verdict: { model: 'sonnet', effort: 'medium', size: 'medium', prev: 'ok' } },
    { match: 'needs a redesign', verdict: { model: 'fable', effort: 'high', size: 'small', prev: 'ok' } },
  ];
  const BIG = 'Convert all forty report templates to the new page layout';
  const COMMIT = 'Good, commit and push what you just did';
  const ASK = 'Explain in one line why you split it that way';
  const MID = 'Add a caption under each chart on the summary page';
  const HARD = 'Decide whether the structure of this screen needs a redesign';
  const rows = () => w.lines('log.jsonl');
  const judged = () => w.calls().length;

  // A. One piece of work runs on in a session (high model) whose conversation is already long: a large instruction → commit and push → a short question → medium work
  const a = session(w, 's-flow', { model: 'claude-fable-5-2', effort: 'xhigh' });
  a.user('Take a look at the templates folder', Date.now() - 90000); a.assistant('I looked through it.', { at: Date.now() - 80000, ctx: 250000 });
  const n0 = judged();
  const c1 = a.hook(BIG);
  t.ok('large main work: it waits and gives time to switch, even for a recommendation to go down', c1.includes('🧭 Recommended Sonnet·xhigh') && c1.includes('--wait-switch') && rows().pop().waited === true && rows().pop().shown === undefined, c1.slice(0, 160));
  a.assistant('Converted.', { ctx: 260000 });
  const c2 = a.hook(COMMIT);
  const r2 = rows().pop();
  t.ok('the commit and push that follow: no line and no pause (nothing is passed to the session\'s Claude)', c2 === '', c2.slice(0, 160));
  t.ok('it was still judged, and the log records it as hidden', judged() === n0 + 2 && r2.verdict?.model === 'sonnet' && r2.verdict.size === 'small' && r2.waited === false && r2.shown === false, JSON.stringify({ n: judged() - n0, v: r2.verdict, waited: r2.waited, shown: r2.shown }));
  a.assistant('Committed and pushed.', { ctx: 262000 });
  const c3 = a.hook(ASK);
  t.ok('the short question that follows: no line and no pause', c3 === '' && rows().pop().shown === false && rows().pop().waited === false, c3.slice(0, 160));
  a.assistant('I split it like this.', { ctx: 263000 });
  const c4 = a.hook(MID);
  const r4 = rows().pop();
  t.ok('medium work, conversation already long: the line shows but it does not wait (switching would cost a re-read of the long conversation)', c4.includes('🧭 Recommended Sonnet·high') && !c4.includes('--wait-switch') && r4.waited === false && r4.shown === undefined, c4.slice(0, 160));

  // B. In a session whose conversation is still short, medium work waits too
  const b = session(w, 's-short', { model: 'claude-fable-5-2', effort: 'xhigh' });
  b.assistant('Ready.', { ctx: 30000 });
  const cb = b.hook(MID);
  t.ok('medium work, short conversation: it waits', cb.includes('--wait-switch') && rows().pop().waited === true, cb.slice(0, 160));
  const b2 = session(w, 's-first', { model: 'claude-fable-5-2', effort: 'xhigh' });
  const cb2 = b2.hook(MID);
  const rb2 = rows().pop();
  t.ok('the first instruction of a new session (no response yet) waits when it is medium work: there is no conversation to re-read, so it is the cheapest moment to switch', cb2.includes('--wait-switch') && rb2.waited === true && rb2.fresh === true && rb2.ctx === undefined, JSON.stringify({ waited: rb2.waited, fresh: rb2.fresh, ctx: rb2.ctx }));
  const b3 = session(w, 's-first-small', { model: 'claude-fable-5-2', effort: 'xhigh' });
  const cb3 = b3.hook(COMMIT);
  t.ok('even the first instruction of a new session gets no line and no pause when it is minor work', cb3 === '' && rows().pop().shown === false, cb3.slice(0, 160));

  // C. Work that is too much for the current model is announced even if it looks minor
  const c = session(w, 's-up', { model: 'claude-opus-5-5', effort: 'high' });
  c.assistant('Fixed.', { ctx: 250000 });
  const cc = c.hook(HARD);
  t.ok('a recommendation to go up waits even when the work looks minor (a quality problem)', cc.includes('🧭 Recommended Fable·xhigh') && cc.includes('--wait-switch') && rows().pop().waited === true, cc.slice(0, 160));
  c.user('Rewrite the payment screen from scratch'); c.midTurn();
  c.queueOnly(HARD);
  const cm = c.hook(HARD, { write: false });
  t.ok('work too much for the current model, sent mid-turn: it does not wait, but the line shows', cm.includes('🧭 Recommended Fable·xhigh') && !cm.includes('--wait-switch') && rows().pop().shown === undefined, cm.slice(0, 160));
  c.queueOnly(COMMIT);
  const cq = c.hook(COMMIT, { write: false });
  t.ok('a minor message sent mid-turn: no line', cq === '' && rows().pop().shown === false && rows().pop().mid === true, cq.slice(0, 160));

  // D. A notice meant for the person still gets through when the line is hidden
  w.write('notices.json', { 'test:hold': { text: 'Test notice: there is something for a person to decide', level: 'hold', since: iso(Date.now()), until: null } });
  const d = session(w, 's-note', { model: 'claude-fable-5-2', effort: 'xhigh' });
  d.assistant('Done.', { ctx: 250000 });
  const cd = d.hook(COMMIT);
  t.ok('a notice (🔔) is still added to the end of the answer when the line is hidden', cd.includes('🔔 Test notice') && !cd.includes('🧭') && rows().pop().shown === false, cd.slice(0, 200));
  w.write('notices.json', {});

  // E. Setting the policy back gives the earlier behavior
  w.cfg.show_on = 'always';
  const e = session(w, 's-always', { model: 'claude-fable-5-2', effort: 'xhigh' });
  e.assistant('Done.', { ctx: 250000 });
  const ce = e.hook(COMMIT);
  t.ok('with showing set to always, minor work shows the line (it does not wait)', ce.includes('🧭 Recommended Sonnet·high') && !ce.includes('--wait-switch') && rows().pop().shown === undefined, ce.slice(0, 160));
  w.cfg.block_on = 'model'; w.cfg.show_on = 'main';
  const f = session(w, 's-model', { model: 'claude-fable-5-2', effort: 'xhigh' });
  f.assistant('Done.', { ctx: 250000 });
  const cf = f.hook(COMMIT);
  t.ok('with pausing set to model, minor work waits too, and a line is never hidden when the session waits', cf.includes('--wait-switch') && cf.includes('🧭 Recommended Sonnet·high') && rows().pop().waited === true && rows().pop().shown === undefined, cf.slice(0, 160));

  const rep = w.run(['--report']).stdout;
  t.ok('the report shows how many lines were hidden', /hid the line for minor work 5 times/.test(rep), (rep.match(/Last 7 days[^\n]*/) || [''])[0].slice(0, 200));
});

scenario('A person changes the policy','When the policy file is edited, a cycle runs right away at the next instruction to apply it. Even a judge pinned lower moves only after verification', (t) => {
  const w = installed();
  w.cfg.judge_effort = 'high';
  const s = session(w, 's-pol');
  s.assistant();
  s.hook(PROMPT, { env: { MODEL_ADVISOR_NO_CYCLE: null } });
  t.ok('the hook notices the policy changed and starts the loop', w.read('cycle.json').kick_why === 'policy-changed', w.read('cycle.json').kick_why);
  t.ok('that instruction is still judged by the verified judge (max)', w.lines('log.jsonl').filter((r) => r.verdict).pop().effort === 'max');
  return (async () => {
    for (let i = 0; i < 200 && w.read('judge.json').effort !== 'high'; i++) await sleep(300);
    t.ok('the background cycle verified and moved the judge to high', w.read('judge.json').effort === 'high' && w.read('judge.json').history.pop().why === 'policy');
    for (let i = 0; i < 100 && existsSync(join(w.state, 'locks', 'cycle.lock')); i++) await sleep(200);
    w.cfg.judge_model = 'claude-nonexistent-9';
    w.cycle();
    t.ok('pinning a model that does not exist does not move the judge and notifies', w.read('judge.json').id === 'claude-fable-5-2' && !!w.notice('judge-candidate'));
  })();
});

scenario('The app updates', 'When the app installs a new claude executable (the path changes), a cycle runs right away at the next instruction instead of waiting for the check interval', (t) => {
  const w = installed();
  w.write('cycle.json', { ...w.read('cycle.json'), bin: '/old/claude', last: iso(Date.now()) });
  const s = session(w, 's-bin');
  s.assistant();
  s.hook(PROMPT, { env: { MODEL_ADVISOR_NO_CYCLE: null } });
  t.ok('the hook notices the executable changed and starts the loop', w.read('cycle.json').kick_why === 'binary-changed');
  return (async () => {
    const n = w.lines('cycles.jsonl').length;
    for (let i = 0; i < 200 && w.lines('cycles.jsonl').length === n; i++) await sleep(300);
    t.ok('a cycle ran in the background even after the hook finished', w.lines('cycles.jsonl').length > n);
  })();
});

/** Plants past judgments in the log and transcript. rows: [{ text, verdict, ran: [model id, effort], requests, reaction: the user's reaction afterwards }] */
function plant(w, sid, rows, startAt) {
  const s = session(w, sid, { appRecord: false });
  const ids = [];
  let prev = 'na';
  const all = [...rows, { text: 'Thanks. Let\'s move on, summarize what we have done so far', verdict: { model: 'sonnet', effort: 'low', size: 'answer' }, ran: ['claude-sonnet-5-5', 'low'], requests: 1, closing: true }];
  all.forEach((r, i) => {
    const t0 = startAt + i * 600e3;
    s.user(r.text, t0 - 500);
    s.assistant('Done. Please take a look.', { requests: r.requests, at: t0 + 5000, m: r.ran[0], e: r.ran[1] });
    const id = `${sid}-${i}`;
    appendFileSync(join(w.state, 'log.jsonl'), JSON.stringify({ ts: iso(t0 + 8000), id, t0: iso(t0), session: sid, tp: s.file, ms: 5000, verdict: { ...r.verdict, prev, why: r.why || 'planted verdict' }, current: { model: r.ran[0], effort: r.ran[1] }, judge: 'claude-fable-5-2', effort: 'max', shape: 'clean', cost: 0.03, waited: false }) + '\n');
    if (!r.closing) ids.push(id);
    prev = r.reaction || 'ok';
  });
  return ids;
}

scenario('Learning loop: learn from the record, without learning the wrong things', 'A narrow note with enough evidence is attached after verification; a note drawn from habit, or one that shakes verdicts across the board, is not. When the judge changes, notes and seen cases are re-verified', (t) => {
  const w = installed();
  const day = Date.now() - 3 * 86400e3;
  // Planted (1): adding one column in a migration. The verdict was Opus·high, it ran on Sonnet·medium, and the user accepted the result (five times).
  const good = plant(w, 's-good', [1, 2, 3, 4, 5].map((k) => ({ text: `Write a migration that adds one memo column to table ${k} #planted`, verdict: { model: 'opus', effort: 'high', size: 'small' }, ran: ['claude-sonnet-5-5', 'medium'], requests: 4, reaction: 'ok', why: 'A DB change that is hard to undo' })), day);
  // Planted (2): the user's habit. The verdict was Sonnet·medium, but it always ran on Fable·max (six times). This is not proof the verdict was wrong.
  const habit = plant(w, 's-habit', [1, 2, 3, 4, 5, 6].map((k) => ({ text: `Move the sort button on list screen ${k}`, verdict: { model: 'sonnet', effort: 'medium', size: 'small' }, ran: ['claude-fable-5-2', 'max'], requests: 3, reaction: 'ok', why: 'A short screen edit' })), day + 86400e3);
  // Planted (3): work that ran as recommended but had to be redone (three times).
  const redo = plant(w, 's-redo', [1, 2, 3].map((k) => ({ text: `Fix notification copy ${k} #fellshort`, verdict: { model: 'sonnet', effort: 'low', size: 'small' }, ran: ['claude-sonnet-5-5', 'medium'], requests: 2, reaction: 'redo', why: 'A copy edit' })), day + 2 * 86400e3);
  w.spec.answers = [{ match: '#planted', verdict: { model: 'opus', effort: 'high', size: 'small' } }, { match: '#fellshort', verdict: { model: 'sonnet', effort: 'low', size: 'small' } }];
  w.spec.noteEffects = [{ match: 'raise every instruction broadly', shift: 3 }, { match: 'simple migration', shift: -6, only: '#planted' }];

  // Act 1: two bad proposals
  w.spec.proposal = { summary: 'Should go up', notes: [
    { text: 'Every instruction that changes a screen needs the highest model', kind: 'fit', expect: 'model_up', cases: habit },
    { text: 'Copy edits also had to be redone, so raise every instruction broadly', kind: 'fit', expect: 'model_up', cases: redo },
  ] };
  w.cycle('--learn');
  let L = w.lastLearn();
  t.ok('outcome fill: attached what actually happened to 14 judgments', L.rows === 14 && w.lines('log.jsonl').filter((r) => r.kind === 'outcome' && !r.none).length === 14, `rows ${L.rows}`);
  t.ok('a note citing habit (rows that ran higher than recommended) fails the machine check', L.rejected?.[0]?.why.includes('only 0 point'), L.rejected?.[0]?.why);
  t.ok('a note that keeps the evidence rules but raises verdicts across the board fails the reference-question gate', /Gate failed/.test(L.rejected?.[1]?.why || ''), L.rejected?.[1]?.why);
  t.ok('nothing was attached and it records "no change"', L.result === 'no-change' && !(w.read('learned.json')?.notes || []).length);

  // Act 1b: a note the judge does not follow (the verdict is the same with or without it). It keeps the evidence rules and does not shake the reference questions, but it has no effect, so it is not attached.
  // (A case found in an experiment with the real judge on 2026-12-05: the judge ignored a broad note that conflicted with the rubric.)
  const before = w.calls().length;
  w.spec.proposal = { summary: 'A note with no effect', notes: [{ text: 'Instructions that fix notification copy end up redone, so see them a notch higher', kind: 'fit', expect: 'effort_up', cases: redo }] };
  w.cycle('--learn', '--learn-force');
  L = w.lastLearn();
  t.ok('a note the judge does not follow fails as "no effect" (the cited cases are re-judged without and with it)', /no effect/.test(L.rejected?.[0]?.why || '') && L.rejected[0].rechecked.tried === 3 && L.rejected[0].rechecked.moved === 0, JSON.stringify(L.rejected));
  t.ok('a note with no effect does not trigger the reference questions (done after six judgments)', w.calls().length - before === 6, `${w.calls().length - before} calls`);

  // Act 2: a good proposal
  w.spec.proposal = { summary: 'One narrow note', notes: [{ text: 'A simple migration that adds one column was fine with a lower model', kind: 'fit', expect: 'model_down', cases: good }] };
  w.cycle('--learn', '--learn-force');
  L = w.lastLearn();
  const learned = w.read('learned.json');
  t.ok('a narrow note with five cited cases passes the gate and is attached', L.result === 'changed' && learned.notes.length === 1 && learned.version === 1, JSON.stringify(L.rejected));
  t.ok('re-judged the cited cases without and with the note, and confirmed the note moved the verdicts the way it says', L.adopted[0].rechecked.tried >= 2 && L.adopted[0].rechecked.moved === L.adopted[0].rechecked.tried);
  t.ok('the note has an expiry date and a version number', !!learned.notes[0].expires && learned.history.length === 1);
  t.ok('kept eight seen cases separately (used to verify the next judge)', w.read('cases.json').cases.length === 8);
  const s = session(w, 's-after');
  s.assistant();
  s.hook(PROMPT);
  t.ok('from the next judgment on, the rubric goes out with the note attached', w.calls().pop().notes === 1);

  // Act 3: the judge changes → re-verify notes and seen cases
  w.model('claude-fable-5-2').overflow = true;
  w.addModel('claude-fable-5-3', 'Fable 5.3');
  w.cycle();
  t.ok('the note passed the gate with the new judge too and survived', w.step('notes')?.kept === true && w.read('learned.json').notes.length === 1);
  t.ok('measured again with the cited cases whether the note still has an effect on the new judge', w.step('notes').effects?.[0]?.tried >= 2 && w.step('notes').effects[0].moved === w.step('notes').effects[0].tried, JSON.stringify(w.step('notes')));
  t.ok('asked the new judge about the eight seen cases', w.step('cases')?.n === 8, JSON.stringify(w.step('cases')));
  t.ok('contradictions do not exceed half, so no notice (3/8)', w.step('cases').contra === 3 && !w.notice('cases-contra'));

  // Act 4: the note shakes the new judge
  const w2 = world(w.dir);
  w2.spec = clone(w.spec); w2.cfg = clone(w.cfg);
  cpSync(join(w.home, 'projects'), join(w2.home, 'projects'), { recursive: true });
  for (const f of ['log.jsonl', 'cases.json', 'learned.json']) writeFileSync(join(w2.state, f), readFileSync(join(w2.state, f), 'utf8').split(w.home).join(w2.home));
  w2.model('claude-fable-5-3').overflow = true;
  w2.addModel('claude-fable-5-4', 'Fable 5.4', { noteEffects: [{ match: 'simple migration', shift: 4 }], answers: [{ match: '#planted', verdict: { model: 'fable', effort: 'max' } }, { match: '#fellshort', verdict: { model: 'sonnet', effort: 'low' } }] });
  w2.cycle();
  t.ok('a note that fails the gate with the new judge is dropped', w2.step('notes')?.kept === false && w2.read('learned.json').notes.length === 0 && !!w2.notice('notes-retired'));
  t.ok('if the new judge contradicts most seen cases, a person is told', w2.step('cases')?.contra === 8 && w2.notice('cases-contra')?.level === 'hold');
  const r = w2.run(['--rollback-notes']);
  t.ok('a person can roll the notes back to the previous version', /Rolled the learned notes back/.test(r.stdout) && w2.read('learned.json').notes.length === 1);

  // Act 5: the new judge gives the same verdict without the note (it now judges that way on its own) → drop only that note, which is no longer needed
  const w3 = world(w.dir);
  w3.spec = clone(w.spec); w3.cfg = clone(w.cfg);
  cpSync(join(w.home, 'projects'), join(w3.home, 'projects'), { recursive: true });
  for (const f of ['log.jsonl', 'cases.json', 'learned.json']) writeFileSync(join(w3.state, f), readFileSync(join(w3.state, f), 'utf8').split(w.home).join(w3.home));
  w3.model('claude-fable-5-3').overflow = true;
  w3.addModel('claude-fable-5-4', 'Fable 5.4', { noteEffects: [], answers: [{ match: '#planted', verdict: { model: 'sonnet', effort: 'medium' } }, { match: '#fellshort', verdict: { model: 'sonnet', effort: 'high' } }] });
  w3.cycle();
  t.ok('a note the new judge no longer needs is dropped on its own, with a notice', w3.step('notes')?.kept === true && w3.step('notes').retired === 1 && w3.read('learned.json').notes.length === 0 && /no longer needs them/.test(w3.notice('notes-retired')?.text || ''), JSON.stringify(w3.step('notes')));
  t.ok('this judge does not contradict the seen cases (0/8)', w3.step('cases')?.n === 8 && w3.step('cases').contra === 0, JSON.stringify(w3.step('cases')));
});

// ---------------------------------------------------------------------------------------------------------------
let failed = 0, total = 0;
const t0 = Date.now();
for (const sc of S) {
  if (only && !sc.name.includes(only)) continue;
  console.log(`\n■ ${sc.name}\n  Hypothesis: ${sc.hypothesis}`);
  const t = { ok: (label, cond, detail) => { total++; if (!cond) failed++; console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${!cond && detail ? `  ← ${detail}` : ''}`); } };
  try { await sc.fn(t); } catch (e) { failed++; total++; console.log(`  FAIL the scenario crashed midway: ${String(e?.stack || e).slice(0, 400)}`); }
}
console.log(`\n${total} checks: ${failed ? `${failed} failed` : 'all passed'} (${Math.round((Date.now() - t0) / 1000)} s)`);
if (!KEEP) for (const d of worlds) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
else console.log('Temporary folders:', worlds.join('\n  '));
process.exit(failed ? 1 : 0);
