// Pure calculation. It touches no files and no processes, so it can be checked directly against problems whose answers are known.
//
// Here "policy" is what config.json decides (family order, margin steps),
// and the "lineup" is the fact the machine reads from Claude Code (the models and effort levels you can pick right now).
// People set the policy; the machine reads the lineup. The loops cannot change the policy.

export const DEFAULT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];
export const SIZES = ['answer', 'small', 'medium', 'large'];
export const PREVS = ['ok', 'redo', 'na'];

const bare = (id) => String(id || '').toLowerCase().replace(/\[.*?\]/g, '').trim();
export const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');

/** claude-opus-5-5 → opus. Answers only within the families the policy knows (recommended + excluded). Unknown gives null. */
export function familyOf(id, policy) {
  const s = bare(id);
  if (!s) return null;
  for (const f of [...policy.families, ...(policy.exclude || [])]) if (s.includes(f)) return f;
  return null;
}

/** Only guesses the name of an unknown family (used in notices; it is never ranked). claude-zephyr-6 → zephyr */
export function guessFamily(id) {
  const m = bare(id).match(/^claude-([a-z]+)/);
  return m ? m[1] : bare(id).slice(0, 24);
}

/** Version numbers. claude-fable-5-2 → [5,2], claude-opus-4-5-20251101 → [4,5] (an eight-digit date is dropped). */
export function versionOf(id) {
  return (bare(id).replace(/\b\d{8}\b/g, '').match(/\d+/g) || []).map(Number);
}

/** Height of a model id: [family rank, version numbers]. null for a family that is not recommended. */
export function rankOf(id, policy) {
  const i = policy.families.indexOf(familyOf(id, policy));
  return i < 0 ? null : [i + 1, ...versionOf(id)];
}

