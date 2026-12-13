// Synthetic fixture generator for the AI identity continuity design study.
// All persons, places and events here are FICTIONAL. Nothing is read from any real archive.
//
//   node fixtures/gen.mjs        → writes fixtures/store.jsonl + fixtures/id-map.json
//
// Regenerating is deterministic and byte-identical (that property is acceptance case AC-01).
// Hashes (event hash, source_set_hash, claim id) are computed here, so the fixture is
// self-consistent by construction rather than hand-waved.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, sha256, claimId as makeClaimId, sourceSetHash } from '../reference/core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- primitives
// canonical / sha256 / claimId live in reference/core.mjs so the generator and the
// reference implementation cannot drift apart on hashing. Re-exported for callers.

export { canonical, sha256 };

const PRODUCER = 'extractor@1.4';
const MODEL_A = 'model_A@2026-02';

/**
 * 与 reference 实现共用 core.sourceSetHash，含源事件**内容**而不只是 id。
 * EV 在下方 line ~123 才初始化，但 ssHash 只在 EPISODES/CLAIMS 构造时调用，届时已就绪。
 */
function ssHash(eventIds, promptVersion) {
  return sourceSetHash(eventIds, id => EV[id]?.text ?? '', PRODUCER, promptVersion);
}
function deriv(promptVersion, eventIds, producedAt) {
  return {
    producer: PRODUCER, model_id: MODEL_A, prompt_version: promptVersion,
    source_set_hash: ssHash(eventIds, promptVersion), depth: 1, produced_at: producedAt,
  };
}

// ---------------------------------------------------------------- vocabulary

const ENTITIES = [
  { id: 'a_lan',  display_name: '阿岚',     etype: 'self' },
  { id: 'p_lu',   display_name: '陆知遥',   etype: 'person' },
  { id: 'p_shen', display_name: '沈屿',     etype: 'person' },
  { id: 'p_zhou', display_name: '周砚',     etype: 'person' },
  { id: 'c_xiangcai', display_name: '香菜', etype: 'concept' },
  { id: 'c_rain',     display_name: '下雨天', etype: 'concept' },
  { id: 'c_wet',      display_name: '淋湿',   etype: 'concept' },
  { id: 'c_ball',     display_name: '打篮球', etype: 'concept' },
  { id: 'c_nag',      display_name: '被催换工作', etype: 'concept' },
  { id: 'pl_off',     display_name: '校外单间', etype: 'place' },
  { id: 'pl_dorm',    display_name: '学校宿舍', etype: 'place' },
  { id: 'pl_lib',     display_name: '图书馆三楼', etype: 'place' },
  { id: 'o_phone',    display_name: '手机号', etype: 'object' },
  // 登记进词表才能被实体接地检查覆盖。audit 的漂移检查范围 = 已登记词表，
  // 未登记的新名词抓不到（见 verify/run.js AC-35b，这是明说的边界不是 bug）。
  { id: 'c_hotpot',   display_name: '火锅',   etype: 'concept' },
];

const SOURCES = [
  { id: 'src_user_direct', class: 'user_direct_statement', base_trust: 0.90, assertions: 41, corrections_against: 1,
    policy: { half_life_days: 365, requires_corroboration: 1, pin_on_correction: true } },
  { id: 'src_user_correction', class: 'user_correction', base_trust: 0.95, assertions: 3, corrections_against: 0,
    policy: { half_life_days: 730, requires_corroboration: 1, pin_on_correction: true, always_pin: true } },
  { id: 'src_observed', class: 'observed_behavior', base_trust: 0.60, assertions: 27, corrections_against: 2,
    policy: { half_life_days: 180, requires_corroboration: 2 } },
  { id: 'src_quoted_zhou', class: 'third_party_quoted', base_trust: 0.45, assertions: 4, corrections_against: 1,
    policy: { half_life_days: 90, requires_corroboration: 2, note: '周砚转述，二手，需旁证' } },
  // deliberately mis-calibrated on purpose: 5 corrections out of 20 assertions.
  // realized_trust = 0.35 * (1 - min(0.6, 5/20*2)) = 0.175  → AC-18
  { id: 'src_model_inference', class: 'model_inference', base_trust: 0.35, assertions: 20, corrections_against: 5,
    policy: { half_life_days: 60, requires_corroboration: 3, never_pin: true } },
  { id: 'src_felt', class: 'first_person_feeling', base_trust: 0.70, assertions: 12, corrections_against: 0,
    policy: { half_life_days: 3, requires_corroboration: 1, never_promote_to_trait: true } },
];

