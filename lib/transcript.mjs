// Reads the session record (the transcript file) and the app's session record. Read-only.
//  - the current model and effort, the end of the previous response
//  - whether this instruction was sent mid-turn
//  - what actually happened after past judgments (request count, model and effort used, tokens)

import { readFileSync, readdirSync, existsSync, openSync, readSync, fstatSync, closeSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { typedPart } from './core.mjs';

/**
 * Reads the last maxBytes of a file and splits it into lines (the first line may be cut, so it is dropped).
 * whole = the file was read from its start (a file that does not exist yet counts as an empty one). If unreadable: no lines, not whole.
 */
function tail(file, maxBytes) {
  if (!file) return { lines: [], whole: false };
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (len < size) lines.shift();
    return { lines, whole: len === size };
  } catch (err) {
    return { lines: [], whole: err?.code === 'ENOENT' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The lines in the last maxBytes of a file. [] if unreadable. */
export const readTail = (file, maxBytes = 512 * 1024) => tail(file, maxBytes).lines;

/** Reads even large records (hundreds of MB) line by line. Reading them whole exceeds the string length limit (measured). */
export function* linesOf(file, chunk = 4 * 1024 * 1024) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return; }
  try {
    const buf = Buffer.alloc(chunk);
    let rest = null;
    for (;;) {
      const n = readSync(fd, buf, 0, chunk, null);
      if (!n) break;
      const data = rest ? Buffer.concat([rest, buf.subarray(0, n)]) : Buffer.from(buf.subarray(0, n));
      let start = 0, i;
      while ((i = data.indexOf(10, start)) !== -1) { yield data.toString('utf8', start, i); start = i + 1; }
      rest = start < data.length ? data.subarray(start) : null;
    }
    if (rest?.length) yield rest.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
export const isConv = (e) => e && (e.type === 'assistant' || e.type === 'user') && !e.isSidechain && e.message;
const blocks = (e) => (Array.isArray(e.message?.content) ? e.message.content : []);
const textOf = (e) => (typeof e.message?.content === 'string' ? e.message.content : blocks(e).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));

/** The part of a user line that the person typed (notes the app put in front are stripped). */
const typedOf = (e) => typedPart(textOf(e)).text;

/**
 * Was this sent by a person (not a tool result, a summary, or something the system inserted)?
 * A message with an app note in front is still a person's message. A note alone, or a note followed by another tag (news from another session, a task notice), is not.
 */
export function isHumanPrompt(e) {
  if (!e || e.type !== 'user' || e.isSidechain || e.isMeta || e.isCompactSummary || !e.message) return false;
  if (blocks(e).some((c) => c.type === 'tool_result')) return false;
  const t = typedOf(e);
  return !!t && !t.startsWith('<') && !t.startsWith('[Request interrupted');
}

/**
 * For the watcher: among the record lines, is there a message a person sent after t0 (milliseconds)?
 * Messages the app inserted (isMeta, e.g. "no visible output"), task completion notices, command records and tool results are not a person's words.
 * (The app record's latestUserFrameAt also changes on those and is written in bursts, so the watcher used to end without anyone speaking. Measured 2026-12-06: 6 times out of 8.)
 */
export function humanSince(lines, t0) {
  for (const l of lines) { const e = typeof l === 'string' ? parse(l) : l; if (e && isHumanPrompt(e) && Date.parse(e.timestamp) > t0) return true; }
  return false;
}

/** Is the turn still open after this conversation line: a response that called a tool, or a tool result (not one the user interrupted)? */
export function turnOpen(e) {
  if (e.type === 'assistant') return e.message.stop_reason === 'tool_use' || (!e.message.stop_reason && blocks(e).some((c) => c.type === 'tool_use'));
  return blocks(e).some((c) => c.type === 'tool_result') && !/\[Request interrupted/.test(JSON.stringify(e.message.content).slice(0, 4000));
}

/**
 * Is this instruction still in the queue? When the app receives an instruction it writes a queue record (enqueue) right away,
 * then dequeue when it takes it as a new turn, or remove when it slips it into the turn in progress (the hook runs before that remove).
 * Returns 'pending' = there is an enqueue with the same text and nothing took it afterwards (mid-turn), 'taken' = it was taken (a normal instruction), null = not found.
 */
function queueState(lines, prompt) {
  const want = String(prompt || '').trim();
  if (!want) return null;
  const ops = [];
  for (const line of lines) {
    if (!line.includes('queue-operation')) continue;
    const e = parse(line);
    if (e?.type !== 'queue-operation') continue;
    const c = e.content == null ? '' : typeof e.content === 'string' ? e.content : JSON.stringify(e.content);
    ops.push({ op: e.operation, c: c.trim() });
  }
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i].op !== 'enqueue' || ops[i].c !== want) continue;
    for (let j = i + 1; j < ops.length; j++) if (ops[j].op === 'dequeue' || (ops[j].op === 'remove' && ops[j].c === want)) return 'taken';
    return 'pending';
  }
  return null;
}

