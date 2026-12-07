// This is the only place that calls the Claude Code executable: judgment calls (ask), reading the lineup (initialize), the option list (helpFlags).
// For tests, a fake claude (test/fake-claude.mjs) is plugged in through CLAUDE_CODE_EXECPATH. This file has no branch for the fake.

import { readdirSync, statSync, mkdirSync } from 'fs';
import { spawnSync, spawn } from 'child_process';
import { join, delimiter } from 'path';
import { homedir } from 'os';
import { sp } from './state.mjs';
import { versionOf, cmpRank } from './core.mjs';

/**
 * The claude executable used for judging. A path handed over by the app (CLAUDE_CODE_EXECPATH) comes first.
 * The desktop app does not pass that path to hooks (measured on both Mac and Windows), so it looks for the highest version among the ones the app installed.
 * The terminal's claude may be stale, so it comes last (measured: terminal 2.1.314 had an old model list).
 */
export function claudeBin() {
  if (process.env.CLAUDE_CODE_EXECPATH) return process.env.CLAUDE_CODE_EXECPATH;
  const base = process.platform === 'win32'
    ? (process.env.APPDATA ? join(process.env.APPDATA, 'Claude') : null)
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'Claude') : null;
  if (!base) return 'claude';
  const exeIn = (dir) => (process.platform === 'win32' ? join(dir, 'claude.exe') : join(dir, 'claude.app', 'Contents', 'MacOS', 'claude'));
  // Pick the most recently created executable (on a tie, the higher version). The app puts each version in its own folder, and also in a fixed place (claude-code-fixed).
  let best = null;
  const consider = (f, ver) => {
    let m;
    try { m = statSync(f).mtimeMs; } catch { return; }
    if (!best || m > best.m || (m === best.m && cmpRank(ver, best.ver) > 0)) best = { f, ver, m };
  };
  for (const root of ['claude-code', 'claude-code-fixed']) {
    let vs = [];
    try { vs = readdirSync(join(base, root)); } catch { continue; }
    for (const v of vs) {
      const ver = /^\d+(\.\d+)+$/.test(v) ? versionOf(v) : [0];
      consider(exeIn(join(base, root, v)), ver);
      let hs = [];
      try { hs = readdirSync(join(base, root, v)); } catch { continue; }
      for (const h of hs) consider(exeIn(join(base, root, v, h)), ver);
    }
  }
  return best ? best.f : 'claude';
}

// An environment that keeps the judgment call free of the main session's settings, memory and hooks. Only what login needs is kept.
const KEEP = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_OAUTH_TOKEN'];
function childEnv(kind) {
  const e = { ...process.env };
  if (kind === 'clean') {
    for (const k of Object.keys(e)) if (k.startsWith('CLAUDE') && !KEEP.includes(k)) delete e[k];
    e.DISABLE_PROMPT_CACHING = '1'; // a one-off call, so writing to the cache costs more than it saves (measured)
  } else {
    delete e.CLAUDECODE;
  }
  e.MODEL_ADVISOR_CHILD = '1'; // keeps this hook from running again inside the judgment call
  e.PATH = [e.PATH || '', '/opt/homebrew/bin', '/usr/local/bin'].join(delimiter);
  return e;
}

/**
 * Shapes for calling the judge. The first is cleaner and cheaper. If it fails because an option disappeared, it moves to the next shape.
 *  clean : --safe-mode turns off user settings, memory, hooks and plugins. Measured 2026-12-05 at about half the time and cost of the old shape.
 *  legacy: the shape used since 2026-12-02. Works on versions without --safe-mode.
 */
export const SHAPES = {
  clean: { env: 'clean', args: ['--tools', '', '--strict-mcp-config', '--safe-mode', '--setting-sources', '', '--no-session-persistence'] },
  legacy: { env: 'legacy', args: ['--tools', '', '--strict-mcp-config', '--setting-sources', 'project', '--no-session-persistence'] },
};
export const SHAPE_ORDER = ['clean', 'legacy'];

const stripId = (id) => String(id || '').replace(/\[.*?\]/g, '');
const runDir = () => { const d = sp('run'); mkdirSync(d, { recursive: true }); return d; };

/**
 * Asks the model once. Returns { ok, text, cost, usage, ids, ms, shape } or { ok:false, kind, error, ... }
 * kind: timeout | no-binary | spawn | flag (an option is gone) | auth | model (that model cannot be called) | effort (that effort cannot be used) | swap (a different model answered) | api | output
 * Always confirm that only the model that was asked answered. If another model silently answers instead, nobody can tell who the judge is.
 */
