// Reference implementation for the AI identity continuity data architecture.
// Companion to DESIGN.md — every section reference below points at that document.
//
// Deliberately dependency-free: no vector DB, no graph engine, no trained model.
// What is here is enough to (a) prove the invariants are enforceable and
// (b) measure the retrieval budget arithmetic honestly.
//
//   node reference/continuity.mjs        → smoke demo over the synthetic fixture
//
// All persons in the fixture are FICTIONAL. Nothing here reads a real archive.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, sha256, keyStr, estTokens, bigrams, daysBetween, clamp, sourceSetHash, novelChars } from './core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STORE = path.join(HERE, '..', 'fixtures', 'store.jsonl');

const day = iso => String(iso ?? '').slice(0, 10);
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ------------------------------------------------------------------ paths

export function getPath(o, p) { return String(p).split('.').reduce((a, k) => (a == null ? a : a[k]), o); }
export function setPath(o, p, v) {
  const ks = String(p).split('.');
  let c = o;
  for (const k of ks.slice(0, -1)) { if (typeof c[k] !== 'object' || c[k] === null) c[k] = {}; c = c[k]; }
  c[ks.at(-1)] = v;
}

// ------------------------------------------------------------------ load / fold

export function loadStore(file = STORE) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

/** Apply an append-only patch record (§8.2). `a.b` = dotted path, `x+` = array append. */
export function applyPatch(rec, patch) {
  const out = JSON.parse(JSON.stringify(rec));
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (k.endsWith('+')) {
      const key = k.slice(0, -1);
      const cur = getPath(out, key);
      const add = Array.isArray(v) ? v : [v];
      setPath(out, key, Array.isArray(cur) ? [...cur, ...add] : add);
    } else setPath(out, k, v);
  }
  return out;
}

/**
 * state = fold(records where rev <= N). This single function is what makes the log
 * append-only, rollback-able and convergent across clients (§8.1, §8.4, §11).
 * Sorting by rev — not by array position — is what makes arrival order irrelevant (I6).
 */