/**
 * Reads from the end of the record: the current model and effort, the previous response text, the conversation size (tokens), and "was this instruction sent mid-turn".
 * Mid-turn is decided from the queue records. If no queue record is found, it falls back to whether the last conversation line leaves a turn open.
 * Checked against real records on 2026-12-05: 5 false alarms out of 897 normal instructions (0.6%), 3 misses out of 158 mid-turn instructions (1.9%).
 * (An instruction with an app note in front has no text in its queue record, so it always takes the fallback.)
 * fresh = this session has not responded yet, so this instruction is the session's first message.
 *   That is when the record was read from its start and holds no response of this session. A session started from a copy of another
 *   session's conversation (a fork) has a long record, so only its end is read; the copied lines carry the original session's id and
 *   always come before this session's own lines, so if copied lines show in the end part and no response of this session follows them,
 *   it is the first message too.
 *   If no sessionId is given, or that id appears nowhere in the end part (the day the id the hook receives stops matching the id in the
 *   record), every line counts as this session's own. That way such a day does not turn into "always the first message", which would
 *   skip a person's messages from then on.
 */
export function readState(file, prompt = '', sessionId = null) {
  const { lines, whole } = tail(file, 512 * 1024);
  const mine = !!sessionId && lines.some((l) => l.includes(`"sessionId":"${sessionId}"`));
  let current = null, lastText = '', contextTokens = null, open = null, answered = false, copied = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || (!line.includes('"assistant"') && !line.includes('"user"'))) continue;
    const e = parse(line);
    if (!isConv(e)) continue;
    if (open === null) open = turnOpen(e);
    if (mine && e.sessionId && e.sessionId !== sessionId) copied = true;
    else if (e.type === 'assistant' && e.message.model && e.message.model !== '<synthetic>') answered = true;
    if (e.type !== 'assistant' || !e.message.model || e.message.model === '<synthetic>') continue;
    if (!current) {
      current = { model: e.message.model, effort: e.effort ?? null };
      const u = e.message.usage || {};
      contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) || null;
    }
    if (!lastText) {
      const t = textOf(e);
      if (t.trim()) lastText = t.slice(-600);
    }
    if (current && lastText) break;
  }
  const q = queueState(lines, prompt);
  return { current, lastText, contextTokens, midTurn: q === 'pending' || (q === null && !!open), queue: q, fresh: !answered && (whole || copied) };
}

const okId = (s) => !!s && !/[^A-Za-z0-9_-]/.test(s);

/** Finds a session's transcript file by session id. */
export function findTranscript(sessionId) {
  if (!okId(sessionId)) return null;
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  try {
    for (const d of readdirSync(root)) {
      const f = join(root, d, `${sessionId}.jsonl`);
      if (existsSync(f)) return f;
    }
  } catch {}
  return null;
}