export function ask({ bin, model, effort, system, input, shape = 'clean', timeoutMs = 60000 }) {
  const s = SHAPES[shape] || SHAPES.clean;
  const t0 = Date.now();
  const r = spawnSync(bin, askArgs(model, effort, system, s), { cwd: runDir(), input, encoding: 'utf8', timeout: timeoutMs, env: childEnv(s.env), maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return readAnswer({ error: r.error, stdout: r.stdout, stderr: r.stderr }, { ms: Date.now() - t0, shape, model, effort });
}

/** Like ask, but does not block. The loop uses it to answer many reference questions at once (the hook does not use it). */
export function askAsync({ bin, model, effort, system, input, shape = 'clean', timeoutMs = 120000 }) {
  const s = SHAPES[shape] || SHAPES.clean;
  const t0 = Date.now();
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    const finish = (error) => { if (done) return; done = true; clearTimeout(timer); resolve(readAnswer({ error, stdout, stderr }, { ms: Date.now() - t0, shape, model, effort })); };
    const child = spawn(bin, askArgs(model, effort, system, s), { cwd: runDir(), env: childEnv(s.env), windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ code: 'ETIMEDOUT' }); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish(e));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const askArgs = (model, effort, system, s) => ['-p', '--model', model, '--effort', effort, '--system-prompt', system, ...s.args, '--output-format', 'json'];

function readAnswer(r, base) {
  const { model } = base;
  if (r.error) {
    const code = r.error.code;
    return { ...base, ok: false, kind: code === 'ETIMEDOUT' ? 'timeout' : code === 'ENOENT' ? 'no-binary' : 'spawn', error: String(code || r.error) };
  }
  const err = String(r.stderr || '');
  let out;
  try { out = JSON.parse(r.stdout); } catch {
    const text = (String(r.stdout || '') + ' ' + err).trim().slice(0, 200) || 'no-output';
    return { ...base, ok: false, kind: /unknown option|unknown argument/i.test(text) ? 'flag' : /log ?in|auth|OAuth/i.test(text) ? 'auth' : 'output', error: text };
  }
  const ids = Object.keys(out.modelUsage || {}).map(stripId);
  const res = { ...base, cost: out.total_cost_usd ?? null, usage: out.usage || null, ids };
  if (out.is_error) {
    const text = String(out.result || 'error').slice(0, 200);
    const kind = /unrecognized_model/.test(err) || out.api_error_status === 404 || /issue with the selected model/i.test(text) ? 'model'
      : /log ?in|auth|OAuth/i.test(text) ? 'auth' : 'api';
    return { ...res, ok: false, kind, error: text };
  }
  // For an unknown effort name, claude only warns and runs at the default effort (measured). That is a silent downgrade, so it counts as a failure.
  if (/Unknown --effort value/i.test(err)) return { ...res, ok: false, kind: 'effort', error: err.trim().slice(0, 200) };
  if (ids.length !== 1 || ids[0] !== stripId(model)) return { ...res, ok: false, kind: 'swap', error: `asked ${model}, answered ${ids.join(',') || 'nobody'}` };
  return { ...res, ok: true, text: String(out.result ?? '') };
}

/**
 * Reads the current lineup: the model list and effort levels Claude Code itself knows. No model is called, so it costs nothing (measured 0.5 s).
 * It is the control request (initialize) the Agent SDK uses. With no answer it returns null (the caller falls back to the previous lineup or the seed lineup).
 */
export function initialize(bin, timeoutMs = 25000) {
  const req = JSON.stringify({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } }) + '\n';
  for (const name of SHAPE_ORDER) {
    const s = SHAPES[name];
    const r = spawnSync(bin, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...s.args],
      { cwd: runDir(), input: req, encoding: 'utf8', timeout: timeoutMs, env: childEnv(s.env), maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (r.error) continue;
    for (const line of String(r.stdout || '').split('\n')) {
      if (!line.includes('control_response')) continue;
      try {
        const d = JSON.parse(line);
        const resp = d?.response?.response || d?.response;
        if (d.type === 'control_response' && Array.isArray(resp?.models)) return resp;
      } catch {}
    }
  }
  return null;
}

/** Option names shown in claude --help. Used to notice new and removed features. */
export function helpFlags(bin) {
  const r = spawnSync(bin, ['--help'], { encoding: 'utf8', timeout: 15000, env: childEnv('clean'), windowsHide: true });
  if (r.error || !r.stdout) return null;
  return [...new Set(r.stdout.match(/--[a-z][a-z0-9-]+/g) || [])].sort();
}

/** "2.1.335 (Claude Code)" → "2.1.335" */
export function cliVersion(bin) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000, env: childEnv('clean'), windowsHide: true });
  const m = String(r.stdout || '').match(/\d+(\.\d+)+/);
  return m ? m[0] : null;
}
