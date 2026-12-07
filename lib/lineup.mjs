// The lineup: the models and effort levels you can pick right now. It holds only facts read from Claude Code.
// When the lineup changes (a new model, a new effort level, an app upgrade), the upgrade loop notices.

import { join } from 'path';
import { ROOT, sp, readJson } from './state.mjs';
import { familyOf, guessFamily, versionOf, cmpRank, DEFAULT_LADDER } from './core.mjs';

const stripId = (id) => String(id || '').replace(/\[.*?\]/g, '');
const safe = (s, n = 80) => String(s || '').replace(/[^\p{L}\p{N} .,·()\-+/]/gu, '').trim().slice(0, n);

/**
 * initialize response → lineup. Aliases (value) differ per call and per version, so they are not trusted. Models are grouped by the real model id (resolvedModel).
 * Each family's "current model" = the one with the highest version number in that family (old models the app tucked away rank last).
 */
export function normalize(resp, policy, meta = {}) {
  const seen = new Map();
  for (const m of resp.models || []) {
    const id = stripId(m.resolvedModel || m.value);
    if (!/^claude-/.test(id)) continue;
    const isDefault = m.value === 'default' || /^default/i.test(String(m.displayName || ''));
    const prev = seen.get(id);
    if (prev && !prev.fromDefault) continue; // if the same model appears twice, use the name from the non-'default' entry
    seen.set(id, {
      id,
      name: isDefault ? safe(String(m.description || '').split('·')[0]) : safe(m.displayName),
      desc: safe(isDefault ? String(m.description || '').split('·').slice(1).join('·') : m.description, 100),
      efforts: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.map((e) => safe(e, 16)).filter(Boolean) : [],
      overflow: !!m.overflow,
      fromDefault: isDefault,
    });
  }
  const all = [...seen.values()];
  const families = {};
  for (const f of policy.families) {
    const mine = all.filter((m) => familyOf(m.id, policy) === f);
    if (!mine.length) continue;
    const pool = mine.some((m) => !m.overflow) ? mine.filter((m) => !m.overflow) : mine;
    const cur = pool.sort((a, b) => cmpRank(versionOf(b.id), versionOf(a.id)))[0];
    families[f] = {
      id: cur.id, name: cur.name || f, desc: cur.desc,
      efforts: cur.efforts.length ? cur.efforts : DEFAULT_LADDER,
      default_effort: meta.defaults?.[cur.id] ?? null,
    };
  }
  const order = policy.families.filter((f) => families[f]);
  const unknown = all.filter((m) => familyOf(m.id, policy) === null).map((m) => ({ id: m.id, name: m.name, guess: guessFamily(m.id) }));
  const top = order[order.length - 1];
  return {
    at: new Date().toISOString(), source: meta.source || 'initialize', bin: meta.bin || null, cli: resp.claude_code_version || meta.cli || null,
    order, families, unknown,
    ref: top ? families[top].efforts : DEFAULT_LADDER,
    listed: all.map((m) => m.id).sort(),
    flags: meta.flags || null,
  };
}

/** The seed lineup kept in the repository. The fallback at first install and when the lineup cannot be read. */
export function seedLineup(policy) {
  const seed = readJson(join(ROOT, 'seed-lineup.json'), null);
  if (!seed) return null;
  return normalize({ models: seed.models, claude_code_version: seed.cli }, policy, { source: 'seed', defaults: seed.default_effort });
}

/** The lineup to use now: the one the machine read, if any, otherwise the seed. */
export function currentLineup(policy) {
  const l = readJson(sp('lineup.json'), null);
  if (l?.order?.length && l.order.every((f) => policy.families.includes(f))) return l;
  return seedLineup(policy);
}

/** The highest seat in the lineup: the current model of the family the policy ranks highest, at that model's deepest effort. */
export function topSeat(lineup) {
  const f = lineup.order[lineup.order.length - 1];
  if (!f) return null;
  const e = lineup.families[f].efforts;
  return { id: lineup.families[f].id, effort: e[e.length - 1], family: f };
}

/** Lists every difference between two lineups. Used in the loop record and notices. */
export function diffLineup(a, b) {
  const out = [];
  if (!a) return [{ kind: 'first-read' }];
  if (a.cli !== b.cli) out.push({ kind: 'cli', from: a.cli, to: b.cli });
  for (const f of new Set([...a.order, ...b.order])) {
    const x = a.families[f], y = b.families[f];
    if (!x && y) out.push({ kind: 'family-added', family: f, id: y.id });
    else if (x && !y) out.push({ kind: 'family-gone', family: f, id: x.id });
    else {
      if (x.id !== y.id) out.push({ kind: 'model-changed', family: f, from: x.id, to: y.id });
      if (x.efforts.join() !== y.efforts.join()) out.push({ kind: 'efforts-changed', family: f, from: x.efforts, to: y.efforts });
    }
  }
  const ua = new Set((a.unknown || []).map((u) => u.id));
  for (const u of b.unknown || []) if (!ua.has(u.id)) out.push({ kind: 'unknown-family', id: u.id, guess: u.guess });
  const la = new Set(a.listed || []), lb = new Set(b.listed || []);
  const added = [...lb].filter((x) => !la.has(x)), gone = [...la].filter((x) => !lb.has(x));
  if (added.length) out.push({ kind: 'models-listed', added });
  if (gone.length) out.push({ kind: 'models-unlisted', gone });
  if (a.flags && b.flags) {
    const fa = new Set(a.flags), fb = new Set(b.flags);
    const fAdded = b.flags.filter((x) => !fa.has(x)), fGone = a.flags.filter((x) => !fb.has(x));
    if (fAdded.length) out.push({ kind: 'flags-added', flags: fAdded });
    if (fGone.length) out.push({ kind: 'flags-gone', flags: fGone });
  }
  return out;
}
