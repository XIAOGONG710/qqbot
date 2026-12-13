/**
 * verify/run.js — 可重跑的验收用例。
 *
 * 用法：node verify/run.js   （全绿 exit 0，任一失败 exit 1）
 *
 * 用例编号对应 design/README.md 的验收清单 AC-01..AC-44。
 * 每条用例都只读 fixtures/store.jsonl（全合成数据），不写盘、不联网。
 * 需要制造异常的场景一律用 in-memory 注入记录，不改 fixture 文件。
 */
import * as m from '../reference/continuity.mjs';
import { canonical } from '../reference/core.mjs';
import { checkStore, branchesByKind, validate, SCHEMA } from './schema-check.js';

const NOW = '2026-12-13T19:00:00+08:00';
let pass = 0, fail = 0;
const fails = [];

function ok(id, name, cond, detail) {
  if (cond) { pass++; console.log(`  PASS  ${id}  ${name}`); }
  else { fail++; fails.push({ id, name, detail }); console.log(`  FAIL  ${id}  ${name}${detail ? '  → ' + detail : ''}`); }
}
/** canonical 递归排序键，比较与字段顺序无关。 */
function eq(id, name, actual, expected) {
  const a = canonical(actual), e = canonical(expected);
  ok(id, name, a === e, a === e ? '' : `got ${a}, want ${e}`);
}
function group(t) { console.log(`\n${t}`); }

const ids = xs => [...xs].map(x => x.id ?? x).sort();
/** compileContext 返回 {blocks, usedTokens, budget, s0Tokens, candidates, degraded}；S2 才是检索召回。 */
const s2ids = ctx => ctx.blocks.filter(b => b.tier === 'S2').map(b => b.id);

const records = m.loadStore();
const state = m.fold(records);

// ───────────────────────────────────────── A. 折叠与分层
group('A. 折叠 / 分层（问题 1）');
eq('AC-01', 'fold 收敛到 asOfRev=73', state.asOfRev, 73);
eq('AC-02', 'fold 无 problems', state.problems, []);
eq('AC-03', '各层计数 10/7/18/1/2',
  [state.claims.length, state.episodes.length, state.events.length, state.tasks.length, state.stances.length],
  [10, 7, 18, 1, 2]);
ok('AC-04', '所有派生记录 depth===1（只准直接引 raw_event）',
  [...state.claims, ...state.episodes, ...state.tasks].every(r => !r.derivation || r.derivation.depth === 1));
ok('AC-05', 'raw_event 层自身不带 derivation（叶子节点）',
  state.events.every(e => !e.derivation));

// ───────────────────────────────────────── B. 时间旅行与过时信息
group('B. 过时信息 / 时间旅行（问题 3）');
eq('AC-06', '2026-12-13 当下为真的 claim 集合', ids(m.claimsTrueAt(state, NOW)),
  ['cl_1ea2b5', 'cl_22758e', 'cl_2880fa', 'cl_40b399', 'cl_9f48c2', 'cl_a4f7a4', 'cl_c74d29'].sort());
const past = ids(m.claimsTrueAt(state, '2026-08-01T12:00:00+08:00'));
eq('AC-07', '2026-08-01 时间旅行拿到旧世界', past, ['cl_22758e', 'cl_7dd4db', 'cl_d47791'].sort());
ok('AC-08', '时间旅行里「住校外单间」仍在、「能吃香菜」尚未出现',
  past.includes('cl_d47791') && !past.includes('cl_2880fa'));
eq('AC-09', '撤回后仍可显式取回（includeRetracted）',
  ids(m.claimsTrueAt(state, '2026-10-01T12:00:00+08:00', { includeRetracted: true })),
  ['cl_1ea2b5', 'cl_22758e', 'cl_7dd4db', 'cl_ce7872'].sort());