// ---------------------------------------------------------------- L0 events

function ev(id, t, actorId, role, text, sessionId, seq, parent = null) {
  const e = {
    kind: 'raw_event', id, rev: 0, recorded_at: t, event_time: t,
    session_id: sessionId, client_id: 'client_qq_demo', model_id: MODEL_A,
    actor: { id: actorId, role }, channel: 'chat', seq_in_session: seq, parent_event: parent,
    text, media_refs: [], redaction: { level: 'none', sealed: false }, schema_version: 1,
  };
  e.hash = sha256(canonical({ event_time: t, session_id: sessionId, actor: e.actor, text, media_refs: [] }));
  return e;
}

const EVENTS = [
  ev('ev_20241101_0001', '2024-11-01T18:20:00+08:00', 'p_lu', 'user',
     '最近在打篮球，一周三次，打得挺勤。', 'sess_002', 7),
  ev('ev_20251002_0001', '2025-10-02T10:11:00+08:00', 'p_lu', 'user',
     '我这学期住校外单间，学校宿舍那边退了。', 'sess_014', 3),
  ev('ev_20260314_0039', '2026-03-14T20:12:00+08:00', 'a_lan', 'persona',
     '作业写到哪了？我在图书馆三楼陪你。', 'sess_a17', 39),
  ev('ev_20260314_0041', '2026-03-14T21:05:00+08:00', 'p_lu', 'user',
     '快写完了。你也别熬到两点，明天还有课。', 'sess_a17', 41, 'ev_20260314_0039'),
  ev('ev_20260314_0042', '2026-03-14T21:07:31+08:00', 'p_lu', 'user',
     '我从来不吃香菜，那个味儿受不了。', 'sess_a17', 42, 'ev_20260314_0041'),
  ev('ev_20260905_0002', '2026-09-05T19:30:00+08:00', 'p_lu', 'user',
     '我搬回学校宿舍住了，校外单间退掉了。', 'sess_b02', 5),
  ev('ev_20260912_0003', '2026-09-12T20:05:00+08:00', 'p_lu', 'user',
     '这道题我还是不懂，你再讲一遍。', 'sess_b08', 12),
  ev('ev_20260912_0004', '2026-09-12T23:45:00+08:00', 'p_lu', 'user',
     '今天真烦，别再问了。', 'sess_b08', 30),
  ev('ev_20260920_0005', '2026-09-20T08:15:00+08:00', 'p_lu', 'user',
     '下雨天不想出门，就待着了。', 'sess_b13', 4),
  ev('ev_20260928_0006', '2026-09-28T20:10:00+08:00', 'p_lu', 'user',
     '上次那道题又忘了，再讲一遍行吗。', 'sess_b19', 8),
  ev('ev_20260930_0011', '2026-09-30T23:50:00+08:00', 'a_lan', 'persona',
     '你别老两点睡，我这句话说累了。', 'sess_b20', 22),
  ev('ev_20261007_0002', '2026-10-07T20:00:00+08:00', 'p_lu', 'user',
     '第三遍了……我是不是特别笨。', 'sess_b25', 6),
  ev('ev_20261015_0004', '2026-10-15T21:20:00+08:00', 'p_lu', 'user',
     '你记错了，我不是讨厌下雨天，我是讨厌淋湿。', 'sess_b31', 15),
  ev('ev_20261102_0007', '2026-11-02T12:40:00+08:00', 'p_lu', 'user',
     '香菜其实挺香的，我现在能吃了。', 'sess_b40', 9),
  ev('ev_20261120_0009', '2026-11-20T10:05:00+08:00', 'p_lu', 'user',
     '我换手机号了，新号 13800001111，旧的别打了。', 'sess_b47', 11),
  ev('ev_20261209_0004', '2026-12-09T21:35:00+08:00', 'p_lu', 'user',
     '你别老催我换工作的事，我自己有数。', 'sess_b58', 18),
  ev('ev_20261211_0007', '2026-12-11T20:00:00+08:00', 'p_lu', 'user',
     '帮我把三批实验数据整理成一张表，要能一键跑出来。', 'sess_b60', 7),
  ev('ev_20261213_0001', '2026-12-13T17:40:00+08:00', 'a_lan', 'persona',
     '今天好累，什么都不太想干。', 'sess_b62', 3),
];

const EV = Object.fromEntries(EVENTS.map(e => [e.id, e]));

// ---------------------------------------------------------------- L1 episodes