export function fold(records, opts = {}) {
  const asOfRev = opts.asOfRev ?? Number.POSITIVE_INFINITY;
  const problems = [];
  const rs = [...records]
    .filter(r => r.rev <= asOfRev)
    .sort((a, b) => a.rev - b.rev || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const byIdMap = new Map();
  const history = new Map();
  for (const r of rs) {
    if (r.op === 'update') {
      const base = byIdMap.get(r.id);
      if (!base) { problems.push({ code: 'orphan_update', id: r.id, rev: r.rev }); continue; }
      const next = applyPatch(base, r.patch);
      next.rev = r.rev; next.recorded_at = r.recorded_at;
      byIdMap.set(r.id, next);
      history.get(r.id).push(next);
    } else {
      if (byIdMap.has(r.id)) problems.push({ code: 'duplicate_insert', id: r.id, rev: r.rev });
      byIdMap.set(r.id, r);
      history.set(r.id, [r]);
    }
  }

  const pick = kind => [...byIdMap.values()].filter(r => r.kind === kind && r.op !== 'update').sort(byId);
  const st = {
    asOfRev: rs.length ? rs.at(-1).rev : 0,
    recordCount: rs.length,
    problems,
    raw: rs,
    byId: byIdMap,
    history,
    entities: pick('entity'),
    sources: pick('source'),
    events: pick('raw_event'),
    episodes: pick('episode'),
    claims: pick('claim'),
    edges: pick('edge'),
    personaDeltas: pick('persona_delta'),
    voiceAnchors: pick('voice_anchor'),
    tasks: pick('task'),
    stances: pick('stance'),
    retractions: pick('retraction'),
    errorLogs: pick('error_log'),
  };
  st.sourcesById = new Map(st.sources.map(s => [s.id, s]));
  st.entityNames = st.entities.map(e => e.display_name).filter(Boolean);
  return st;
}

export function rollback(records, rev, opts = {}) { return fold(records, { ...opts, asOfRev: rev }); }

// ------------------------------------------------------------------ truth queries (§4, §5)

/**
 * True-at-D. Note the asymmetry that carries the whole design:
 *   superseded → prospective. It WAS true inside [from, to), so a time-travel query returns it.
 *   retracted  → retroactive. It was never true, so it is excluded at every date.
 */
export function claimsTrueAt(state, atISO, opts = {}) {
  const D = day(atISO);
  return state.claims.filter(c => {
    if (c.status === 'sealed') return false;
    if (c.status === 'retracted' && !opts.includeRetracted) return false;
    const from = day(c.valid.from);
    const to = c.valid.to ? day(c.valid.to) : null;
    return from <= D && (to === null || D < to);
  });
}

export function currentStances(state, nowISO) {
  const D = day(nowISO);
  return state.stances.filter(s => day(s.held_from) <= D && (!s.held_to || D < day(s.held_to)));
}

export function stanceChain(state, topic) {
  const all = state.stances.filter(s => s.topic === topic);
  const roots = all.filter(s => !s.revision_of);
  const out = [];
  const walk = node => { out.push(node); const nx = all.find(s => s.revision_of === node.id); if (nx) walk(nx); };
  for (const r of roots) walk(r);
  return out;
}

// ------------------------------------------------------------------ trust & currency (§6)

export const RANK = {
  retraction: 100, user_correction: 100, user_direct: 90,
  observed_multi: 70, third_party: 50, observed_single: 45,
  model_inference: 20, felt: 10,
};

const CLASS_RANK = {
  user_correction: 'user_correction',
  user_direct_statement: 'user_direct',
  observed_behavior: 'observed_single',
  third_party_quoted: 'third_party',
  model_inference: 'model_inference',
  first_person_feeling: 'felt',
};

/** base_trust decayed by that source's own correction rate. Cheap, local, no training. */
export function realizedTrust(src) {
  if (!src) return 0;
  const pen = clamp((src.corrections_against / Math.max(1, src.assertions)) * 2, 0, 0.6);
  return +(src.base_trust * (1 - pen)).toFixed(4);
}

/**
 * Currency is DERIVED, never stored as truth (§6.2). Decay lowers currency only;
 * it never writes valid.to. Ageing out is not the same as being contradicted.
 */
export function computeCurrency(claim, src, nowISO) {
  const hl = src?.policy?.half_life_days ?? 180;
  const age = daysBetween(day(claim.valid.from), day(nowISO));
  return +Math.pow(0.5, Math.max(0, age) / hl).toFixed(4);
}

export function claimScore(claim, state, nowISO) {
  const src = state.sourcesById.get(claim.source_ids?.[0]);
  return +(claim.confidence * computeCurrency(claim, src, nowISO)).toFixed(4);
}

// ------------------------------------------------------------------ conflicts (§6)

export const PREDICATE_ARITY = {
  lives_in: 'functional', birthday: 'functional', occupation: 'functional',
  contact_phone: 'functional', relationship_status: 'functional', real_name: 'functional',
  likes: 'multi', dislikes: 'multi', wants: 'multi', avoids: 'multi',
  feels: 'single_per_day',
};

export const CONTRADICTORY_PAIRS = [
  ['likes', 'dislikes'], ['wants', 'avoids'], ['agrees', 'opposes'], ['trusts', 'distrusts'],
];

/** Structural conflicts only. `scope` differing means both can be true → not a conflict. */
export function detectConflicts(state, atISO, opts = {}) {
  const claims = claimsTrueAt(state, atISO, opts);
  const groups = [];

  const bySP = new Map();
  for (const c of claims) {
    const k = `${c.claim_key.subject}|${c.claim_key.predicate}`;
    if (!bySP.has(k)) bySP.set(k, []);
    bySP.get(k).push(c);
  }
  for (const [k, list] of bySP) {
    const [subject, predicate] = k.split('|');
    if (PREDICATE_ARITY[predicate] !== 'functional') continue;
    const unscoped = list.filter(c => !c.scope);
    if (new Set(unscoped.map(c => c.claim_key.object)).size > 1) {
      groups.push({ type: 'functional_violation', subject, predicate, claims: [...unscoped].sort(byId) });
    }
  }

  for (const [pa, pb] of CONTRADICTORY_PAIRS) {
    for (const c of claims.filter(x => x.claim_key.predicate === pa)) {
      for (const d of claims.filter(x => x.claim_key.predicate === pb)) {
        if (c.claim_key.subject !== d.claim_key.subject) continue;
        if (c.claim_key.object !== d.claim_key.object) continue;
        if (c.scope || d.scope) continue;
        groups.push({ type: 'contradictory_pair', subject: c.claim_key.subject, predicate: [pa, pb], claims: [c, d].sort(byId) });
      }
    }
  }
  return groups;
}

/** Four conflict types (§6.3). Only genuine_contradiction actually needs a winner. */
export function classifyConflict(group) {
  if (group.type === 'functional_violation') {
    const cs = [...group.claims].sort((a, b) => (day(a.valid.from) < day(b.valid.from) ? -1 : 1));
    let chained = true;
    for (let i = 1; i < cs.length; i++) {
      const prevTo = cs[i - 1].valid.to ? day(cs[i - 1].valid.to) : null;
      if (prevTo === null || prevTo > day(cs[i].valid.from)) chained = false;
    }
    return chained ? 'temporal_succession' : 'genuine_contradiction';
  }
  if (group.claims.some(c => c.epistemic === 'felt' || c.claim_key.predicate === 'feels')) return 'mood_vs_trait';
  if (group.claims.some(c => c.scope)) return 'scope_difference';
  return 'genuine_contradiction';
}

/**
 * Deterministic resolution (§6.4). score = RANK + confidence*currency.
 * Because confidence*currency <= ~0.95 and the smallest RANK gap is 5, source rank
 * strictly dominates: a newer low-rank inference can never outrank an older user
 * statement. rev / arrival order appears nowhere in the score (I6, AC-14).
 */
export function resolveConflict(group, state, nowISO) {
  const classification = classifyConflict(group);
  const ranking = group.claims.map(c => {
    const src = state.sourcesById.get(c.source_ids?.[0]);
    const rankKey = c.epistemic === 'corrected' ? 'user_correction' : (CLASS_RANK[src?.class] ?? 'model_inference');
    const rank = RANK[rankKey];
    const currency = computeCurrency(c, src, nowISO);
    return {
      id: c.id, rankKey, rank, currency,
      realized_trust: realizedTrust(src),
      confidence: c.confidence,
      event_time: c.recorded_at,
      score: +(rank + c.confidence * currency).toFixed(4),
    };
  });
  ranking.sort((a, b) => b.score - a.score || (a.event_time < b.event_time ? 1 : -1) || (a.id < b.id ? -1 : 1));
  return {
    classification,
    needs_winner: classification === 'genuine_contradiction' || classification === 'functional_violation',
    winner: ranking[0]?.id ?? null,
    ranking,
    action: classification === 'temporal_succession' ? 'keep_both_with_valid_intervals'
      : classification === 'scope_difference' ? 'keep_both_record_scope'
      : classification === 'mood_vs_trait' ? 'keep_state_suppress_trait'
      : 'supersede_loser',
  };
}

// ------------------------------------------------------------------ persona growth (§7)

export function evaluateGuard(state, evidenceIds, rule = 'n_episodes>=3 AND span_days>=14') {
  if (rule === 'formative') {
    return { rule, supporting_episodes: 0, span_days: 0, passed: true, note: 'formative bypass' };
  }
  const eps = (evidenceIds ?? []).map(id => state.byId.get(id)).filter(e => e && e.kind === 'episode');
  const dates = eps.map(e => day(e.time?.start ?? e.recorded_at)).sort();
  const span_days = dates.length > 1 ? Math.round(daysBetween(dates[0], dates.at(-1))) : 0;
  const passed = eps.length >= 3 && span_days >= 14;
  return { rule, supporting_episodes: eps.length, span_days, passed };
}

/** Replay the delta chain. A rejected delta has applied=false and contributes nothing (§7.2). */
export function renderPersona(state, version = Number.POSITIVE_INFINITY) {
  const doc = {};
  const ds = state.personaDeltas
    .filter(d => d.applied && d.version <= version)
    .sort((a, b) => a.version - b.version || a.rev - b.rev);
  for (const d of ds) {
    for (const ch of d.changes ?? []) {
      if ((ch.since_version ?? d.version) > version) continue;
      if (ch.op === 'set') setPath(doc, ch.path, ch.value);
      else if (ch.op === 'unset') setPath(doc, ch.path, null);
      else if (ch.op === 'append') {
        const cur = getPath(doc, ch.path);
        setPath(doc, ch.path, Array.isArray(cur) ? [...cur, ch.value] : [ch.value]);
      }
    }
  }
  return doc;
}

/**
 * Felt evidence may never become a trait (§7.1). One bad day is a state, not a personality.
 */
export function tryPromoteFeeling(state, { episodeIds, sourceId, rule } = {}) {
  const src = state.sourcesById.get(sourceId);
  if (src?.policy?.never_promote_to_trait) {
    return { accepted: false, reason: `source class ${src.class} 的证据永不升格为特质（只能支撑当下状态）` };
  }
  const guard = evaluateGuard(state, episodeIds, rule);
  if (!guard.passed) {
    return { accepted: false, reason: `迟滞闸门未过：${guard.supporting_episodes} 条支撑 / 跨 ${guard.span_days} 天`, guard };
  }
  return { accepted: true, guard };
}

// ------------------------------------------------------------------ retraction (§5.5)

const DIGIT_RUN = /\d{7,}/g;

function redactStr(s, tokens) {
  let out = String(s);
  for (const t of tokens) out = out.split(t).join('[已封存]');
  return out;
}

/** Flat dotted-path patch for every string in `rec` that contains a sealed token. */
function redactPatch(rec, tokens) {
  const patch = {};
  const walk = (v, p) => {
    if (typeof v === 'string') { if (tokens.some(t => t && v.includes(t))) patch[p] = redactStr(v, tokens); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, p ? `${p}.${i}` : String(i)));
    else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], p ? `${p}.${k}` : k);
  };
  walk(rec, '');
  return patch;
}