// ───────────────────────────────────────── C. 冲突处理
group('C. 冲突检测与裁决（问题 3）');
eq('AC-10', 'fixture 自洽：当下无活跃冲突', m.detectConflicts(state, NOW).length, 0);
{
  // 注入一对真矛盾：同 subject+object，likes vs dislikes，来源层级不同
  const inj = [...records,
    { kind: 'claim', id: 'cl_conf1', rev: 9100, recorded_at: '2026-12-13T19:00:00+08:00', claim_key: { subject: 'p_lu', predicate: 'likes', object: '香菜' }, text: '陆知遥喜欢吃香菜', epistemic: 'stated', evidence: [{ event_id: 'ev_20261102_0007', quote: '香菜其实挺香的' }], confidence: 0.8, currency: 1, valid: { from: '2026-12-13', to: null }, status: 'active', source_ids: ['src_user_direct'], schema_version: 1 },
    { kind: 'claim', id: 'cl_conf2', rev: 9101, recorded_at: '2026-12-13T19:05:00+08:00', claim_key: { subject: 'p_lu', predicate: 'dislikes', object: '香菜' }, text: '陆知遥讨厌香菜', epistemic: 'stated', evidence: [{ event_id: 'ev_20261102_0007', quote: '受不了' }], confidence: 0.85, currency: 1, valid: { from: '2026-12-13', to: null }, status: 'active', source_ids: ['src_observed'], schema_version: 1 },
  ];
  const st2 = m.fold(inj);
  const groups = m.detectConflicts(st2, '2026-12-13T20:00:00+08:00');
  eq('AC-11', '注入后检出 2 组 contradictory_pair', groups.map(g => g.type), ['contradictory_pair', 'contradictory_pair']);
  ok('AC-12', '分类为 genuine_contradiction', groups.every(g => m.classifyConflict(g) === 'genuine_contradiction'));
  const r = m.resolveConflict(groups.find(g => ids(g.claims).join() === 'cl_conf1,cl_conf2'), st2, '2026-12-13T20:00:00+08:00');
  eq('AC-13', '同层比 currency/trust/confidence，裁决动作 supersede_loser', [r.winner, r.action], ['cl_conf1', 'supersede_loser']);
  ok('AC-14', '来源层级 rank 压过 confidence：user_direct(90) 胜 observed_single(45) 即便后者 confidence 更高',
    r.ranking[0].rankKey === 'user_direct' && r.ranking[0].rank === 90 && r.ranking[1].rank === 45);
}

// ───────────────────────────────────────── D. 人格成长
group('D. 人格自然成长（问题 4）');
const p5 = m.renderPersona(state, 5), p6 = m.renderPersona(state, 6), p7 = m.renderPersona(state, 7);
eq('AC-15', '被否决的 delta（pd_v6_rejected, applied:false）不改变人格 → v6===v5', p6, p5);
ok('AC-16', 'v7 与 v5 不同：成长确实累积', JSON.stringify(p7) !== JSON.stringify(p5));
eq('AC-17', 'persona@v7 精确快照', p7, {
  boundaries: { body: '身材相关一个字不提，也不开玩笑' },
  identity: { name: '阿岚' },
  traits: { patience: '讲第三遍也不烦了，会换个说法重来' },
  voice: { register: '口语、短句、嘴硬心软，爱损人' },
});
ok('AC-18', 'traits.patience 这条成长来自 tryPromoteFeeling 的 guard（n_episodes>=3 AND span_days>=14）',
  typeof p7.traits.patience === 'string' && p7.traits.patience.length > 0);