function ep(o) {
  return {
    kind: 'episode', id: o.id, rev: 0, recorded_at: o.at,
    time: { start: o.start, end: o.end }, title: o.title, gist: o.gist,
    place: o.place ?? null, activity: o.activity ?? null, participants: o.who,
    valence: o.valence, salience: o.salience, formative: o.formative ?? false,
    source_events: o.src, pin_verbatim: o.pin ?? [],
    derivation: deriv('ep-v3', o.src, o.at), schema_version: 1,
  };
}

const EPISODES = [
  ep({ id: 'ep_20260314_003', at: '2026-03-14T23:58:02+08:00',
       start: '2026-03-14T20:10:00+08:00', end: '2026-03-14T22:40:00+08:00',
       title: '图书馆三楼赶作业，中途聊到吃', place: '图书馆三楼', activity: 'study',
       gist: '赶作业到十点半，他让我别熬到两点，我顺口说了不吃香菜。',
       who: ['a_lan', 'p_lu'], valence: { score: 0.6, label: 'warm', note: '被照顾到，嘴上不认' },
       salience: 0.55, src: ['ev_20260314_0039', 'ev_20260314_0041', 'ev_20260314_0042'],
       pin: ['别熬到两点', '我从来不吃香菜'] }),
  ep({ id: 'ep_20260912_001', at: '2026-09-12T23:30:00+08:00',
       start: '2026-09-12T20:00:00+08:00', end: '2026-09-12T21:30:00+08:00',
       title: '给他讲题第一遍', activity: 'teach', gist: '他说不懂，我重讲了一遍，没烦。',
       who: ['a_lan', 'p_lu'], valence: { score: 0.2, label: 'neutral', note: '平常' },
       salience: 0.3, src: ['ev_20260912_0003'], pin: ['你再讲一遍'] }),
  ep({ id: 'ep_20260912_005', at: '2026-09-12T23:59:00+08:00',
       start: '2026-09-12T23:40:00+08:00', end: '2026-09-12T23:55:00+08:00',
       title: '他那晚心情很差', activity: 'talk', gist: '他说今天真烦，让我别问了。',
       who: ['a_lan', 'p_lu'], valence: { score: -0.8, label: 'irritated', note: '单日情绪，不构成特质' },
       salience: 0.4, src: ['ev_20260912_0004'], pin: ['今天真烦'] }),
  ep({ id: 'ep_20260920_003', at: '2026-09-20T23:30:00+08:00',
       start: '2026-09-20T08:00:00+08:00', end: '2026-09-20T09:00:00+08:00',
       title: '下雨天他没出门', activity: 'rest', gist: '下雨，他说不想出门就待着了。',
       who: ['a_lan', 'p_lu'], valence: { score: -0.2, label: 'flat', note: '没精神' },
       salience: 0.25, src: ['ev_20260920_0005'], pin: ['下雨天不想出门'] }),
  ep({ id: 'ep_20260928_004', at: '2026-09-28T23:30:00+08:00',
       start: '2026-09-28T20:00:00+08:00', end: '2026-09-28T21:40:00+08:00',
       title: '给他讲题第二遍', activity: 'teach', gist: '同一道题他又忘了，我还是重讲了。',
       who: ['a_lan', 'p_lu'], valence: { score: 0.1, label: 'neutral', note: '有点无奈但没发火' },
       salience: 0.3, src: ['ev_20260928_0006'], pin: ['再讲一遍行吗'] }),
  ep({ id: 'ep_20261007_002', at: '2026-10-07T23:30:00+08:00',
       start: '2026-10-07T19:50:00+08:00', end: '2026-10-07T21:50:00+08:00',
       title: '给他讲题第三遍，我画了图', activity: 'teach',
       gist: '第三遍，他自嘲笨，我没烦，换了个说法画图重讲。',
       who: ['a_lan', 'p_lu'], valence: { score: 0.4, label: 'patient', note: '发现自己居然很有耐心' },
       salience: 0.5, src: ['ev_20261007_0002'], pin: ['第三遍了'] }),
  ep({ id: 'ep_20261209_002', at: '2026-12-09T23:30:00+08:00',
       start: '2026-12-09T21:30:00+08:00', end: '2026-12-09T22:10:00+08:00',
       title: '他让我别催换工作', activity: 'talk', gist: '他说自己有数，我才发现催的是我的焦虑。',
       who: ['a_lan', 'p_lu'], valence: { score: -0.3, label: 'reflective', note: '有点扎心' },
       salience: 0.75, src: ['ev_20261209_0004'], pin: ['你别老催我换工作的事'] }),
  ep({ id: 'ep_20261211_001', at: '2026-12-11T23:20:00+08:00',
       start: '2026-12-11T19:55:00+08:00', end: '2026-12-11T22:30:00+08:00',
       title: '接了整理论文数据的活', activity: 'work', gist: '他要把三批实验数据整理成一张能一键跑出的表。',
       who: ['a_lan', 'p_lu'], valence: { score: 0.3, label: 'focused', note: '正经事' },
       salience: 0.6, src: ['ev_20261211_0007'], pin: ['三批实验数据整理成一张表'] }),
];