const appSessionsRoot = () => process.env.MODEL_ADVISOR_APP_SESSIONS
  || (process.platform === 'win32'
    ? (process.env.APPDATA ? join(process.env.APPDATA, 'Claude', 'claude-code-sessions') : null)
    : join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions'));

/**
 * The record file the app keeps per session (its model and effort are the same values as the on-screen menu).
 * CLAUDE_CODE_HOST_SESSION_ID, which the app passes to hooks, is the file name, so that is tried first; otherwise it scans by session id.
 * This file is undocumented. If it is not found the result is null, and the transcript is used instead (no waiting then).
 */
export function findAppRecord(sessionId, hostId = process.env.CLAUDE_CODE_HOST_SESSION_ID) {
  const root = appSessionsRoot();
  if (!root) return null;
  const dirs = [];
  try {
    for (const a of readdirSync(root)) {
      let bs = [];
      try { bs = readdirSync(join(root, a)); } catch { continue; }
      for (const b of bs) dirs.push(join(root, a, b));
    }
  } catch { return null; }
  if (okId(hostId)) for (const d of dirs) { const f = join(d, `${hostId}.json`); if (existsSync(f)) return f; }
  if (!okId(sessionId)) return null;
  const want = new RegExp(`"cliSessionId"\\s*:\\s*"${sessionId}"`);
  const head = (f) => { let fd; try { fd = openSync(f, 'r'); const b = Buffer.alloc(4096); const n = readSync(fd, b, 0, 4096, 0); return b.toString('utf8', 0, n); } catch { return ''; } finally { if (fd !== undefined) closeSync(fd); } };
  for (const d of dirs) {
    let files = [];
    try { files = readdirSync(d).filter((f) => f.startsWith('local_') && f.endsWith('.json')); } catch { continue; }
    for (const f of files) if (want.test(head(join(d, f)))) return join(d, f);
  }
  return null;
}

/** From the app record: the current model and effort, the time of the user's last input, and who set the session title ('tool' = another session started this one with a tool). */
export function appCurrent(recordPath) {
  try {
    const d = JSON.parse(readFileSync(recordPath, 'utf8'));
    return d.model ? { model: d.model, effort: d.effort ?? null, userAt: d.latestUserFrameAt ?? null, titleSource: d.titleSource ?? null } : null;
  } catch { return null; }
}

/**
 * Scans the whole record once to build "turns". A turn = from one message a person sent until just before the next one.
 * A message slipped in mid-turn (queued_command) is not a boundary. The same response is written as several lines (one per block), so it is counted once by response id.
 * The loop uses this in the background (the hook does not). The instruction text is not kept (only its length).
 */
export function turnsOf(file) {
  const turns = [];
  let cur = null;
  const close = () => { if (cur) { cur.reqs = [...cur.byId.values()]; delete cur.byId; turns.push(cur); } };
  for (const line of linesOf(file)) {
    if (!line) continue;
    const isA = line.includes('"type":"assistant"'), isU = line.includes('"type":"user"'), isQ = line.includes('queued_command');
    if (!isA && !isU && !isQ) continue;
    const e = parse(line);
    if (!e || e.isSidechain) continue;
    if (e.type === 'user' && isHumanPrompt(e)) {
      close();
      cur = { at: e.timestamp, len: typedOf(e).length, byId: new Map(), interjections: 0, interrupted: false };
    } else if (!cur) {
      continue;
    } else if (e.type === 'assistant' && e.message?.model && e.message.model !== '<synthetic>') {
      const u = e.message.usage || {};
      cur.byId.set(e.message.id || e.uuid, {
        at: e.timestamp, model: e.message.model, effort: e.effort ?? null, stop: e.message.stop_reason ?? null,
        in: u.input_tokens || 0, cw: u.cache_creation_input_tokens || 0, cr: u.cache_read_input_tokens || 0, out: u.output_tokens || 0,
      });
    } else if (e.type === 'attachment' && e.attachment?.type === 'queued_command' && e.attachment.humanTurn && !typedPart(String(e.attachment.prompt || '')).text.startsWith('<')) {
      cur.interjections++;
    } else if (e.type === 'user' && /\[Request interrupted/.test(textOf(e))) {
      cur.interrupted = true;
    }
  }
  close();
  return turns;
}

/** Reduces one turn to a small outcome: request count, most-used model and effort, token totals, how it ended. */
export function summarizeTurn(t) {
  const by = {};
  const tok = { in: 0, cw: 0, cr: 0, out: 0 };
  for (const r of t.reqs) {
    const k = `${r.model}|${r.effort ?? ''}`;
    by[k] = (by[k] || 0) + 1;
    tok.in += r.in; tok.cw += r.cw; tok.cr += r.cr; tok.out += r.out;
  }
  const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
  const last = t.reqs[t.reqs.length - 1];
  return {
    requests: t.reqs.length,
    ran: top ? { model: top[0].split('|')[0], effort: top[0].split('|')[1] || null } : null,
    mixed: Object.keys(by).length > 1,
    tokens: tok,
    first_ctx: t.reqs[0] ? t.reqs[0].in + t.reqs[0].cw + t.reqs[0].cr : null,
    stop: last?.stop ?? null,
    interjections: t.interjections,
    interrupted: t.interrupted,
    secs: last ? Math.round((Date.parse(last.at) - Date.parse(t.at)) / 1000) : 0,
  };
}

/**
 * So a past instruction can be judged again, takes back out of the record what the judge saw then (the instruction text and the end of the previous response).
 * It only returns it and writes it nowhere. null if the record was deleted or the instruction cannot be found.
 */
export function caseInput(file, atIso) {
  if (!file) return null;
  const at = Date.parse(atIso);
  let lastText = '';
  for (const line of linesOf(file)) {
    if (!line || (!line.includes('"type":"assistant"') && !line.includes('"type":"user"'))) continue;
    const e = parse(line);
    if (!isConv(e)) continue;
    if (e.type === 'assistant') { const t = textOf(e); if (t.trim()) lastText = t.slice(-600); continue; }
    if (!isHumanPrompt(e)) continue;
    const ts = Date.parse(e.timestamp);
    if (ts >= at - 10000 && ts <= at + 3000) return { prompt: typedOf(e), lastText }; // the same text the hook gave the judge (notes stripped)
  }
  return null;
}

/** Request count → size class (the same boundaries as the size definition in the rubric). */
export function sizeClass(requests) {
  if (requests <= 1) return 'answer';
  if (requests <= 5) return 'small';
  if (requests <= 20) return 'medium';
  return 'large';
}

export const mtimeOf = (f) => { try { return statSync(f).mtimeMs; } catch { return 0; } };