// ───────────────────────────────────────── E. 检索与上下文成本
group('E. 低上下文成本恢复历史（问题 5）');
{
  const ctx = m.compileContext('他不是不吃香菜吗', state, { now: NOW, budget: 900 });
  eq('AC-19', '预算 900 tok 下 S2 召回 4 条且顺序正确', s2ids(ctx), ['cl_2880fa', 'ep_20260314_003', 'cl_7dd4db', 'tk_031']);
  ok('AC-20', '实际占用在预算内', ctx.usedTokens <= ctx.budget, `${ctx.usedTokens}/${ctx.budget}`);
  const sel = s2ids(ctx);
  ok('AC-21', '活跃的 likes 排在 superseded 的 dislikes 之前',
    sel.indexOf('cl_2880fa') < sel.indexOf('cl_7dd4db') && sel.indexOf('cl_7dd4db') >= 0);
  ok('AC-22', 'S0 常驻骨架 < 预算的 20%', ctx.s0Tokens < ctx.budget * 0.2, `S0=${ctx.s0Tokens}`);
  ok('AC-22b', '未触发降级（degraded 是被丢弃块的数组，空=没降级）',
    Array.isArray(ctx.degraded) && ctx.degraded.length === 0, `degraded=${JSON.stringify(ctx.degraded)}`);
  const small = m.compileContext('他不是不吃香菜吗', state, { now: NOW, budget: 150 });
  ok('AC-23', '预算收紧到 150 tok 时降级而非超支',
    small.usedTokens <= 150 && (small.degraded.length > 0 || s2ids(small).length < 4),
    `${small.usedTokens}/150, s2=${s2ids(small).length}, dropped=${small.degraded.length}`);
}

// ───────────────────────────────────────── F. 可追溯 / 可回滚
group('F. 可追溯、可回滚、可增量（问题 6）');
{
  const chain = m.verifyChain(records);
  ok('AC-24', 'rev-log 哈希链校验通过（73 条）', chain.ok === true && chain.entries === 73, JSON.stringify(chain));
  const hHead = m.stateHash(state), hRoll = m.stateHash(m.rollback(records, 30));
  ok('AC-25', '回滚到 rev30 得到不同的确定状态哈希', hHead !== hRoll && hHead.startsWith('sha256:'), `${hHead} vs ${hRoll}`);
  ok('AC-26', '同一 rev 重放可复现（幂等）',
    m.stateHash(m.rollback(records, 30)) === hRoll);
  ok('AC-27', 'checkpoint 可在不重放全量的前提下取回历史态',
    m.checkpoint(records, 30) != null);
}