/** Which records derive from a given event/claim id. */
function derivedFrom(state, targetId) {
  const out = [];
  for (const r of state.byId.values()) {
    if (r.id === targetId) continue;
    const refs = new Set([
      ...(r.source_events ?? []),
      ...(r.evidence ?? []).map(e => e.event_id).filter(Boolean),
      ...(r.trigger ?? []),
      ...(r.targets ?? []),
      ...(r.evidence ?? []).filter(e => typeof e === 'string'),
    ]);
    if (refs.has(targetId)) out.push(r);
  }
  return out.sort(byId);
}

/**
 * soft  = 检索里消失，档案里还在，标记 status=retracted（可审计「我曾被纠正过」）。
 * seal  = 原文清空但留 hash 墓碑，敏感串在所有派生记录里一并抹掉（GDPR 式）。
 * Both are append-only: they emit patch records + one retraction record.
 */
export function retract(state, { ids, mode = 'soft', reason, requestedBy, now, correctionId = null, startRev }) {
  let rev = startRev ?? state.asOfRev;
  const out = [];
  const cascade = [];
  const sealedTokens = [];

  const targets = ids.map(id => state.byId.get(id)).filter(Boolean);
  if (mode === 'seal') {
    for (const t of targets) {
      const txt = typeof t.text === 'string' ? t.text : canonical(t.claim_key ?? {});
      for (const m of txt.match(DIGIT_RUN) ?? []) if (!sealedTokens.includes(m)) sealedTokens.push(m);
    }
  }

  for (const t of targets) {
    rev += 1;
    if (mode === 'seal' && t.kind === 'raw_event') {
      out.push({
        kind: t.kind, id: t.id, rev, op: 'update', recorded_at: now,
        patch: {
          text: '', media_refs: [],
          redaction: { level: 'sealed', sealed: true, sealed_at: now, reason, sealed_token_hashes: sealedTokens.map(sha256) },
        },
        schema_version: 1,
      });
    } else if (t.kind === 'claim') {
      out.push({
        kind: 'claim', id: t.id, rev, op: 'update', recorded_at: now,
        patch: { status: 'retracted', retracted_by: correctionId, ...(mode === 'seal' ? { sensitivity: 'sealed' } : {}) },
        schema_version: 1,
      });
    } else {
      out.push({ kind: t.kind, id: t.id, rev, op: 'update', recorded_at: now, patch: { status: 'retracted' }, schema_version: 1 });
    }

    // cascade to everything derived from this record (I2: 派生记录不得比源更权威，也不能比源活得更久)
    for (const d of derivedFrom(state, t.id)) {
      rev += 1;
      const patch = { stale: true, stale_reason: `source ${t.id} ${mode === 'seal' ? 'sealed' : 'retracted'}`, stale_at: now };
      if (sealedTokens.length) Object.assign(patch, redactPatch(d, sealedTokens));
      out.push({ kind: d.kind, id: d.id, rev, op: 'update', recorded_at: now, patch, schema_version: 1 });
      cascade.push({ id: d.id, kind: d.kind, redacted: sealedTokens.length > 0 });
    }
  }

  if (sealedTokens.length) {
    for (const r of state.byId.values()) {
      if (ids.includes(r.id)) continue;
      if (cascade.some(c => c.id === r.id)) continue;
      const patch = redactPatch(r, sealedTokens);
      if (Object.keys(patch).length) {
        rev += 1;
        out.push({ kind: r.kind, id: r.id, rev, op: 'update', recorded_at: now, patch, schema_version: 1 });
        cascade.push({ id: r.id, kind: r.kind, redacted: true });
      }
    }
  }

  rev += 1;
  out.push({
    kind: 'retraction', id: `rt_${mode === 'seal' ? 'seal' : 'soft'}_${String(rev).padStart(3, '0')}`,
    rev, op: 'insert', recorded_at: now, mode, targets: ids, reason,
    requested_by: requestedBy ?? null, correction_id: correctionId,
    sealed_token_hashes: sealedTokens.map(sha256), cascade, schema_version: 1,
  });

  return { records: out, nextRev: rev, cascade, sealedTokens };
}