/** Positive if a is higher than b. */
export function cmpRank(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Raises the effort by `steps`. At the top of the ladder it stays at the top. A value not on the ladder gives null. */
export function bump(effort, ladder = DEFAULT_LADDER, steps = 1) {
  const i = ladder.indexOf(effort);
  if (i < 0) return null;
  return ladder[Math.min(i + steps, ladder.length - 1)];
}

/**
 * When the effort the judge gave is not on that model's ladder (for example a model without xhigh), snap it to the nearest step "above".
 * ref is a reference ladder that knows the step order. A name whose order is unknown gives null.
 */
export function fitToLadder(effort, ladder, ref = DEFAULT_LADDER) {
  if (ladder.includes(effort)) return effort;
  const order = [...new Set([...ref, ...DEFAULT_LADDER])];
  const at = order.indexOf(effort);
  if (at < 0) return null;
  for (const e of ladder) if (order.indexOf(e) > at) return e;
  return ladder.length ? ladder[ladder.length - 1] : null;
}

// Short replies that only continue the conversation. A reply may chain several of these words with spaces or
// punctuation ("ok, go ahead please"), because English confirmations often run past the minimum length on their own.
const CONFIRM_WORD = "(?:ok|okay|k|yes|yep|yeah|yup|y|sure|go|go ahead|proceed|continue|carry on|keep going|do it|please|just|anyway|thanks|thank you|thx|ty|sounds good|looks good|lgtm|good|great|fine|cool|nice|perfect|alright|all right|got it|right|as is|then|now)";
const CONFIRM = new RegExp(`^${CONFIRM_WORD}(?:[\\s,.!?~]+${CONFIRM_WORD})*[\\s,.!?~]*$`, 'i');
const NEXT_ASK = /\bnext\b.{0,20}\b(?:task|step|job|stage|item)s?\b.{0,30}\b(?:model|effort)\b|\b(?:which|what|recommend|suggest)\b.{0,30}\b(?:model|effort)\b.{0,40}\bnext\b.{0,20}\b(?:task|step|job|stage|item)s?\b/i;

/**
 * Is this an instruction to judge? Short continuations, slash commands, and input that starts with a system tag are skipped.
 * A note the app put in front of the text is stripped by the caller first, with typedPart (otherwise the input starts with '<' and is skipped whole).
 */
export function shouldJudge(prompt, minChars = 12) {
  const p = String(prompt || '').trim();
  if (!p) return false;
  if (p.startsWith('/') || p.startsWith('<')) return false;
  if (CONFIRM.test(p)) return false;
  if (NEXT_ASK.test(p)) return false; // for "recommend a model for the next task", /next-model judges the next task itself
  if ([...p].length < minChars) return false;
  return true;
}

const NOTE = /^<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>\s*/;

/**
 * Strips the notes the app puts in front of the user's text (<system-reminder>…</system-reminder>, possibly several).
 * The desktop app adds one to most messages in a session that has linked sessions.
 * Returns { text: the part the person typed, noted: whether a note was attached }.
 * Only these notes are stripped. If another tag follows (news from another session, a task notice), it stays, so the input still counts as not typed by a person.
 */
export function typedPart(prompt) {
  let text = String(prompt || '').trim();
  let noted = false;
  for (;;) {
    const m = text.match(NOTE);
    if (!m) break;
    noted = true;
    text = text.slice(m[0].length).trim();
  }
  return { text, noted };
}

/**
 * Is this the first message another session sent when it started this session (its brief)? A person did not type it, so it is not judged
 * (if it were judged and the model differed, a session nobody is watching would stand waiting for a model switch).
 * All three must hold: a note is attached, it is the first message of this session, and the app record says a tool set the session title.
 * If any one is missing, the message counts as typed by a person and is judged.
 */
export const isBrief = (noted, fresh, titleSource) => !!noted && !!fresh && titleSource === 'tool';

const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * Takes one JSON block out of the judge's answer and checks it. A model or effort not in the lineup is refused.
 * Returns { model, effort, why, size?, prev? } or null.
 */
export function parseVerdict(text, lineup) {
  const m = String(text || '').match(/\{[^{}]*\}/);
  if (!m) return null;
  let v;
  try { v = JSON.parse(m[0]); } catch { return null; }
  const fam = lineup.order.includes(v.model) ? v.model : null;
  if (!fam) return null;
  const effort = fitToLadder(v.effort, lineup.families[fam].efforts, lineup.ref);
  if (!effort) return null;
  const out = { model: fam, effort, why: oneLine(v.why, 120) };
  if (SIZES.includes(v.size)) out.size = v.size;
  if (PREVS.includes(v.prev)) out.prev = v.prev;
  return out;
}

/** Recommendation = verdict (the exact fit) + margin. The margin is added only in effort steps (policy margin_steps, default 1). */
export function recommend(verdict, lineup, policy) {
  const ladder = lineup.families[verdict.model]?.efforts || DEFAULT_LADDER;
  return { model: verdict.model, effort: bump(verdict.effort, ladder, policy.margin_steps ?? 1), top: ladder[ladder.length - 1] };
}

/** The one line shown on screen. current is {model, effort} or null. */
export function message(verdict, current, lineup, policy) {
  const rec = recommend(verdict, lineup, policy);
  const recTxt = `${cap(rec.model)}·${rec.effort}`;
  const fitTxt = `${cap(verdict.model)}·${verdict.effort}`;
  const why = verdict.why ? ` Why: ${verdict.why}` : '';
  const head = verdict.effort === rec.top ? `fit: ${fitTxt}, no deeper effort step` : `fit: ${fitTxt}, plus one effort step`;
  if (!current?.model) return `🧭 Recommended ${recTxt} (${head}). Current setting not read yet.${why}`;
  const curFam = familyOf(current.model, policy);
  const curTxt = `${curFam ? cap(curFam) : bare(current.model)}·${current.effort || '?'}`;
  if (curFam === rec.model && current.effort === rec.effort) return `🧭 Recommended ${recTxt} = your current setting (${head}).${why}`;
  const how = curFam === rec.model ? 'Only the effort level differs' : 'Switching models makes the new model re-read the conversation once';
  return `🧭 Recommended ${recTxt} (${head}) · now ${curTxt}. ${how}.${why}`;
}

/** Does the recommendation match the current setting? false if the current setting is unknown. */
export function matches(verdict, current, lineup, policy) {
  if (!current?.model) return false;
  const rec = recommend(verdict, lineup, policy);
  return familyOf(current.model, policy) === rec.model && current.effort === rec.effort;
}

/**
 * Should the session wait (give the user a moment to switch models)?
 *  model (default): only when the model family differs. If only the effort differs, or the current setting is unknown, it does not wait and just shows the recommendation on the first line of the answer.
 *  worth: only when the family differs and switching (the new model re-reads the conversation once) is worth its cost.
 *         A recommendation to go up always waits (a quality problem). A recommendation to go down waits only for large work, or medium work while the conversation is still short.
 *  any: whenever anything differs.  never: never waits.
 * ctx: { lineup, policy, mode, midTurn, contextTokens, smallContext }
 */
export function shouldStop(verdict, current, ctx) {
  const { lineup, policy, mode = 'model' } = ctx;
  if (!verdict || mode === 'never' || ctx.midTurn) return false; // a message sent mid-turn does not stop the work in progress
  if (mode === 'any') return !matches(verdict, current, lineup, policy);
  const curFam = current?.model ? familyOf(current.model, policy) : null;
  const at = policy.families.indexOf(curFam);
  if (at < 0 || curFam === verdict.model) return false;
  if (mode !== 'worth') return true;
  if (policy.families.indexOf(verdict.model) > at) return true; // recommendation to go up
  if (verdict.size === 'large') return true;
  if (verdict.size === 'medium') return ctx.contextTokens != null && ctx.contextTokens <= (ctx.smallContext ?? 60000);
  return false; // answer, small, or size unknown
}

/**
 * Should the recommendation line be shown?
 *  always (default when the policy is missing): a verdict always shows a line.
 *  main: no line for minor work ("answer" = one reply and done, "small" = a few tool calls).
 *        The tool is there to fit the model to the main work, the part that spends the tokens. One piece of work runs on as
 *        "instruction → work → small questions → done → commit → push", and asking again at each of those steps only tires the user.
 *        Shown even for minor work: when the session waits (stop), and when a higher model than the current one fits (a quality problem).
 *        Shown when the size is unknown.
 * ctx: { policy, show }
 */
export function shouldShow(verdict, current, stop, ctx) {
  if (!verdict) return false;
  if (stop || (ctx.show ?? 'always') !== 'main') return true;
  if (verdict.size !== 'answer' && verdict.size !== 'small') return true; // medium or larger, or size unknown
  const at = current?.model ? ctx.policy.families.indexOf(familyOf(current.model, ctx.policy)) : -1;
  return at >= 0 && ctx.policy.families.indexOf(verdict.model) > at; // minor, but too much for the current model: say so
}

/** Context given to the session's Claude when the model differs: recommendation → do not start the work → start the watcher → on waking, the original instruction. */
export function waitContext(line, sid, advisePath) {
  const cmd = `node "${advisePath}" --wait-switch --session ${sid}`;
  return `[model-compass] The recommended model differs from the current one. Give the user a moment to switch it in the menu. Do exactly this:
1. On the first line of your answer, copy the 🧭 line below exactly as written. On the second line, write: ⏸ Switch in the model menu and I will continue automatically. To go ahead as is, say "proceed".
2. Do not start the user's instruction yet (do not read files or use tools for it).
3. With the Bash tool, start the command below once, with run_in_background: true:
   ${cmd}
   After starting it, write one short line such as "Waiting." and end the turn (if you end it with no visible text, the app inserts a message of its own).
4. When that command finishes and you wake up, act on the first word of its output. "switched:" or "timeout:": carry out the user's instruction from the start, as given (do not ask the same thing again). "direct:": the user has sent a message in the meantime, so do nothing.
If the user says "proceed" or something like it before then, do not wait for the watcher; carry out the instruction right away.
${line}`;
}

/** Context given to the session's Claude when it does not wait. */
export function plainContext(line) {
  return `[model-compass] On the very first line of your answer, copy the line below exactly as written, leave one blank line, then carry out the user's instruction as usual. Do not explain this line.\n${line}`;
}

/** One verdict's height as a single number: (family rank - 1) × reference ladder length + effort position. Used for comparisons and averages. */
export function levelOf(verdict, lineup, policy) {
  const f = policy.families.indexOf(verdict.model);
  const ref = lineup.ref?.length ? lineup.ref : DEFAULT_LADDER;
  const e = ref.indexOf(verdict.effort);
  if (f < 0 || e < 0) return null;
  return f * ref.length + e;
}