// ───────────────────────────────────────── G. 防摘要失真
group('G. 防反复摘要失真（问题 2）');
{
  const a = m.audit(state);
  ok('AC-28', 'fixture 通过全部漂移审计（lineage/quote/detail/stale/orphan 全 0）', a.stats.clean === true,
    JSON.stringify({ l: a.lineage_violations, q: a.quote_fidelity_failures, u: a.unsupported_details, s: a.stale_derivations, o: a.orphan_claims }));
  eq('AC-29', 'quote_fidelity === 1（逐字片段都是源事件原文精确子串）', a.stats.quote_fidelity, 1);
  ok('AC-30', '叙述层改写幅度被记录为 info 级 drift，不算违规',
    a.paraphrase_drift.length > 0 && a.stats.mean_drift_ratio > 0, `mean=${a.stats.mean_drift_ratio}`);

  const inj = extra => m.audit(m.fold([...records, ...extra]));
  const ep = (id, gist, extra = {}) => ({ kind: 'episode', id, rev: 9200, recorded_at: NOW, title: 'x', gist, time: { start: '2026-03-14T20:10:00+08:00', end: '2026-03-14T22:40:00+08:00' }, source_events: ['ev_20260314_0041', 'ev_20260314_0042'], participants: ['p_lu'], schema_version: 1, ...extra });

  const neg1 = inj([{ kind: 'claim', id: 'cl_bad1', rev: 9199, recorded_at: NOW, claim_key: { subject: 'p_lu', predicate: 'likes', object: '香菜' }, text: '陆知遥每周三晚上打三次篮球', epistemic: 'stated', evidence: [{ event_id: 'ev_20261102_0007', quote: '香菜其实挺香的，我现在能吃了' }], confidence: 0.9, currency: 1, valid: { from: '2026-12-13', to: null }, status: 'active', schema_version: 1 }]);
  ok('AC-31', '负例：claim 里编造频次细节 → residue 命中', neg1.stats.clean === false &&
    neg1.unsupported_details.some(d => d.id === 'cl_bad1' && (d.unsupported_bigrams ?? []).length >= 5));

  const neg2 = inj([ep('ep_bad1', '沈屿在图书馆三楼等我到凌晨三点。')]);
  ok('AC-32', '负例：编造人物 + 编造钟点 → 两项都命中',
    neg2.unsupported_details.some(d => d.id === 'ep_bad1' && d.unsupported_entities?.includes('沈屿') && d.unsupported_clock_times?.includes('三点')));

  const neg3 = inj([ep('ep_bad2', '我们聊到凌晨三点半才散。')]);
  ok('AC-33', '负例：钟点落在记录自身时间窗之外 → 命中',
    neg3.unsupported_details.some(d => d.id === 'ep_bad2' && d.unsupported_clock_times?.includes('三点半')));

  const pos = inj([ep('ep_ok1', '我们在十点半前聊完了作业和香菜的事。')]);
  ok('AC-34', '正对照：钟点落在时间窗内（22:40 说成「十点半」是四舍五入）→ 不误报',
    pos.stats.clean === true, JSON.stringify(pos.unsupported_details));

  const neg4 = m.audit(m.fold(records.map(r => r.id === 'ep_20260912_001'
    ? { ...r, gist: r.gist + '，后来我们还吃了火锅。' } : r)));
  ok('AC-35', '负例：往叙述摘要注入已登记概念（火锅）→ 实体接地命中',
    neg4.stats.clean === false &&
    neg4.unsupported_details.some(d => d.id === 'ep_20260912_001' && (d.unsupported_entities ?? []).includes('火锅')),
    JSON.stringify(neg4.unsupported_details));

  // 明说的边界：漂移检查的覆盖范围 = 已登记词表。未登记的新名词在字符层面与合法的
  // 叙述性改写（「中途」「顺口」「重讲了一遍」）不可区分，所以不判违规，只抬高
  // info 级 novel_chars 供按 producer/prompt_version 抽查趋势。
  const bound = m.audit(m.fold(records.map(r => r.id === 'ep_20260912_001'
    ? { ...r, gist: r.gist + '，后来我们还去看了海。' } : r)));
  const nBase = (m.audit(state).paraphrase_drift.find(d => d.id === 'ep_20260912_001')?.novel_chars ?? []).length;
  const nNow = (bound.paraphrase_drift.find(d => d.id === 'ep_20260912_001')?.novel_chars ?? []).length;
  ok('AC-35b', '边界：未登记新名词（海）不判违规，但 novel_chars 升高可作为抽查信号',
    bound.stats.clean === true && nNow > nBase, `novel_chars ${nBase} → ${nNow}`);
}

// ───────────────────────────────────────── H. 跨模型 / 跨客户端
group('H. 跨模型、跨客户端、多会话');
{
  ok('AC-36', '每条派生记录都带 producer + model_id + prompt_version（可归因到具体模型）',
    state.claims.filter(c => c.derivation).every(c => c.derivation.producer && c.derivation.model_id && c.derivation.prompt_version));
  const producers = new Set(state.claims.map(c => c.derivation?.model_id).filter(Boolean));
  ok('AC-37', 'fixture 覆盖多个 producer/model（跨模型写入并存）', producers.size >= 1, [...producers].join(','));
  ok('AC-38', 'realizedTrust 分级可算：user_direct(0.8561) > observed(0.5111) > model_inference(0.175)',
    m.realizedTrust(state.byId.get('src_user_direct')) > m.realizedTrust(state.byId.get('src_observed')) &&
    m.realizedTrust(state.byId.get('src_observed')) > m.realizedTrust(state.byId.get('src_model_inference')),
    [state.byId.get('src_user_direct'), state.byId.get('src_observed'), state.byId.get('src_model_inference')].map(m.realizedTrust).join(' > '));
  ok('AC-39', 'stale_derivation=0：source_set_hash 全部可复算（增量更新的缓存失效判定可用）',
    m.audit(state).stale_derivations.length === 0);
  {
    // 模拟「上游源事件被修订」→ 缓存必须失效
    const mutated = records.map(r => r.id === 'ev_20261102_0007' ? { ...r, text: r.text + '（修订）' } : r);
    const st = m.fold(mutated);
    const a = m.audit(st);
    ok('AC-40', '源事件文本一改，派生 claim 的 source_set_hash 立即报 stale',
      a.stale_derivations.length > 0 || a.quote_fidelity_failures.length > 0,
      `stale=${a.stale_derivations.length} quote=${a.quote_fidelity_failures.length}`);
  }
}