// ------------------------------------------------------------------ rev chain & state hash (§8)

const GENESIS = 'sha256:' + '0'.repeat(64);

export function buildRevLog(records) {
  const rs = [...records].sort((a, b) => a.rev - b.rev || (a.id < b.id ? -1 : 1));
  let prev = GENESIS;
  return rs.map(r => {
    const { rev_hash, ...body } = r;
    const entry_hash = sha256(canonical(body));
    prev = sha256(prev + '|' + entry_hash);
    return { rev: r.rev, id: r.id, kind: r.kind, op: r.op ?? 'insert', entry_hash, rev_hash: prev };
  });
}

export function verifyChain(records, expected) {
  const got = buildRevLog(records);
  const exp = expected ?? got;
  for (let i = 0; i < Math.max(got.length, exp.length); i++) {
    if (!exp[i] || !got[i] || got[i].rev_hash !== exp[i].rev_hash) {
      return { ok: false, brokenAtRev: (exp[i] ?? got[i]).rev, index: i, entries: got.length };
    }
  }
  return { ok: true, entries: got.length, head: got.at(-1)?.rev_hash ?? GENESIS };
}

/** Hash of the FOLDED projection, not of the input bytes — that is what rollback must reproduce. */
export function stateHash(state) {
  const proj = {
    asOfRev: state.asOfRev,
    claims: state.claims.map(c => [c.id, c.status, c.valid.from, c.valid.to, c.confidence, c.stale ? 1 : 0].join(':')).sort(),
    persona: canonical(renderPersona(state)),
    tasks: state.tasks.map(t => `${t.id}:${t.status}:${(t.progress_notes ?? []).length}:${t.next_action}`).sort(),
    stances: state.stances.map(s => `${s.id}:${s.held_from}:${s.held_to}`).sort(),
    episodes: state.episodes.map(e => `${e.id}:${e.stale ? 1 : 0}`).sort(),
    events: state.events.map(e => `${e.id}:${e.redaction?.sealed ? 1 : 0}:${e.text.length}`).sort(),
    edges: state.edges.map(e => e.id).sort(),
  };
  return sha256(canonical(proj));
}

export function checkpoint(records, rev) {
  const st = fold(records, { asOfRev: rev });
  return { rev, at: new Date().toISOString(), state_hash: stateHash(st), records: st.recordCount };
}

// ------------------------------------------------------------------ retrieval (§9)

const EP_LABEL = { stated: '他说过', observed: '我看出来的', inferred: '我推的', corrected: '他纠正过我', felt: '我当时的感觉' };

export function renderFullClaim(c, state) {
  const src = state.sourcesById.get(c.source_ids?.[0]);
  const q = c.evidence?.[0]?.quote;
  const ev = c.evidence?.[0]?.event_id;
  const span = `${c.valid.from}${c.valid.to ? '→' + c.valid.to : '→今'}`;
  const flag = c.needs_reconfirmation ? '，需再确认' : '';
  return `${c.text}（${EP_LABEL[c.epistemic] ?? c.epistemic}，${span}，conf ${c.confidence}${flag}）` +
    (q ? `证据：「${q}」[${ev}]` : '') + (src ? ` 来源:${src.class}` : '');
}

export function renderPersonaText(p) {
  const lines = [];
  const walk = (o, pre) => {
    for (const [k, v] of Object.entries(o ?? {})) {
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, pre ? `${pre}.${k}` : k);
      else lines.push(`${pre ? pre + '.' : ''}${k}: ${Array.isArray(v) ? v.join('、') : v}`);
    }
  };
  walk(p, '');
  return lines.join('\n');
}

