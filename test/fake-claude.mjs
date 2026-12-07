#!/usr/bin/env node
// A fake claude. It makes up lineups that have not arrived yet (new models, new effort levels, removed options, changed responses) to rehearse how the loops hold up.
// It mimics exactly the output shape the real claude gives (measured with 2.1.335 on 2026-12-05). It calls no model, so it costs nothing.
//
// How to plug it in: CLAUDE_CODE_EXECPATH=this file, FAKE_CLAUDE_SPEC=a JSON file describing the lineup, FAKE_CLAUDE_STATE=an empty folder for the fake to use
//
// The lineup (spec):
// {
//   "version": "9.0.0",
//   "flags": ["--model", ...],            // options it accepts. An option not listed makes it die with "unknown option", like the real one. Omit to accept everything.
//   "initialize": "ok" | "fail" | "moved",// lineup read response. fail = no answer, moved = an answer arrives but without the model list (the protocol changed)
//   "efforts": ["low", ...],              // every effort name claude knows. Omit to collect the models' efforts.
//   "models": [{ "value", "resolvedModel", "displayName", "description", "supportedEffortLevels", "overflow",
//                "listed": true,          // false = not in the list but still callable (an old model that stepped back)
//                "behavior": "replay" | "top" | "shift:2" | "garbage" | "gone" | "swap:<other id>" | "slow",
//                "cost": 0.03 }],
//   "answers": [{ "match": "text fragment", "verdict": {...} }],  // answers for instructions that are not reference questions (can also be set per model)
//   "noteEffects": [{ "match": "note text fragment", "shift": 3, "only": "instruction text fragment" }],
//                                          // if this note is attached to the rubric, raise the answer by this much (with only, just for instructions containing that text)
//   "proposal": {...}                      // the proposal to give for the learning loop's "review" call
// }

import { readFileSync, appendFileSync, mkdirSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const spec = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SPEC, 'utf8'));
const stateDir = process.env.FAKE_CLAUDE_STATE || join(HERE, '.fake-state');
mkdirSync(stateDir, { recursive: true });
const note = (o) => { try { appendFileSync(join(stateDir, 'calls.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...o }) + '\n'); } catch {} };
const val = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (args.includes('--version')) { console.log(`${spec.version || '9.0.0'} (Claude Code)`); process.exit(0); }
if (args.includes('--help')) {
  console.log('Usage: claude [options] [command] [prompt]\n\nOptions:\n' + (spec.flags || []).map((f) => `  ${f}`).join('\n'));
  process.exit(0);
}

// option check: the real claude prints "error: unknown option '--x'" for an unknown option and exits with 1.
if (spec.flags) {
  const takesValue = new Set(['--model', '--effort', '--system-prompt', '--tools', '--setting-sources', '--output-format', '--input-format']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) continue;
    if (a === '-p') continue;
    if (!spec.flags.includes(a)) { process.stderr.write(`error: unknown option '${a}'\n`); note({ kind: 'unknown-flag', flag: a }); process.exit(1); }
    if (takesValue.has(a)) i++;
  }
}

const stdin = readFileSync(0, 'utf8');

// -- reading the lineup (initialize control request) ---------------------------------
if (val('--input-format') === 'stream-json') {
  note({ kind: 'initialize', mode: spec.initialize || 'ok' });
  if (spec.initialize === 'fail') process.exit(1);
  const listed = (spec.models || []).filter((m) => m.listed !== false).map(({ behavior, cost, listed: _l, ...m }) => m);
  const response = spec.initialize === 'moved'
    ? { commands: [], catalog: listed } // the protocol changed, so models arrives under another name
    : { commands: [], models: listed, claude_code_version: spec.version || '9.0.0' };
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'init-1', response } }));
  process.exit(0);
}