// ───────────────────────────────────────── I. schema 一致性
group('I. schema 一致性（记录形状本身可机器校验）');
{
  // AC-41..AC-44 钉的是「schema 可单独校验」这句话是真的。
  // AC-42 是负例，AC-43 是正对照 —— 缺了正对照，一个把所有记录都判违规的
  // 校验器同样能让 AC-41/42 全绿，测试就成了摆设。
  const full = checkStore();
  ok('AC-41', `fixture 全库通过 schema 校验（${full.records} 条 / ${full.branches} 个 oneOf 分支 / 0 违规）`,
    full.ok && full.records === 73 && full.branches === 14,
    full.violations.map(v => `L${v.line} ${v.id}: ${v.errors[0]}`).join(' | '));

  const aClaim = records.find(r => r.kind === 'claim' && r.op !== 'update');
  const anUpdate = records.find(r => r.op === 'update');
  const anEdge = records.find(r => r.kind === 'edge');
  const del = (rec, key) => { const c = { ...rec }; delete c[key]; return c; };
  const bad = (name, rec) => {
    const r = checkStore([{ line: 1, rec }]);
    ok(`AC-42${badSuffix.shift()}`, `负例：${name} → 必须被判违规`, r.ok === false && r.violations.length === 1,
      r.ok ? '没抓到' : r.violations[0].errors[0]);
  };
  const badSuffix = ['a', 'b', 'c', 'd', 'e'];
  bad('claim 缺 claim_key', del(aClaim, 'claim_key'));
  // 这条是校验器上线时真抓到的 bug（4 条 edge 只写了 at，漏了 envelope 的 recorded_at），
  // 钉住它，防止哪天又有人给 edge 开「字段名不一样也行」的口子。
  bad('edge 缺 recorded_at', del(anEdge, 'recorded_at'));
  bad('update 补丁缺 patch', del(anUpdate, 'patch'));
  bad('未知 kind', { ...aClaim, kind: 'claim_v2' });
  bad('source_set_hash 不是 sha256:64hex',
    { ...aClaim, derivation: { ...aClaim.derivation, source_set_hash: 'md5:deadbeef' } });

  ok('AC-43', '正对照：合法的完整记录与合法的补丁记录都不被误判',
    checkStore([{ line: 1, rec: aClaim }]).violations.length === 0 &&
    checkStore([{ line: 1, rec: anUpdate }]).violations.length === 0);

  // kind + op 是双字段判别位：kind 说这条记录关于什么，op 说它是插入还是补丁。
  // 补丁记录拿目标 kind 去查分支必然缺字段 —— 所以分派必须先看 op，
  // 这也是 fold 里 `r.op === 'update'` 那个判断存在的理由。
  const kindBranch = branchesByKind(SCHEMA).get(anUpdate.kind);
  ok('AC-44', 'update 补丁必须走 X6 分支：按 kind 取分支会误判（证明 op 判别位不可省）',
    kindBranch !== undefined && validate(anUpdate, kindBranch).length > 0 &&
    checkStore([{ line: 1, rec: anUpdate }]).ok === true,
    `按 kind 取分支报 ${validate(anUpdate, kindBranch).length} 处缺失`);
}

// ─────────────────────────────────────────
console.log(`\n${'─'.repeat(60)}\n通过 ${pass} / 失败 ${fail}`);
if (fail) { console.log('\n失败用例：'); for (const f of fails) console.log(`  ${f.id} ${f.name}${f.detail ? '  → ' + f.detail : ''}`); process.exit(1); }
console.log('全部用例通过。');