export function buildIndex(state) {
  const byToken = new Map();
  const items = new Map();
  const push = it => {
    items.set(it.id, it);
    for (const t of new Set(bigrams(`${it.text} ${it.extra}`))) {
      if (!byToken.has(t)) byToken.set(t, new Set());
      byToken.get(t).add(it.id);
    }
  };
  for (const c of state.claims) push({
    id: c.id, kind: 'claim', text: c.text,
    extra: `${c.claim_key.object} ${(c.tags ?? []).join(' ')}`,
    recency: day(c.valid.from), salience: 0.5, ref: c,
  });
  for (const e of state.episodes) push({
    id: e.id, kind: 'episode', text: `${e.title} ${e.gist}`,
    extra: `${e.place ?? ''} ${(e.participants ?? []).join(' ')}`,
    recency: day(e.time?.start ?? e.recorded_at), salience: e.salience ?? 0.4, ref: e,
  });
  for (const s of state.stances) push({
    id: s.id, kind: 'stance', text: `${s.topic} ${s.position}`, extra: s.reason ?? '',
    recency: day(s.held_from), salience: 0.6, ref: s,
  });
  for (const t of state.tasks) push({
    id: t.id, kind: 'task', text: `${t.title} ${t.objective}`, extra: (t.acceptance ?? []).join(' '),
    recency: day(t.recorded_at), salience: 0.7, ref: t,
  });
  return { items, byToken };
}

const recencyScore = (d, now) => Math.pow(0.5, Math.max(0, daysBetween(day(d), day(now))) / 365);

export function priorityOf(item, state, now, matchScore) {
  const r = item.ref ?? {};
  const src = state.sourcesById.get(r.source_ids?.[0]);
  const cur = r.kind === 'claim' ? computeCurrency(r, src, now) : recencyScore(item.recency, now);
  let p = 3.0 * (r.pin ? 1 : 0)
    + 2.0 * matchScore
    + 1.5 * (item.salience ?? 0)
    + 1.2 * (r.confidence != null ? r.confidence * cur : cur)
    + 0.8 * recencyScore(item.recency, now)
    + 0.6 * (item.relation ?? 0);
  if (r.status && r.status !== 'active') p *= 0.2;               // superseded / retracted 沉底
  if (r.stale) p *= 0.1;                                        // 源被撤回的派生物
  if (r.needs_reconfirmation || cur < 0.15) p *= 0.15;          // 陈旧：仍可检索，排最后
  if (r.sensitivity === 'sensitive') p *= 0.5;
  return +p.toFixed(4);
}

/**
 * Four-stage retrieval (§9). S0 is byte-stable so the provider prefix cache keeps hitting.
 * S1 is pure index arithmetic — zero model calls. Degradation is per-rung, never per-record:
 * a claim that does not fit at `full` still ships at `gist`, then at `ref`.
 */
export function compileContext(query, state, opts = {}) {
  const now = opts.now ?? new Date().toISOString();
  const budget = opts.budget ?? 1800;
  const index = opts.index ?? buildIndex(state);
  const blocks = [];
  const dropped = [];
  let used = 0;

  const add = (label, text, meta) => {
    const tokens = estTokens(text);
    if (used + tokens > budget) return false;
    blocks.push({ label, text, tokens, ...meta });
    used += tokens;
    return true;
  };

  // ---- S0 常驻 ----
  add('persona', `【我是谁】\n${renderPersonaText(renderPersona(state))}`, { tier: 'S0', pinned: true });
  const va = state.voiceAnchors.filter(v => !v.version_to).slice(0, 3);
  if (va.length) add('voice', `【说话的调子】\n${va.map(v => `- ${v.text}`).join('\n')}`, { tier: 'S0', pinned: true, ids: va.map(v => v.id) });
  const pinned = state.claims.filter(c => c.pin && c.status === 'active' && !c.stale);
  if (pinned.length) add('pinned', `【钉住的硬约束】\n${pinned.map(c => `- ${c.text}`).join('\n')}`, { tier: 'S0', pinned: true, ids: pinned.map(c => c.id) });
  const openTasks = state.tasks.filter(t => ['open', 'blocked'].includes(t.status));
  if (openTasks.length) add('tasks', `【还没做完的事】\n${openTasks.map(t => `- ${t.title}｜下一步：${t.next_action ?? '—'}`).join('\n')}`, { tier: 'S0', pinned: true, ids: openTasks.map(t => t.id) });
  const st = currentStances(state, now);
  if (st.length) add('stances', `【我现在的看法】\n${st.map(s => `- ${s.topic}：${s.position}`).join('\n')}`, { tier: 'S0', ids: st.map(s => s.id) });
  const s0Tokens = used;

  // ---- S1 召回（零模型调用）----
  const qTok = new Set(bigrams(query));
  const qEnt = state.entityNames.filter(n => query.includes(n));
  const hits = new Map();
  for (const t of qTok) for (const id of (index.byToken.get(t) ?? [])) hits.set(id, (hits.get(id) ?? 0) + 1);

  const cand = [];
  for (const [id, n] of hits) {
    const item = index.items.get(id);
    if (!item) continue;
    const entMatch = qEnt.filter(e => item.text.includes(e) || item.extra.includes(e)).length;
    const match = clamp((n / Math.max(1, qTok.size)) * 1.6 + entMatch * 0.9, 0, 3);
    if (match <= 0.15) continue;
    cand.push({ item, match, priority: priorityOf(item, state, now, match) });
  }
  cand.sort((a, b) => b.priority - a.priority || (a.item.id < b.item.id ? -1 : 1));

  // ---- S2/S3 载荷 + 降档 ----
  for (const c of cand) {
    const r = c.item.ref;
    const label = `${c.item.kind}:${c.item.id}`;
    if (r.kind === 'claim' && add(label, renderFullClaim(r, state), { tier: 'S2', rung: 'full', id: r.id })) continue;
    if (r.kind !== 'claim') {
      const full = `${r.title ?? r.topic}：${r.gist ?? r.position ?? r.objective ?? ''}`;
      if (add(label, full, { tier: 'S2', rung: 'full', id: r.id })) continue;
    }
    const gist = r.text ?? r.title ?? r.topic ?? r.position;
    if (add(label, gist, { tier: 'S3', rung: 'gist', id: r.id })) { dropped.push({ id: r.id, to: 'gist' }); continue; }
    if (add(label, `[${r.id}] ${(r.tags ?? []).join(',') || c.item.kind}`, { tier: 'S3', rung: 'ref', id: r.id })) { dropped.push({ id: r.id, to: 'ref' }); continue; }
    dropped.push({ id: r.id, to: 'dropped' });
  }

  return { blocks, usedTokens: used, budget, s0Tokens, candidates: cand.length, degraded: dropped };
}

