// Checks whether an already open session is connected to model-compass: the check the /model-advice command runs
//
// -- Why it exists --------------------------------------------------------------
// Use it when you wonder whether sessions opened before installing also get recommendations.
// The one-line recommendation comes from the plugin hook, so an already open session gets it from its next substantive instruction.
// This check shows (1) whether the plugin is enabled (or a hook points at this folder's advise.mjs), and (2) whether this session has actually been judged.
//
//   node session-check.mjs [--session <session id>] [--cwd <folder>]
// Read-only. It changes no files.

import { readFileSync, existsSync, statSync, readdirSync, openSync, readSync, closeSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { bump, cap } from './lib/core.mjs';
import { STATE } from './lib/state.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const LABEL = { sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' };

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const cwd = resolve(opt('--cwd') || process.cwd());
let session = opt('--session');
if (!session || session.includes('$') || session.includes('{')) session = null; // the variable was not substituted

// times are written in this computer's time zone
const fmt = (d) => d ? new Date(d).toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '?';

// 1. account-wide connection: enabled as a plugin (enabledPlugins), or a hook in the settings file points at this folder
let linked = false;
try {
  const s = JSON.parse(readFileSync(join(HOME, '.claude', 'settings.json'), 'utf8'));
  linked = Object.entries(s.enabledPlugins || {}).some(([k, v]) => k.startsWith('model-compass@') && v)
    || (s.hooks?.UserPromptSubmit || []).some((g) => (g.hooks || []).some((h) => String(h.command || '').includes(join(HERE, 'advise.mjs'))));
} catch {}

// find the session record: the file for the id if given, otherwise the most recent record for this folder
const projDir = join(HOME, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
let transcript = null;
if (session) {
  try {
    for (const d of readdirSync(join(HOME, '.claude', 'projects'))) {
      const f = join(HOME, '.claude', 'projects', d, `${session}.jsonl`);
      if (existsSync(f)) { transcript = f; break; }
    }
  } catch {}
} else if (existsSync(projDir)) {
  const files = readdirSync(projDir).filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ f: join(projDir, f), m: statSync(join(projDir, f)).mtimeMs })).sort((a, b) => b.m - a.m);
  if (files[0]) { transcript = files[0].f; session = files[0].f.split(/[\\/]/).pop().replace('.jsonl', ''); }
}
let started = null;
if (transcript) {
  const fd = openSync(transcript, 'r');
  const buf = Buffer.alloc(64 * 1024);
  const n = readSync(fd, buf, 0, buf.length, 0);
  closeSync(fd);
  for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
    try { const t = JSON.parse(line).timestamp; if (t) { started = t; break; } } catch {}
  }
}

// 2. this session's judgments
const mine = [];
try {
  for (const l of readFileSync(join(STATE, 'log.jsonl'), 'utf8').split('\n')) {
    if (!l.trim()) continue;
    // count only rows that hold a verdict (the log also has outcome and switch rows under the same session id)
    try { const e = JSON.parse(l); if (session && e.session === session && e.verdict) mine.push(e); } catch {}
  }
} catch {}
const lastOk = [...mine].reverse().find((e) => e.verdict);

// output
const out = [];
out.push(`model-compass: ${linked ? 'connected account-wide. This session is also judged from its next substantive instruction. The 🧭 recommendation line appears for main work, and is hidden for minor work when the policy (show_on) says so (shown only on your screen)' : 'not connected'}`);
out.push(`Session: ${session || 'not found'} · started ${fmt(started)}`);
if (mine.length) {
  const v = lastOk?.verdict;
  const rec = v ? ` · last recommendation ${LABEL[v.model] || cap(v.model)}·${bump(v.effort) || v.effort} (${fmt(lastOk.ts)})` : '';
  out.push(`Judgments in this session: ${mine.length}${rec}`);
} else out.push('Judgments in this session: 0 so far (short replies, approvals and slash commands are not judged)');
console.log(out.join('\n'));
