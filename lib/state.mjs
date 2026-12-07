// State the machine writes. All of it lives in ~/.claude/model-compass/ (it never goes into the repository).
// The plugin install folder changes with every version, so state and the user's policy file live in a fixed place outside it.
// The repository holds only what people decide: the policy (config.json), the rubric text (rubric.md) and the reference questions (golden.json).
//
//   log.jsonl      the judgment log. One line per judgment (reason and outcome). The instruction text is not written.
//   lineup.json    the current lineup read from Claude Code (models, effort ladders, version, option list)
//   judge.json     the current judge (model id, effort, call shape) and its promotion history
//   baseline.json  the spread of the current judge's answers to the reference questions (the measured noise band)
//   learned.json   notes learned from the log and appended to the rubric (version, evidence, expiry) and earlier versions
//   cases.json     cases actually seen (ran lower than recommended and it worked / did not). Reused when verifying a new judge.
//   cycles.jsonl   one line per loop cycle (what it saw and what it decided)
//   notices.json   things to tell the user (they clear themselves once the condition is resolved)
//   sessions/      a small note per session (when notices were shown)
//   locks/         locks that keep two cycles from overlapping

import { readFileSync, writeFileSync, mkdirSync, appendFileSync, renameSync, openSync, writeSync, closeSync, unlinkSync, statSync, readdirSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const STATE = process.env.MODEL_ADVISOR_STATE || join(homedir(), '.claude', 'model-compass');
export const sp = (...a) => join(STATE, ...a);

export function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** Writes next to the file and renames it, so a crash mid-write never leaves half a file. */
export function writeJson(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 1));
  renameSync(tmp, file);
}

export function append(file, obj) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(obj) + '\n');
  } catch {}
}

export function readLines(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

/** One line in the log. */
export function log(entry) {
  append(sp('log.jsonl'), { ts: new Date().toISOString(), ...entry });
}

/** One line in the loop record. */
export function cycleLog(entry) {
  append(sp('cycles.jsonl'), { ts: new Date().toISOString(), ...entry });
}

const DEFAULTS = {
  families: ['sonnet', 'opus', 'fable'], // lowest first. People set the ranking. The machine never ranks a new family.
  exclude: ['haiku'],
  judge_model: 'auto', // auto = the current model of the highest family in the lineup
  judge_effort: 'auto', // auto = that model's deepest effort
  margin_steps: 1,
  timeout_seconds: 60,
  min_prompt_chars: 12,
  block_on: 'model',
  worth: { small_context_tokens: 60000 },
  local_rules: [],
  loops: {
    enabled: true,
    check_hours: 6, // after this long, the hook runs a cycle in the background
    recheck_days: 30, // even if the lineup is unchanged, the reference questions are answered again this often
    learn_every_days: 7,
    learn_min_cases: 8, // learning needs at least this many new useful cases
    review_effort: 'auto', // effort of the review call. auto = same effort as the judge
    review_timeout_seconds: 900,
    note_min_cases: 3, // number of cases each note must cite
    note_ttl_days: 45,
    max_notes: 6,
    cycle_budget_usd: 8, // spending limit for model calls in one cycle (counted by adding up the cost claude reports)
    baseline_runs: 5,
  },
  gate: {
    max_parse_fail: 0.05, // share of questions whose answer could not be read
    max_order_violations: 0, // pairs where a question two or more tiers easier was judged two or more effort steps higher
    max_family_flips: 1, // questions that always got the same family in the baseline but changed family
    max_mean_shift: 0.5, // how far the mean height strays from the baseline (the larger of 3x the noise band and this value). 0.5 = about half the questions moving one effort step
    min_distinct_levels: 3, // the answers have not collapsed into one value
    max_median_ms: 30000,
  },
};

const merge = (a, b) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof a[k] === 'object' && !Array.isArray(a[k]) ? merge(a[k], v) : v;
  return out;
};

/** The policy. config.json in the state folder if it exists (it survives plugin upgrades), otherwise the repository's config.json. Missing keys are filled with defaults. */
export function config() {
  const own = join(STATE, 'config.json');
  const file = process.env.MODEL_ADVISOR_CONFIG || (existsSync(own) ? own : join(ROOT, 'config.json'));
  return merge(DEFAULTS, readJson(file, {}));
}

/** Fingerprint of everything people decide (policy, rubric text, reference questions). If it changes, the loop runs a cycle right away at the next instruction. */
export function policyHash(cfg) {
  const h = createHash('sha1').update(JSON.stringify(cfg));
  for (const f of ['rubric.md', 'golden.json']) { try { h.update(readFileSync(join(ROOT, f))); } catch {} }
  return h.digest('hex').slice(0, 12);
}

/** A lock. Returns a release function if acquired, or null if someone else holds it. A stale lock (from a dead cycle) is cleared. */
export function lock(name, staleMs = 45 * 60 * 1000) {
  const f = sp('locks', `${name}.lock`);
  mkdirSync(dirname(f), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(f, 'wx');
      writeSync(fd, `${process.pid} ${new Date().toISOString()}`);
      closeSync(fd);
      return () => { try { unlinkSync(f); } catch {} };
    } catch {
      try { if (Date.now() - statSync(f).mtimeMs > staleMs) unlinkSync(f); else return null; } catch { return null; }
    }
  }
  return null;
}

// -- Notices ----------------------------------------------------------------------
// Alerts shown once and then forgotten were missed in practice (2026-12-04: judging ran on an old model 70 times and nobody noticed).
// So conditions are rechecked every time, the machine fixes what it can, and only what a person must decide keeps being shown until the condition is resolved.
// The same notice is shown at most once a day per session.

/** level: 'hold' = clears only when a person decides, 'info' = for information only (disappears after ttlHours). */
export function setNotice(key, text, level = 'info', ttlHours = 48) {
  const all = readJson(sp('notices.json'), {});
  const prev = all[key];
  all[key] = { text, level, since: prev?.since || new Date().toISOString(), until: level === 'info' ? new Date(Date.now() + ttlHours * 3600e3).toISOString() : null };
  writeJson(sp('notices.json'), all);
}

export function clearNotice(prefix) {
  const all = readJson(sp('notices.json'), {});
  let changed = false;
  for (const k of Object.keys(all)) if (k === prefix || k.startsWith(prefix + ':')) { delete all[k]; changed = true; }
  if (changed) writeJson(sp('notices.json'), all);
}

export function activeNotices() {
  const all = readJson(sp('notices.json'), {});
  const now = new Date().toISOString();
  return Object.entries(all).filter(([, n]) => !n.until || n.until > now).map(([key, n]) => ({ key, ...n }));
}

/** The notice texts to show in this session now. Shown ones are written to the session note so they do not show again today. */
export function noticesFor(sid) {
  const list = activeNotices();
  if (!list.length) return [];
  const file = sp('sessions', `${String(sid).replace(/[^A-Za-z0-9_-]/g, '')}.json`);
  const st = readJson(file, {});
  const day = new Date().toISOString().slice(0, 10);
  st.noticed = st.noticed || {};
  const show = list.filter((n) => st.noticed[n.key] !== day);
  if (show.length) {
    for (const n of show) st.noticed[n.key] = day;
    try { writeJson(file, st); } catch {}
  }
  return show.map((n) => n.text);
}

/** Clears session notes unused for over a month. */
export function sweepSessions(days = 30) {
  const dir = sp('sessions');
  try {
    for (const f of readdirSync(dir)) {
      const file = join(dir, f);
      if (Date.now() - statSync(file).mtimeMs > days * 86400e3) unlinkSync(file);
    }
  } catch {}
}
