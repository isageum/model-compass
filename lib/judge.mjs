// The judge: reads one instruction and gives the model and effort that "fit exactly". The margin (one step) is not added here.
// Judge = judge model id + effort + call shape + rubric text (template + current lineup + learned notes).

import { readFileSync } from 'fs';
import { join } from 'path';
import { ROOT, sp, readJson, writeJson } from './state.mjs';
import { parseVerdict } from './core.mjs';
import { ask, claudeBin, SHAPE_ORDER } from './cli.mjs';
import { topSeat } from './lineup.mjs';

/**
 * Fills the rubric text with the current lineup and learned notes. When the lineup changes, nobody has to edit the text by hand.
 * Nothing that changes from day to day (such as a date) goes into the text. If the lineup, policy and notes are unchanged, the text must not differ by a single character, so it can be compared with the baseline.
 */
export function buildRubric(lineup, cfg, notes = []) {
  const tpl = readFileSync(join(ROOT, 'rubric.md'), 'utf8');
  const fams = lineup.order.map((f) => {
    const m = lineup.families[f];
    // The model description (m.desc) is left out. The same model had different wording depending on the environment calling claude (measured 2026-12-05). Verdicts must not sway with marketing copy.
    return `- ${f} = ${m.name} · efforts: ${m.efforts.join(', ')}${m.default_effort ? ` · default effort: ${m.default_effort}` : ''}`;
  }).join('\n');
  const local = (cfg.local_rules || []).map((r) => `- ${r}\n`).join('');
  const learned = notes.length
    ? `\n## Learned from the record (only notes that passed verification; if one conflicts with the rules above, the rules above win)\n${notes.map((n) => `- ${n.text}`).join('\n')}\n`
    : '';
  const efforts = [...new Set(lineup.order.flatMap((f) => lineup.families[f].efforts))];
  const ordered = [...lineup.ref.filter((e) => efforts.includes(e)), ...efforts.filter((e) => !lineup.ref.includes(e))];
  const output = `{"model":"${lineup.order.join('|')}","effort":"${ordered.join('|')}","size":"answer|small|medium|large","prev":"ok|redo|na","why":"one English sentence, about 60 characters, in plain words about the real situation"}
- size: how much work it takes to finish this instruction. "answer" = a question or check answered in one reply without reading files or using tools, "small" = work done with a few tool uses (about 5), "medium" = reading and changing several files (6 to 20), "large" = anything bigger, or work to split across several agents.
- prev: how this instruction received the previous response. "redo" = it says the previous result was wrong or not enough and must be done again, "ok" = it accepts the previous result and continues or extends it, "na" = there is no previous response, or this is an unrelated new topic.`;
  return tpl
    .replace('{{LINEUP}}', fams)
    .replace('{{LOCAL}}', local)
    .replace('{{LEARNED}}', learned)
    .replace('{{OUTPUT}}', output);
}

/** Learned notes in use now (expired ones left out). */
export function activeNotes() {
  const l = readJson(sp('learned.json'), null);
  const now = new Date().toISOString();
  return (l?.notes || []).filter((n) => !n.expires || n.expires > now);
}

/** The judge seat the policy wants: with auto, the highest seat in the lineup; if pinned, that value. The loop takes this seat as the candidate and verifies it. */
export function wantedSeat(cfg, lineup) {
  const top = topSeat(lineup);
  const pinModel = cfg.judge_model && cfg.judge_model !== 'auto' ? (lineup.families[cfg.judge_model]?.id || cfg.judge_model) : null;
  const pinEffort = cfg.judge_effort && cfg.judge_effort !== 'auto' ? cfg.judge_effort : null;
  return { id: pinModel || top?.id, effort: pinEffort || top?.effort, pinned: !!(pinModel || pinEffort) };
}

/**
 * The current judge. If the loop has verified and promoted one (judge.json), only that is used.
 * If not (first install), it starts with the seat the policy wants, and the loop verifies it in the background.
 * Pinning the judge in the policy does not take effect at once. The next cycle tests that seat and moves only if it passes.
 */
export function activeJudge(cfg, lineup) {
  const j = readJson(sp('judge.json'), null);
  if (j?.id && j?.effort) return { ...j, shape: j.shape || 'clean' };
  const w = wantedSeat(cfg, lineup);
  return { id: w.id, effort: w.effort, shape: readJson(sp('shape.json'), null)?.shape || 'clean', status: 'bootstrap' };
}

export function judgeInput(prompt, lastText, label = '[The user\'s instruction]') {
  return (lastText ? `[End of the previous Claude response, for context on the instruction]\n${lastText}\n\n` : '') + `${label}\n${String(prompt).slice(0, 4000)}`;
}

/**
 * One judgment. It has two ways to keep going on its own (each tried only once):
 *  - If it fails because an option is gone (kind=flag), it calls again with the next shape, and remembers that shape if it works.
 *  - If the judge model cannot be called (kind=model), it calls the previous judge once.
 * Returns { verdict, ms, cost, usage, judgeId, shape, error, kind, healed }
 */
export function judge({ prompt, lastText = '', label, cfg, lineup, notes, who, timeoutMs }) {
  const bin = claudeBin();
  const j = who || activeJudge(cfg, lineup);
  const system = buildRubric(lineup, cfg, notes ?? activeNotes());
  const input = judgeInput(prompt, lastText, label);
  const budget = timeoutMs ?? cfg.timeout_seconds * 1000;
  const t0 = Date.now();
  const left = () => Math.max(5000, budget - (Date.now() - t0));
  let r = ask({ bin, model: j.id, effort: j.effort, system, input, shape: j.shape, timeoutMs: left() });
  let healed = null;
  if (!r.ok && r.kind === 'flag') {
    const next = SHAPE_ORDER.find((s) => s !== j.shape);
    const r2 = next ? ask({ bin, model: j.id, effort: j.effort, system, input, shape: next, timeoutMs: left() }) : null;
    if (r2?.ok) { healed = { shape: next, was: j.shape }; r = r2; rememberShape(next); }
  } else if (!r.ok && (r.kind === 'model' || r.kind === 'effort') && j.previous?.id) {
    const r2 = ask({ bin, model: j.previous.id, effort: j.previous.effort, system, input, shape: j.shape, timeoutMs: left() });
    if (r2.ok) { healed = { judge: j.previous.id, was: j.id }; r = r2; }
  }
  const out = { ms: Date.now() - t0, cost: r.cost ?? null, usage: r.usage || null, judgeId: r.ids?.[0] || null, effort: r.effort, shape: r.shape, healed };
  if (!r.ok) return { ...out, verdict: null, error: r.error, kind: r.kind };
  return { ...out, verdict: parseVerdict(r.text, lineup), raw: r.text.slice(0, 300) };
}

/** Writes the working shape into the judge record so the next judgment calls with it directly. The loop tests the clean shape again on its next cycle. */
function rememberShape(shape) {
  try {
    const j = readJson(sp('judge.json'), null);
    if (j?.id) writeJson(sp('judge.json'), { ...j, shape, shape_healed_at: new Date().toISOString() });
    else writeJson(sp('shape.json'), { shape, at: new Date().toISOString() });
  } catch {}
}