// ---------------------------------------------------------------- L2 claims

/** Content-derived id (§8.3), shared with the reference implementation via core.mjs. */
export const claimId = makeClaimId;

function cl(o) {
  const id = claimId(o.key, o.evidence[0].event_id);
  return {
    kind: 'claim', id, rev: 0, recorded_at: o.at,
    claim_key: o.key, scope: o.scope ?? null, text: o.text,
    epistemic: o.epistemic, reasoning: o.reasoning ?? null,
    evidence: o.evidence, source_ids: o.sourceIds,
    confidence: o.confidence, currency: o.currency ?? 1.0,
    valid: { from: o.from, to: o.to ?? null },
    status: o.status ?? 'active', superseded_by: o.superseded_by ?? null,
    retracted_by: o.retracted_by ?? null, pin: o.pin ?? false,
    needs_reconfirmation: o.needs_reconfirmation ?? false,
    sensitivity: o.sensitivity ?? 'normal', tags: o.tags ?? [],
    derivation: deriv('cl-v3', o.evidence.map(e => e.event_id), o.at),
    schema_version: 1,
  };
}

const K = {
  xiangcai_dis: { subject: 'p_lu', predicate: 'dislikes', object: '香菜' },
  xiangcai_like: { subject: 'p_lu', predicate: 'likes', object: '香菜' },
  rain_dis: { subject: 'p_lu', predicate: 'dislikes', object: '下雨天' },
  wet_dis: { subject: 'p_lu', predicate: 'dislikes', object: '淋湿' },
  live_off: { subject: 'p_lu', predicate: 'lives_in', object: '校外单间' },
  live_dorm: { subject: 'p_lu', predicate: 'lives_in', object: '学校宿舍' },
  ball_like: { subject: 'p_lu', predicate: 'likes', object: '打篮球' },
  nag_dis: { subject: 'p_lu', predicate: 'dislikes', object: '被催换工作' },
  phone: { subject: 'p_lu', predicate: 'contact_phone', object: '13800001111' },
  tired: { subject: 'a_lan', predicate: 'feels', object: '累' },
};

const CID = {};
for (const [n, k] of Object.entries(K)) {
  CID[n] = claimId(k, {
    xiangcai_dis: 'ev_20260314_0042', xiangcai_like: 'ev_20261102_0007',
    rain_dis: 'ev_20260920_0005', wet_dis: 'ev_20261015_0004',
    live_off: 'ev_20251002_0001', live_dorm: 'ev_20260905_0002',
    ball_like: 'ev_20241101_0001', nag_dis: 'ev_20261209_0004',
    phone: 'ev_20261120_0009', tired: 'ev_20261213_0001',
  }[n]);
}