// ------------------------------------------------------------------ drift audit (§4.3)

const PREDICATE_LEXICON = {
  likes: ['喜欢', '爱吃', '能吃', '想要', '爱'],
  dislikes: ['不喜欢', '不喜', '不吃', '讨厌', '受不了', '不爱'],
  lives_in: ['住在', '住', '搬回', '搬'],
  contact_phone: ['手机号', '新号', '号码', '电话'],
  feels: ['好累', '累', '觉得'],
  knows: ['认识', '知道'],
};
const GENERIC = ['今天', '现在', '最近', '其实', '一直', '还是', '学期', '这学'];
const STOP_CHARS = '的了是在很我也就还不都而及其与和跟对把被从到说这那有没';

function stripTerms(state, predicate) {
  const terms = [
    ...state.entityNames,
    ...(PREDICATE_LEXICON[predicate] ?? []),
    ...GENERIC,
  ].filter(Boolean).sort((a, b) => b.length - a.length);
  return [...new Set(terms)];
}

/**
 * Residue bigrams: what is left of a sentence after removing entity names, the predicate's
 * own verbal lexicon, generic time adverbs and stop chars. Anything left over is a concrete
 * detail the summarizer added on its own — it must be grounded in the evidence quote.
 */
export function residueBigrams(text, terms) {
  let t = String(text ?? '');
  for (const term of terms) t = t.split(term).join(' ');
  t = t.replace(new RegExp(`[${STOP_CHARS}]`, 'g'), ' ');
  return new Set(bigrams(t));
}

export function numbersIn(s) { return String(s ?? '').match(/\d+/g) ?? []; }

/**
 * Clock-time expressions are the single most dangerous thing a summarizer invents:
 * they are specific, checkable, and a reader will believe them. `十点半` gets caught here
 * even though it contains no ASCII digit. Generic quantities (一遍/三次) are deliberately
 * NOT caught — for claims the residue check already covers them, and for narrative gists
 * 一道 vs 那道 is a determiner swap, not a fabrication.
 */
const CLOCK_RE = /[零一二两三四五六七八九十]{1,3}点(?:半|钟)?/g;
export function clockTimes(s) { return String(s ?? '').match(CLOCK_RE) ?? []; }

const CJK_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/** `十点半`→10.5, `两点`→2, `十一点`→11. 12 小时制，AM/PM 交给 clockGroundedInWindow 去试。 */
export function parseCjkClock(s) {
  const m = String(s).match(/^([零一二两三四五六七八九十]{1,3})点(半|钟)?$/);
  if (!m) return null;
  const num = m[1];
  let h;
  if (num === '十') h = 10;
  else if (num.length === 1) h = CJK_DIGIT[num];
  else if (num[0] === '十') h = 10 + (CJK_DIGIT[num[1]] ?? NaN);
  else if (num[1] === '十') h = (CJK_DIGIT[num[0]] ?? NaN) * 10;
  if (h === undefined || Number.isNaN(h)) return null;
  return h + (m[2] === '半' ? 0.5 : 0);
}

/**
 * 读 ISO 串里自带的墙上时间，不做时区换算 —— 摘要里的「十点半」是墙上时间，
 * 拿它去和 UTC  instant 比会错 8 小时，从而把正确的细节判成编造。
 */
function wallMinutes(iso) {
  const m = String(iso ?? '').match(/(\d{2}):(\d{2})(?::\d{2})?(?:([+-]\d{2}:?\d{2})|Z)?$/);
  return m ? (+m[1]) * 60 + (+m[2]) : null;
}

/**
 * 一条摘要里的钟点，能不能落在这条记录自己的时间窗里。
 * 容差 45 分钟：把 22:40 说成「十点半」是四舍五入，不是编造；说成「凌晨三点」才是。
 * 12 小时制歧义（两点=02:00 还是 14:00）两个都试，命中一个就算 grounded。
 * 返回 null = 没有窗口可比，调用方应当跳过而不是判失败。
 */
export function clockGroundedInWindow(hours, startISO, endISO) {
  if (hours === null) return false;
  const s = wallMinutes(startISO), e = wallMinutes(endISO);
  if (s === null || e === null) return null;
  const spans = e >= s ? [[s, e]] : [[s, 1440], [0, e]];
  const near = hm => spans.some(([a, b]) => hm >= a - 45 && hm <= b + 45);
  return near(hours * 60) || near((((hours + 12) % 24)) * 60);
}

/**
 * Per-layer literalness policy. This asymmetry is the point (§4.3):
 *   claim   — predicate-shaped, feeds decisions. ANY residue word not in the evidence
 *             is an invented fact. Strict.
 *   episode — narrative compression. Rewording IS the job; only entities, numbers and
 *             clock times must stay grounded. Residue is reported as an info-level drift
 *             ratio, not a violation.
 */