// -- model call ----------------------------------------------------------------------
const modelArg = String(val('--model') || '');
const effortArg = String(val('--effort') || '');
const system = String(val('--system-prompt') || '');
const bare = (s) => String(s || '').replace(/\[.*?\]/g, '');
const m = (spec.models || []).find((x) => bare(x.resolvedModel) === bare(modelArg) || x.value === modelArg);
const usage = { input_tokens: 1500, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const out = (o) => { console.log(JSON.stringify(o)); };

if (!m || m.behavior === 'gone') {
  note({ kind: 'call', model: modelArg, effort: effortArg, result: 'unknown-model' });
  process.stderr.write('[claude-code:unrecognized_model]\n');
  out({ type: 'result', subtype: 'success', is_error: true, api_error_status: 404, result: `There's an issue with the selected model (${modelArg}). It may not exist or you may not have access to it.`, total_cost_usd: 0, usage: {}, modelUsage: {} });
  process.exit(1);
}

const known = spec.efforts || [...new Set((spec.models || []).flatMap((x) => x.supportedEffortLevels || []))];
if (!known.includes(effortArg)) process.stderr.write(`Unknown --effort value '${effortArg}' — ignoring it and using the default effort\n`);

// read the lineup from the rubric text (this also shows whether the loop passed the new lineup to the judge correctly).
const fams = [...system.matchAll(/^- ([a-z]+) = (.*?) · efforts: ([^·\n]+)/gm)].map((x) => ({ name: x[1], title: x[2].trim(), efforts: x[3].split(',').map((s) => s.trim()).filter(Boolean) }));
const seen = { lineup: fams.map((f) => `${f.name}=${f.title}:${f.efforts.join('/')}`), notes: ((system.split('## Learned from the record')[1] || '').split('\n## ')[0].match(/^- /gm) || []).length };
const seats = fams.flatMap((f) => f.efforts.map((e) => ({ model: f.name, effort: e })));
const shiftBy = (v, k) => {
  const i = seats.findIndex((s) => s.model === v.model && s.effort === v.effort);
  if (i < 0 || !k) return v;
  const t = seats[Math.max(0, Math.min(seats.length - 1, i + k))];
  return { ...v, model: t.model, effort: t.effort };
};

let text;
const behavior = m.behavior || 'replay';
if (system.includes('reviewer who looks back over the judgment record')) {
  text = JSON.stringify(spec.proposal || { notes: [], drop: [], summary: 'Nothing to change.' });
  note({ kind: 'review', model: bare(m.resolvedModel), effort: effortArg });
} else if (behavior === 'garbage') {
  text = 'I am not sure. Could you explain a little more?';
  note({ kind: 'call', model: bare(m.resolvedModel), effort: effortArg, result: 'garbage' });
} else {
  const asked = stdin.slice(stdin.lastIndexOf(']\n') + 2).trim();
  const items = JSON.parse(readFileSync(join(HERE, '..', 'golden.json'), 'utf8')).items;
  const replay = JSON.parse(readFileSync(join(HERE, 'replay.json'), 'utf8'));
  const item = items.find((it) => it.text.trim().slice(0, 4000) === asked);
  let v;
  if (behavior === 'top') {
    v = { ...seats[seats.length - 1], size: 'large' };
  } else if (item) {
    // cycle through the five answers the real judge gave (this also mimics answers varying a little between runs on the same question).
    // replay.json is keyed by question id, so the answers recorded with the earlier Korean-language questions still line up with the English ones.
    const f = join(stateDir, `n-${bare(m.resolvedModel)}-${item.id}`);
    const n = existsSync(f) ? readFileSync(f, 'utf8').length : 0;
    appendFileSync(f, '.');
    const runs = replay[item.id];
    v = { ...runs[n % runs.length] };
    // an answer naming a family or effort not in the lineup is moved to the nearest seat (so old answers can be reused on a new lineup)
    if (!seats.some((s) => s.model === v.model && s.effort === v.effort)) {
      const fam = fams.find((x) => x.name === v.model) || fams[fams.length - 1];
      v = { ...v, model: fam.name, effort: fam.efforts.includes(v.effort) ? v.effort : fam.efforts[Math.min(fam.efforts.length - 1, 2)] };
    }
  } else {
    const a = (m.answers || spec.answers || []).find((x) => asked.includes(x.match));
    v = a ? { ...a.verdict } : { model: fams[0]?.name || 'sonnet', effort: fams[0]?.efforts[1] || 'medium', size: 'small', prev: 'na' };
  }
  const k = behavior.startsWith('shift:') ? Number(behavior.slice(6)) : 0;
  const extra = (m.noteEffects || spec.noteEffects || []).filter((e) => system.includes(e.match) && (!e.only || asked.includes(e.only))).reduce((n, e) => n + e.shift, 0);
  v = shiftBy(v, k + extra);
  text = JSON.stringify({ model: v.model, effort: v.effort, size: v.size || 'small', prev: v.prev || 'na', why: v.why || 'fake verdict' });
  note({ kind: 'call', model: bare(m.resolvedModel), effort: effortArg, item: item?.id || null, answer: `${v.model}·${v.effort}`, safe: args.includes('--safe-mode'), ...seen });
}

const answered = behavior.startsWith('swap:') ? behavior.slice(5) : bare(m.resolvedModel);
const cost = m.cost ?? 0.03;
out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: cost, usage, modelUsage: { [answered]: { inputTokens: 1500, outputTokens: 60, costUSD: cost } } });