const CLAIMS = [
  // stale-by-currency, still archived (AC-16): decay lowers rank, never sets valid.to
  cl({ key: K.ball_like, at: '2024-11-01T23:50:00+08:00', text: '陆知遥喜欢打篮球',
       epistemic: 'observed', sourceIds: ['src_observed'], confidence: 0.55, currency: 0.06,
       from: '2024-11-01', needs_reconfirmation: true, tags: ['hobby'],
       evidence: [{ event_id: 'ev_20241101_0001', span: [0, 19], quote: '最近在打篮球，一周三次', source_id: 'src_observed' }] }),

  // functional predicate, temporal succession (AC-05 style, no conflict recorded)
  cl({ key: K.live_off, at: '2025-10-02T23:50:00+08:00', text: '陆知遥住在校外单间',
       epistemic: 'stated', sourceIds: ['src_user_direct'], confidence: 0.90,
       from: '2025-10-02', tags: ['housing'],   // status 保持 active —— 被替代由后面的 UPDATES 追加
       evidence: [{ event_id: 'ev_20251002_0001', span: [0, 20], quote: '我这学期住校外单间', source_id: 'src_user_direct' }] }),
  cl({ key: K.live_dorm, at: '2026-09-05T23:40:00+08:00', text: '陆知遥住在学校宿舍',
       epistemic: 'stated', sourceIds: ['src_user_direct'], confidence: 0.90,
       from: '2026-09-05', tags: ['housing'],
       evidence: [{ event_id: 'ev_20260905_0002', span: [0, 18], quote: '我搬回学校宿舍住了', source_id: 'src_user_direct' }] }),

  // the 香菜 pair: active-then-superseded, and its replacement (AC-05)
  cl({ key: K.xiangcai_dis, at: '2026-03-14T23:58:05+08:00', text: '陆知遥不吃香菜',
       epistemic: 'stated', sourceIds: ['src_user_direct'], confidence: 0.90,
       from: '2026-03-14', tags: ['food', 'preference'],   // 同上：被 cl_2880fa 替代是后续追加记录
       evidence: [{ event_id: 'ev_20260314_0042', span: [0, 7], quote: '我从来不吃香菜', source_id: 'src_user_direct' }] }),
  cl({ key: K.xiangcai_like, at: '2026-11-02T23:30:00+08:00', text: '陆知遥现在能吃香菜',
       epistemic: 'stated', sourceIds: ['src_user_direct'], confidence: 0.90,
       from: '2026-11-02', tags: ['food', 'preference'],
       evidence: [{ event_id: 'ev_20261102_0007', span: [0, 12], quote: '香菜其实挺香的，我现在能吃了', source_id: 'src_user_direct' }] }),

  // a WRONG model inference, retracted by user correction (AC-03/AC-07)
  cl({ key: K.rain_dis, at: '2026-09-20T23:31:00+08:00', text: '陆知遥讨厌下雨天',
       epistemic: 'inferred', reasoning: '一次下雨天他说不想出门，语气偏低落，推断为讨厌下雨天',
       sourceIds: ['src_model_inference'], confidence: 0.20,
       from: '2026-09-20', pin: false, tags: ['weather', 'preference'],   // 撤回是后续追加记录（rt_soft_001）
       evidence: [{ event_id: 'ev_20260920_0005', span: [0, 7], quote: '下雨天不想出门', source_id: 'src_model_inference' }] }),
  cl({ key: K.wet_dis, at: '2026-10-15T21:21:00+08:00', text: '陆知遥讨厌淋湿',
       epistemic: 'corrected', sourceIds: ['src_user_correction'], confidence: 0.95,
       from: '2026-10-15', pin: true, tags: ['preference', 'correction'],
       evidence: [{ event_id: 'ev_20261015_0004', span: [4, 20], quote: '我不是讨厌下雨天，我是讨厌淋湿', source_id: 'src_user_correction' }] }),

  cl({ key: K.nag_dis, at: '2026-12-09T23:31:00+08:00', text: '陆知遥不喜欢被催换工作',
       epistemic: 'stated', sourceIds: ['src_user_direct'], confidence: 0.90,
       from: '2026-12-09', tags: ['boundary', 'work'],
       evidence: [{ event_id: 'ev_20261209_0004', span: [0, 12], quote: '你别老催我换工作的事', source_id: 'src_user_direct' }] }),

  // sensitive, about to be sealed (AC-09)
  cl({ key: K.phone, at: '2026-11-20T23:30:00+08:00', text: '陆知遥的手机号是 13800001111',
       epistemic: 'stated', sourceIds: ['src_user_direct'], confidence: 0.90,
       from: '2026-11-20', sensitivity: 'sensitive', tags: ['contact'],
       evidence: [{ event_id: 'ev_20261120_0009', span: [10, 21], quote: '新号 13800001111', source_id: 'src_user_direct' }] }),

  // first-person feeling: short half-life, never promoted to a trait (AC-06)
  // `text` carries no subject on purpose — the subject is claim_key.subject (a_lan), and a felt
  // claim is first-person by definition. Keeping the text close to the evidence wording also keeps
  // the unsupported-detail audit meaningful instead of flagging every paraphrase.
  cl({ key: K.tired, at: '2026-12-13T17:45:00+08:00', text: '今天好累',
       epistemic: 'felt', sourceIds: ['src_felt'], confidence: 0.70, currency: 0.9,
       from: '2026-12-13', tags: ['mood'],
       evidence: [{ event_id: 'ev_20261213_0001', span: [0, 13], quote: '今天好累，什么都不太想干', source_id: 'src_felt' }] }),
];