export const DETAIL_POLICY = {
  claim: { entities: true, numbers: true, clock: true, residue: 'strict' },
  episode: { entities: true, numbers: true, clock: true, residue: 'info' },
  task: { entities: true, numbers: true, clock: true, residue: 'info' },
  stance: { entities: true, numbers: true, clock: true, residue: 'info' },
};

function ungroundedEntities(text, srcText, state, extraAllowed = []) {
  const allowed = new Set(extraAllowed);
  return state.entityNames.filter(n =>
    String(text).includes(n) && !String(srcText).includes(n) && !allowed.has(n));
}

/**
 * The whole anti-distillation-drift story in code (§4.3):
 *  - lineage_violation     派生记录只准引 raw_event，depth 必须是 1
 *  - quote_fidelity        逐字片段必须是源事件原文的精确子串
 *  - unsupported_detail    摘要里出现源文本没有的实体/数字/时刻；claim 还查残差词
 *  - stale_derivation      source_set_hash 对不上 → 缓存失效，必须重抽
 *  - paraphrase_drift      info 级：叙述层改写幅度，长期看趋势用
 */
export function audit(state) {
  const lineage_violations = [];
  const quote_fidelity_failures = [];
  const unsupported_details = [];
  const stale_derivations = [];
  const orphan_claims = [];
  const paraphrase_drift = [];

  const eventText = id => state.byId.get(id)?.text ?? '';
  const eventById = id => state.byId.get(id);
  /** claim_key.subject 存的是 id（p_lu），显示名在 entity 记录上；不做这一步解析，
   *  主体名就会被判成「证据里没有的实体」。 */
  const nameOf = ref => (ref == null ? null : (state.byId.get(ref)?.display_name ?? ref));

  /**
   * 接地面 = 引用的源文本 + 记录自身的结构字段。
   * 结构字段（subject/object/predicate/topic/participants/time）是记录的一部分，
   * 摘要复述它们不算编造；但绝不把被审的那段自由文本（text/gist/position）放进去，
   * 否则检查会自证成立、变成空转。这条线是整个 audit 不至于失效的关键。
   */
  const keyNames = (...xs) => xs.filter(Boolean).map(x => String(x));

  const checkDerivation = (rec, sourceIds) => {
    if (rec.derivation) {
      if (rec.derivation.depth !== 1) {
        lineage_violations.push({ id: rec.id, code: 'depth_not_1', depth: rec.derivation.depth });
      }
      // 必须与 fixtures/gen.mjs 走同一个 sourceSetHash：含源内容，所以改上游文本会立刻失效。
      const expect = sourceSetHash(sourceIds, eventText, rec.derivation.producer, rec.derivation.prompt_version);
      if (expect !== rec.derivation.source_set_hash) {
        stale_derivations.push({ id: rec.id, stored: rec.derivation.source_set_hash, recomputed: expect });
      }
    }
    for (const sid of sourceIds) {
      const src = eventById(sid);
      if (!src) { orphan_claims.push({ id: rec.id, missing_source: sid }); continue; }
      if (src.kind !== 'raw_event') {
        lineage_violations.push({ id: rec.id, code: 'source_not_raw_event', source: sid, kind: src.kind });
      }
    }
  };

  /**
   * Shared detail check. `window` is the record's own structured time range — a grounded
   * detail may live there rather than in the quoted source text, and a check that only
   * reads source text would report the honest paraphrase as a fabrication.
   */
  const checkDetail = (id, layer, text, srcText, predicate, allowedEntities, window) => {
    const policy = DETAIL_POLICY[layer] ?? DETAIL_POLICY.episode;
    const bad = {};
    if (policy.numbers) {
      const n = numbersIn(text).filter(x => !numbersIn(srcText).includes(x));
      if (n.length) bad.unsupported_numbers = n;
    }
    if (policy.clock) {
      const clocks = [];
      for (const c of clockTimes(text)) {
        if (clockTimes(srcText).includes(c)) continue;
        const inWindow = window ? clockGroundedInWindow(parseCjkClock(c), window.start, window.end) : null;
        if (inWindow === true) continue;
        clocks.push(c);
      }
      if (clocks.length) bad.unsupported_clock_times = clocks;
    }
    if (policy.entities) {
      const e = ungroundedEntities(text, srcText, state, allowedEntities);
      if (e.length) bad.unsupported_entities = e;
    }
    const terms = stripTerms(state, predicate);
    const residue = [...residueBigrams(text, terms)].filter(b => !residueBigrams(srcText, terms).has(b));
    if (policy.residue === 'strict' && residue.length) bad.unsupported_bigrams = residue;
    // info 级：改写幅度 + 源文本里没出现过的新字。趋势指标，不判违规（见 core.novelChars）。
    const novel = novelChars(text, srcText);
    if (residue.length || novel.length) {
      const total = residueBigrams(text, terms).size || 1;
      paraphrase_drift.push({ id, layer, drift_ratio: +(residue.length / total).toFixed(3), novel_chars: novel, residue });
    }
    if (Object.keys(bad).length) unsupported_details.push({ id, layer, text, ...bad });
  };

  for (const c of state.claims) {
    const evIds = (c.evidence ?? []).map(e => e.event_id).filter(Boolean);
    checkDerivation(c, evIds);
    for (const e of c.evidence ?? []) {
      const full = eventText(e.event_id);
      if (e.quote && full && !full.includes(e.quote)) {
        quote_fidelity_failures.push({ id: c.id, event_id: e.event_id, quote: e.quote });
      }
    }
    const quotes = (c.evidence ?? []).map(e => e.quote ?? '').filter(Boolean).join(' ');
    // 谓词是封闭词表的结构字段：它的 lexicon（contact_phone → 手机号/新号/号码/电话）
    // 是类型标签而不是具体事实，摘要用其中任一词都不算编造细节。
    checkDetail(c.id, 'claim', c.text, quotes, c.claim_key.predicate,
      keyNames(nameOf(c.claim_key.subject), c.claim_key.object, c.claim_key.predicate,
        ...(PREDICATE_LEXICON[c.claim_key.predicate] ?? [])));
  }

  for (const e of state.episodes) {
    checkDerivation(e, e.source_events ?? []);
    const srcText = (e.source_events ?? []).map(eventText).join(' ');
    for (const pin of e.pin_verbatim ?? []) {
      if (srcText && !srcText.includes(pin)) {
        quote_fidelity_failures.push({ id: e.id, code: 'pin_verbatim_not_substring', quote: pin });
      }
    }
    const participantNames = (e.participants ?? [])
      .map(pid => state.byId.get(pid)?.display_name).filter(Boolean);
    checkDetail(e.id, 'episode', e.gist, srcText, null, participantNames, e.time);
  }

  for (const t of state.tasks) {
    checkDerivation(t, t.source_events ?? []);
    checkDetail(t.id, 'task', `${t.title} ${t.objective}`, (t.source_events ?? []).map(eventText).join(' '), null, [], t.time);
  }

  for (const s of state.stances) {
    const srcText = (s.evidence ?? []).map(id => {
      const r = state.byId.get(id);
      return r?.text ?? r?.gist ?? (r?.evidence ?? []).map(e => e.quote).filter(Boolean).join(' ');
    }).join(' ');
    // topic 是立场的主体行（结构字段），不是被审的自由文本；position 里出现的实体才要求接地。
    const topicNames = state.entityNames.filter(n => String(s.topic ?? '').includes(n));
    checkDetail(s.id, 'stance', `${s.topic} ${s.position}`, srcText, null, keyNames(...topicNames));
  }

  return {
    lineage_violations, quote_fidelity_failures, unsupported_details, stale_derivations, orphan_claims,
    paraphrase_drift,
    stats: {
      claims: state.claims.length, episodes: state.episodes.length, events: state.events.length,
      tasks: state.tasks.length, stances: state.stances.length,
      quote_fidelity: quote_fidelity_failures.length === 0 ? 1 : +(1 - quote_fidelity_failures.length / Math.max(1, state.episodes.length + state.claims.length)).toFixed(3),
      mean_drift_ratio: paraphrase_drift.length
        ? +(paraphrase_drift.reduce((a, b) => a + b.drift_ratio, 0) / paraphrase_drift.length).toFixed(3) : 0,
      mean_novel_chars: paraphrase_drift.length
        ? +(paraphrase_drift.reduce((a, b) => a + (b.novel_chars ?? []).length, 0) / paraphrase_drift.length).toFixed(2) : 0,
      clean: lineage_violations.length === 0 && quote_fidelity_failures.length === 0 &&
        unsupported_details.length === 0 && stale_derivations.length === 0 && orphan_claims.length === 0,
    },
  };
}