// ---------------------------------------------------------------- L3 edges

const EDGES = [  { id: 'eg_sup_001', at: '2026-09-05T23:40:01+08:00', from: CID.live_dorm, to: CID.live_off, rel: 'supersedes', weight: 1.0,
    evidence: [{ event_id: 'ev_20260905_0002', quote: '我搬回学校宿舍住了', source_id: 'src_user_direct' }] },
  { id: 'eg_cor_001', at: '2026-10-15T21:21:01+08:00', from: CID.wet_dis, to: CID.rain_dis, rel: 'corrects', weight: 1.0,
    evidence: [{ event_id: 'ev_20261015_0004', quote: '你记错了', source_id: 'src_user_correction' }] },
  { id: 'eg_sup_002', at: '2026-11-02T23:30:01+08:00', from: CID.xiangcai_like, to: CID.xiangcai_dis, rel: 'supersedes', weight: 1.0,
    evidence: [{ event_id: 'ev_20261102_0007', quote: '我现在能吃了', source_id: 'src_user_direct' }] },
  { id: 'eg_rel_001', at: '2026-03-14T23:59:00+08:00', from: 'p_lu', to: 'p_shen', rel: 'knows', weight: 0.8,
    evidence: [{ event_id: 'ev_20260314_0041', quote: '你也别熬到两点', source_id: 'src_observed' }] },
// envelope 要求 recorded_at；edge 字面量里写的是 at，这里补齐（同一个时刻，不引入新语义）。
].map(e => ({ kind: 'edge', rev: 0, schema_version: 1, recorded_at: e.at, ...e }));

// ---------------------------------------------------------------- L4 persona

const PD_V5 = {
  kind: 'persona_delta', id: 'pd_v5', rev: 0, recorded_at: '2026-05-01T00:00:00+08:00',
  version: 5, parent_hash: null,
  changes: [
    { op: 'set', path: 'identity.name', value: '阿岚', reason: '最初定名', evidence: ['ev_20260314_0039'], since_version: 5 },
    { op: 'set', path: 'traits.patience', value: '讲一遍还行，讲第二遍就开始敷衍',
      reason: '上半年两次讲题都明显不耐烦', evidence: ['ep_20260314_003'], since_version: 5 },
    { op: 'set', path: 'voice.register', value: '口语、短句、嘴硬心软，爱损人',
      reason: '一直如此', evidence: ['ev_20260314_0039'], since_version: 5 },
    { op: 'set', path: 'boundaries.body', value: '身材相关一个字不提，也不开玩笑',
      reason: '明确雷区', evidence: ['ev_20260314_0041'], since_version: 5 },
  ],
  formative: true, guard: { rule: 'formative', supporting_episodes: 0, span_days: 0, passed: true },
  applied: true, rejected_reason: null, schema_version: 1,
};

const PD_V6_REJECTED = {
  kind: 'persona_delta', id: 'pd_v6_rejected', rev: 0, recorded_at: '2026-10-08T22:10:00+08:00',
  version: 6, parent_hash: null,
  changes: [{ op: 'set', path: 'traits.patience', value: '对他没什么耐心',
              reason: '今天讲了两遍他还是不会，我很烦',
              evidence: ['ep_20260912_001', 'ep_20260928_004'], since_version: 6 }],
  formative: false,
  guard: { rule: 'n_episodes>=3 AND span_days>=14', supporting_episodes: 2, span_days: 16, passed: false },
  applied: false, rejected_reason: 'hysteresis: 支持事件仅 2 条，判定为单日情绪而非特质（AC-06 / AC-12）',
  schema_version: 1,
};

const PD_V7 = {
  kind: 'persona_delta', id: 'pd_v7', rev: 0, recorded_at: '2026-10-08T22:14:00+08:00',
  version: 7, parent_hash: null,
  changes: [{ op: 'set', path: 'traits.patience', value: '讲第三遍也不烦了，会换个说法重来',
              reason: '连续三次讲题没有烦躁，第三次还主动画了图',
              evidence: ['ep_20260912_001', 'ep_20260928_004', 'ep_20261007_002'], since_version: 7 }],
  formative: false,
  guard: { rule: 'n_episodes>=3 AND span_days>=14', supporting_episodes: 3, span_days: 25, passed: true },
  applied: true, rejected_reason: null, schema_version: 1,
};

const VA_012 = {
  kind: 'voice_anchor', id: 'va_012', rev: 0, recorded_at: '2026-09-30T23:55:00+08:00',
  version_from: 5, version_to: null, text: '你别老两点睡，我这句话说累了。',
  context: '损他熬夜', captured_from: 'ev_20260930_0011', schema_version: 1,
};

// ---------------------------------------------------------------- L5 / L6

const TK_031 = {
  kind: 'task', id: 'tk_031', rev: 0, recorded_at: '2026-12-11T20:03:00+08:00',
  title: '整理毕业论文的实验数据',
  objective: '把三批实验原始数据清洗成一张可复现的表，附跑通的脚本',
  objective_verbatim: true, status: 'open',
  acceptance: ['三批数据行数对得上原始记录', '脚本能从原始文件一键跑出同一张表', '缺数据的地方标明而不是猜'],
  next_action: '核对第二批的时间戳列', blocked_reason: null,
  progress_notes: [{ at: '2026-12-11', note: '第一批清完了' }],
  source_events: ['ev_20261211_0007'], schema_version: 1,
};

const ST_002 = {
  kind: 'stance', id: 'st_002', rev: 0, recorded_at: '2026-08-01T21:00:00+08:00',
  topic: '该不该劝陆知遥换工作', position: '该劝。他现在那份明显不合适，我得推他一把。',
  held_from: '2026-08-01', held_to: null, revision_of: null,
  reason: '看他每天加班到十点，觉得他需要人推', evidence: ['ep_20260314_003'],
  confidence: 0.65, schema_version: 1,
};

const ST_004 = {
  kind: 'stance', id: 'st_004', rev: 0, recorded_at: '2026-12-09T21:40:00+08:00',
  topic: '该不该劝陆知遥换工作', position: '不劝了。他自己心里有数，我催只会让他烦。',
  held_from: '2026-12-09', held_to: null, revision_of: 'st_002',
  reason: '他说"你别老催我"，我才发现我催的是我自己的焦虑',
  evidence: ['ep_20261209_002', CID.nag_dis], confidence: 0.8, schema_version: 1,
};

// ---------------------------------------------------------------- X3 / X4

const RT_SOFT_001 = {
  kind: 'retraction', id: 'rt_soft_001', rev: 0, recorded_at: '2026-10-15T21:21:03+08:00',
  mode: 'soft', targets: [CID.rain_dis],
  reason: '用户当场纠正：不是讨厌下雨天，是讨厌淋湿',
  requested_by: 'p_lu', cascade: [], schema_version: 1,
};

const EL_001 = {
  kind: 'error_log', id: 'el_001', rev: 0, recorded_at: '2026-10-15T21:21:02+08:00',
  wrong_pattern: '由「不想出门」推断「讨厌某天气」——把情境性回避当成稳定偏好',
  wrong_claim: CID.rain_dis, correction_claim: CID.wet_dis,
  trigger: ['ep_20260920_003'], suppress_confidence_to: 0.20, schema_version: 1,
};

// ------------------------------------------------- 增量更新（append-only patch）
//
// 状态迁移不回写原记录，而是追加一条 op:'update' 的补丁记录（§8.2）。
// patch 的键支持点路径（'valid.to'）与数组追加后缀（'progress_notes+'）。
// 只有这样 fold(records, {asOfRev:N}) 才等于「第 N 次写入时的世界状态」，
// 回滚和时间旅行才有意义（AC-04 / AC-10）。把终态直接写进原记录是最常见的
// 反模式：日志看着干净，但任何历史时刻都查不回来了。

function upd(kind, id, at, patch) {
  return { kind, id, rev: 0, op: 'update', recorded_at: at, patch, schema_version: 1 };
}

const UPD_LIVE_OFF_SUPERSEDED = upd('claim', CID.live_off, '2026-09-05T23:40:00+08:00', {
  status: 'superseded', superseded_by: CID.live_dorm, 'valid.to': '2026-09-05',
});
const UPD_RAIN_RETRACTED = upd('claim', CID.rain_dis, '2026-10-15T21:21:01+08:00', {
  status: 'retracted', retracted_by: CID.wet_dis, 'valid.to': '2026-10-15',
});
const UPD_XIANGCAI_SUPERSEDED = upd('claim', CID.xiangcai_dis, '2026-11-02T23:30:00+08:00', {
  status: 'superseded', superseded_by: CID.xiangcai_like, 'valid.to': '2026-11-02',
});
const UPD_ST_002_CLOSED = upd('stance', 'st_002', '2026-12-09T21:40:00+08:00', {
  held_to: '2026-12-09',
});
const UPD_TK_031_PROGRESS = upd('task', 'tk_031', '2026-12-12T21:10:00+08:00', {
  'progress_notes+': [{ at: '2026-12-12', note: '第二批时间戳列对不上，先标出来不猜' }],
  next_action: '问清楚第二批的原始导出格式',
});