// ------------------------------------------------------------------ mood track (§7.4)

export function moodTrack(state) {
  const by = new Map();
  for (const e of state.episodes) {
    const m = day(e.time?.start ?? e.recorded_at).slice(0, 7);
    if (!by.has(m)) by.set(m, []);
    by.get(m).push(e.valence?.score ?? 0);
  }
  return [...by.entries()].sort().map(([month, v]) => ({
    month, n: v.length, mean_valence: +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(3),
  }));
}

// ------------------------------------------------------------------ smoke demo

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(HERE, 'continuity.mjs')) {
  const records = loadStore();
  const state = fold(records);
  const now = '2026-12-13T19:00:00+08:00';
  console.log(`fold: ${state.recordCount} records → ${state.claims.length} claims, ${state.episodes.length} episodes, ${state.events.length} events, asOfRev ${state.asOfRev}`);
  console.log(`true-at ${day(now)}: ${claimsTrueAt(state, now).map(c => c.id).join(' ')}`);
  console.log(`true-at 2026-08-01: ${claimsTrueAt(state, '2026-08-01').map(c => c.id).join(' ')}`);
  console.log(`true-at 2026-10-01 (incl. retracted): ${claimsTrueAt(state, '2026-10-01', { includeRetracted: true }).map(c => c.id).join(' ')}`);
  console.log('conflicts now:', JSON.stringify(detectConflicts(state, now).map(g => [g.type, g.claims.map(c => c.id)])));
  console.log('persona@v7:', canonical(renderPersona(state, 7)).slice(0, 200));
  console.log('persona@v6 == v5?', canonical(renderPersona(state, 6)) === canonical(renderPersona(state, 5)));
  console.log('audit:', JSON.stringify(audit(state).stats));
  const ctx = compileContext('他不是不吃香菜吗', state, { now, budget: 900 });
  console.log(`context: ${ctx.usedTokens}/${ctx.budget} tok, S0=${ctx.s0Tokens}, ${ctx.candidates} candidates`);
  for (const b of ctx.blocks) console.log(`  [${b.tier}/${b.rung ?? '-'}] ${b.label} (${b.tokens}t) ${b.text.replace(/\n/g, ' ⏎ ').slice(0, 90)}`);
  console.log('rev chain:', JSON.stringify(verifyChain(records)));
  console.log('state hash:', stateHash(state).slice(0, 24), '| rollback(30):', stateHash(rollback(records, 30)).slice(0, 24));
}