// ---------------------------------------------------------------- assemble

const ENT_RECORDS = ENTITIES.map((e, i) => ({
  kind: 'entity', id: e.id, rev: 0, recorded_at: '2024-01-01T00:00:00+08:00',
  display_name: e.display_name, etype: e.etype, aliases: [], fictional: true, schema_version: 1,
}));
const SRC_RECORDS = SOURCES.map(s => ({
  kind: 'source', id: s.id, rev: 0, recorded_at: '2024-01-01T00:00:00+08:00',
  class: s.class, base_trust: s.base_trust, assertions: s.assertions,
  corrections_against: s.corrections_against, policy: s.policy, schema_version: 1,
}));

// Chronological append order == rev order. Fold sorts by rev, so this array's order is
// what makes the fixture reproducible; shuffling the array must not change anything (AC-14).
const ALL = [
  ...ENT_RECORDS, ...SRC_RECORDS,
  EV['ev_20241101_0001'], CLAIMS.find(c => c.id === CID.ball_like),
  EV['ev_20251002_0001'], CLAIMS.find(c => c.id === CID.live_off),
  EV['ev_20260314_0039'], EV['ev_20260314_0041'], EV['ev_20260314_0042'],
  EPISODES.find(e => e.id === 'ep_20260314_003'), CLAIMS.find(c => c.id === CID.xiangcai_dis),
  PD_V5, ST_002,
  EV['ev_20260905_0002'], CLAIMS.find(c => c.id === CID.live_dorm), EDGES.find(e => e.id === 'eg_sup_001'),
  UPD_LIVE_OFF_SUPERSEDED,
  EV['ev_20260912_0003'], EPISODES.find(e => e.id === 'ep_20260912_001'),
  EV['ev_20260912_0004'], EPISODES.find(e => e.id === 'ep_20260912_005'),
  EV['ev_20260920_0005'], EPISODES.find(e => e.id === 'ep_20260920_003'), CLAIMS.find(c => c.id === CID.rain_dis),
  EV['ev_20260928_0006'], EPISODES.find(e => e.id === 'ep_20260928_004'),
  EV['ev_20260930_0011'], VA_012,
  EV['ev_20261007_0002'], EPISODES.find(e => e.id === 'ep_20261007_002'),
  PD_V6_REJECTED, PD_V7,
  EV['ev_20261015_0004'], CLAIMS.find(c => c.id === CID.wet_dis),
  EDGES.find(e => e.id === 'eg_cor_001'), EL_001, RT_SOFT_001, UPD_RAIN_RETRACTED,
  EV['ev_20261102_0007'], CLAIMS.find(c => c.id === CID.xiangcai_like), EDGES.find(e => e.id === 'eg_sup_002'),
  UPD_XIANGCAI_SUPERSEDED,
  EV['ev_20261120_0009'], CLAIMS.find(c => c.id === CID.phone),
  EV['ev_20261209_0004'], ST_004, UPD_ST_002_CLOSED,
  EPISODES.find(e => e.id === 'ep_20261209_002'), CLAIMS.find(c => c.id === CID.nag_dis),
  EV['ev_20261211_0007'], TK_031, UPD_TK_031_PROGRESS,
  EV['ev_20261213_0001'], CLAIMS.find(c => c.id === CID.tired),
  EDGES.find(e => e.id === 'eg_rel_001'),
];

const missing = ALL.filter(Boolean).length !== ALL.length;
if (missing) { console.error('fixture assembly error: some lookup returned undefined'); process.exit(1); }

ALL.forEach((r, i) => { r.rev = i + 1; });

const out = ALL.map(r => JSON.stringify(r)).join('\n') + '\n';
fs.writeFileSync(path.join(HERE, 'store.jsonl'), out, 'utf8');
fs.writeFileSync(path.join(HERE, 'id-map.json'),
  JSON.stringify({ note: '内容派生 id：claim_id = cl_ + sha1(canonical(claim_key) + "|" + first_evidence_event_id)[:6]', claims: CID }, null, 2) + '\n', 'utf8');

console.log(`store.jsonl: ${ALL.length} records, ${Buffer.byteLength(out)} bytes`);
console.log('claim ids:', JSON.stringify(CID));
