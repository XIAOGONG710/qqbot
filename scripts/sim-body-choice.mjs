// 独立「身体感受 → 动作选择 → 实际结果反馈」纯模块：为全天模拟提供新请求的 accept/pause/reduce 判定。
// 只判新请求：已在 context.priorFacts 里的既成事实原样放行、不重写。感受一律带 confidence/uncertainty，
// 只当估计用，不据此推断睡着、喝水、病名等事实；可解释原因用结构化条目保留这些置信字段。
// 触热保护反射复用 sim-body-sensory.thermalRun；脚伤恢复/急性-长期应激复用 sim-body-recovery.applyAll/stressRun；
// 长时能力复用 sim-body-adaptation.intensityCap——本脚本不重写它们的叙事或曲线。
// 反馈只记实际完成一次：失败/重复不加耗能，同 id 冲突拒绝；不宣称生产/闭环，不接线上。
// 跑法：node scripts/sim-body-choice.mjs
import assert from 'node:assert/strict';
import { thermalRun } from './sim-body-sensory.mjs';
import { applyAll, stressRun } from './sim-body-recovery.mjs';
import { intensityCap } from './sim-body-adaptation.mjs';

const P = Object.freeze({
  MIN_CONF: 0.6,        // 低于此置信的感受只作参考，不单独触发动作
  HAZARD_GAIN: 0.4,     // 高置信不适对尝试强度的上限压制
  UNC_PENALTY: 0.25,    // 不确定带来的保守折减（与 hazard 分开记）
  ACUTE_PENALTY: 0.5,   // 急性应激的压制（相对量程）
  CHRONIC_PENALTY: 0.8, // 长期背景的压制（相对量程）
  STRESS_REF: 20,       // stressRun 的满量程参照（ACUTE_GAIN + BASE_GAIN）
  COST: 0.01,           // 单位实际尝试强度记的耗能
  VAGUE_MIN: 3,         // 低于此完全没感觉；[VAGUE_MIN, VAGUE_MAX] 内低置信算「轻微说不清」
  VAGUE_MAX: 45,        // 高于此单路就能归因，不再算模糊不适
  URGENT_AT: 0.5,       // urgency 达到此值即「着急」，不再因模糊不适暂停
});
// 这些感受的 level 是对应能力的估计；能力已封顶时不重复扣它的 level，只保留不确定折减。
const SENSATION_CAP = Object.freeze({
  legPain: 'bearingCap', pain: 'bearingCap',
  fatigue: 'staminaCap', legFatigue: 'staminaCap',
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);
const multStr = (x) => `cap×${x.toFixed(6)}`;
const FORBIDDEN_FACT_WORDS = ['睡着', '入睡', '喝水', '饮水', '感冒', '发烧', '生病', '疾病', '发炎', '感染', '病名'];

// ===========================================================================
// 纯函数：同输入逐字段一致；无随机、无时间源、无外部写入
// ===========================================================================

// 既成事实不重写：原样放行其已请求的强度，不套任何新限制。
export function chooseAction(input = {}) {
  const request = input.request ?? {};
  const sensations = input.sensations ?? {};
  const constraints = input.constraints ?? {};
  const context = input.context ?? {};
  assert.ok(typeof request.id === 'string' && request.id.length > 0, '请求须有非空 id');
  const requested = clamp(Number.isFinite(request.requested) ? request.requested : 0, 0, 1);
  // 可选处境：canWait 默认 true（旧调用不传 → 维持原判定）；urgency 高或 canWait=false 即着急。
  const urgency = clamp(Number.isFinite(context.urgency) ? context.urgency : 0, 0, 1);
  const canWait = context.canWait !== false && urgency < P.URGENT_AT;

  if (context.priorFacts?.includes(request.id) || request.kind === 'fact') {
    return {
      requestId: request.id,
      requested,
      decision: 'accept',
      allowedIntensity: requested,
      fact: true,
      reasons: [{ factor: '既有事实', id: request.id, effect: '原样放行，不重写' }],
      integration: '待联验', production: false,
    };
  }

  const reasons = [];
  let cap = 1;

  // 硬上限：长时能力/体力/承重各自入账，取最紧的一条。
  for (const [key, label] of [['intensityCap', '长时能力'], ['staminaCap', '体力'], ['bearingCap', '承重']]) {
    if (Number.isFinite(constraints[key])) {
      const c = clamp(constraints[key], 0, 1);
      cap = Math.min(cap, c);
      reasons.push({ factor: label, source: `constraints.${key}`, value: c, effect: `cap=min(...,${c})` });
    }
  }

  // 急性 vs 长期：同一请求下两种应激各按自己的系数压制，不互相冒充。
  if (Number.isFinite(context.acuteStress) || Number.isFinite(context.chronicStress)) {
    const acute = clamp((context.acuteStress ?? 0) / P.STRESS_REF, 0, 1);
    const chronic = clamp((context.chronicStress ?? 0) / P.STRESS_REF, 0, 1);
    const mult = (1 - P.ACUTE_PENALTY * acute) * (1 - P.CHRONIC_PENALTY * chronic);
    cap *= mult;
    reasons.push({ factor: '应激-急性/长期', acute, chronic, effect: multStr(mult) });
  }

  // 感受只按估计压制：显式保留 level/confidence/uncertainty，不给它们安事实名。
  for (const [name, s] of Object.entries(sensations)) {
    if (!s || typeof s !== 'object') continue;
    const level = clamp(Number.isFinite(s.level) ? s.level : 0, 0, 100);
    const confidence = clamp(Number.isFinite(s.confidence) ? s.confidence : 0, 0, 1);
    const uncertainty = clamp(Number.isFinite(s.uncertainty) ? s.uncertainty : 0, 0, 1);
    // 能力已封顶的通道：level 不再扣第二遍，只留与它不同的不确定折减。
    const capKey = SENSATION_CAP[name];
    const coveredByCap = Boolean(capKey && Number.isFinite(constraints[capKey]));
    const hazard = coveredByCap ? 0 : (level / 100) * confidence;
    const mult = (1 - P.HAZARD_GAIN * hazard) * (1 - P.UNC_PENALTY * uncertainty);
    cap *= mult;
    reasons.push({
      factor: `感受:${name}`, level, confidence, uncertainty, hazard, coveredByCap,
      reliable: confidence >= P.MIN_CONF,
      effect: multStr(mult),
    });
  }

  const bounded = clamp(cap, 0, 1);
  let allowed = Math.min(requested, bounded);
  let decision = allowed <= 0 ? 'pause' : (allowed < requested ? 'reduce' : 'accept');

  // 可选处境：可等时多路低置信轻微信号聚成「说不清的不适」→ 当刻暂停；
  // 着急时同一身体照常尝试，但上面算出的物理上限始终有效，不因着急突破。
  const vagueChannels = Object.entries(sensations).filter(([name, s]) => {
    if (!s || typeof s !== 'object') return false;
    if (SENSATION_CAP[name]) return false; // 能归因到能力的通道不算「说不清」
    const l = clamp(Number.isFinite(s.level) ? s.level : 0, 0, 100);
    const c = clamp(Number.isFinite(s.confidence) ? s.confidence : 0, 0, 1);
    return l >= P.VAGUE_MIN && l <= P.VAGUE_MAX && c < P.MIN_CONF;
  });
  const malaise = input.malaise ?? context.malaise;
  const vagueMalaise = Boolean(malaise && Number.isFinite(malaise.level) && malaise.level > 0
    && (Number.isFinite(malaise.confidence) ? malaise.confidence : 0) < P.MIN_CONF);
  if (vagueChannels.length >= 2 || vagueMalaise) {
    reasons.push({
      factor: canWait ? '可等-多路低置信不适' : '着急-不因模糊不适暂停',
      canWait, urgency, vagueCount: vagueChannels.length, vagueMalaise,
      effect: canWait ? 'allowed=0' : '保留物理上限',
    });
    if (canWait) { allowed = 0; decision = 'pause'; }
  }

  // 保护反射优先于 voluntary 请求：触发当刻一律暂停，不把反射当作同意继续。
  if (context.protectionTriggered === true) {
    const blocked = constraints.blocked === true;
    const exposure = context.exposed === true;
    reasons.push({
      factor: blocked ? '保护反射-受阻暴露继续' : '保护反射-已脱离暴露',
      blocked, exposed: exposure, effect: 'allowed=0',
    });
    allowed = 0;
    decision = 'pause';
  }

  return {
    requestId: request.id,
    requested,
    decision,
    allowedIntensity: allowed,
    fact: false,
    reasons,
    integration: '待联验', production: false,
  };
}

export function emptyLedger() {
  return { log: [], seen: [], spent: 0, rejected: [] };
}

// 只结算实际完成的一次：失败/重复不耗能，同 id 但强度不一致则拒绝。
export function recordOutcome(previous, outcome, { accountCost = true } = {}) {
  assert.ok(previous && typeof previous === 'object', 'previous 须为 chooseAction 结果');
  assert.ok(outcome && typeof outcome === 'object', 'outcome 须为对象');
  const src = previous.ledger ?? emptyLedger();
  const ledger = {
    log: [...src.log], seen: [...src.seen], spent: src.spent, rejected: [...src.rejected],
  };
  const base = { ...previous, ledger };
  const id = outcome.id;
  const done = (status, extra = {}) => ({ ...base, lastFeedback: { id, status, spentDelta: 0, ...extra } });

  if (previous.fact === true) return done('fact-not-rewritten');
  if (typeof id !== 'string' || id !== previous.requestId) {
    ledger.rejected.push({ id, reason: 'id 与请求不一致' });
    return done('rejected', { reason: 'id 与请求不一致' });
  }
  if (outcome.completed !== true) return done('failure');

  const found = ledger.log.find((r) => r.id === id);
  if (found) {
    if (found.actualIntensity === outcome.actualIntensity) return done('duplicate');
    ledger.rejected.push({ id, reason: '同 id 强度冲突' });
    return done('rejected', { reason: '同 id 强度冲突' });
  }

  const actual = clamp(Number.isFinite(outcome.actualIntensity) ? outcome.actualIntensity : 0,
    0, previous.allowedIntensity ?? 0);
  const spentDelta = accountCost ? actual * P.COST : 0;
  ledger.seen.push(id);
  ledger.log.push({ id, actualIntensity: actual, decision: previous.decision });
  ledger.spent += spentDelta;
  return { ...base, ledger, lastFeedback: { id, status: 'completed', actualIntensity: actual, spentDelta } };
}

export function explain(reasons = []) {
  return reasons.map((r) => {
    const bits = [r.factor];
    for (const k of ['level', 'confidence', 'uncertainty', 'value', 'acute', 'chronic', 'blocked', 'exposed',
      'hazard', 'coveredByCap', 'canWait', 'urgency', 'vagueCount', 'vagueMalaise']) {
      if (r[k] != null) bits.push(`${k}=${r[k]}`);
    }
    if (r.effect != null) bits.push(r.effect);
    return bits.join(' ');
  }).join(' | ');
}

export function simulateMeta() {
  return {
    integration: '待联验', production: false, fitted: false, online: false, closedLoop: false,
    reuses: [
      'sim-body-sensory.thermalRun',
      'sim-body-recovery.applyAll',
      'sim-body-recovery.stressRun',
      'sim-body-adaptation.intensityCap',
    ],
  };
}

if (import.meta.main) {
  const S = (level, confidence, uncertainty) => ({ level, confidence, uncertainty });
  const F = (x, n = 4) => x.toFixed(n);

  // 1. accept/reduce/pause 三态；所有感受都带置信与不确定；解释里不推断事实。
  const clean = chooseAction({
    request: { id: 'a1', requested: 0.8 },
    sensations: { heat: S(10, 0.9, 0.1) },
    constraints: {}, context: {},
  });
  assert.equal(clean.decision, 'accept', '无约束且请求低于上限 → accept');
  near(clean.allowedIntensity, 0.8, 'accept 时允许强度仍是请求强度');

  const reduced = chooseAction({
    request: { id: 'a2', requested: 0.8 },
    sensations: {}, constraints: { bearingCap: 0.25 }, context: {},
  });
  assert.equal(reduced.decision, 'reduce', '承重封顶 → reduce');
  near(reduced.allowedIntensity, 0.25, 'reduce 给出允许的实际尝试强度');

  const paused = chooseAction({
    request: { id: 'a3', requested: 0.8 },
    sensations: {}, constraints: {}, context: { protectionTriggered: true, exposed: false },
  });
  assert.equal(paused.decision, 'pause', '保护反射优先，当刻暂停');
  assert.equal(paused.allowedIntensity, 0, 'pause 不允许实际尝试');

  for (const r of clean.reasons.filter((x) => x.factor.startsWith('感受:'))) {
    assert.ok(Number.isFinite(r.confidence) && Number.isFinite(r.uncertainty), '感受原因保留置信与不确定');
  }
  const text = [clean, reduced, paused].map((r) => explain(r.reasons)).join(' ');
  for (const w of FORBIDDEN_FACT_WORDS) assert.ok(!text.includes(w), `解释不得推断事实：${w}`);
  console.log('[1] 三态判定 + 感受置信/不确定显式保留 + 不推断事实：通过');

  // 2. 同一身体历史、不同处境 → 确定性对照；既成事实不重写。
  const body = {
    request: { id: 'b1', requested: 0.8 },
    sensations: { heat: S(55, 0.85, 0.15), pain: S(40, 0.7, 0.3) },
    constraints: { bearingCap: 0.3, intensityCap: 1 },
  };
  const safe = chooseAction({ ...body, context: {} });
  const protect = chooseAction({ ...body,
    constraints: { ...body.constraints, blocked: true },
    context: { protectionTriggered: true, exposed: true } });
  const fact = chooseAction({ ...body, context: { priorFacts: ['b1'] } });
  assert.deepEqual(chooseAction({ ...body, context: {} }), safe, '同输入重跑逐字段一致（确定性）');
  assert.equal(safe.decision, 'reduce');
  assert.equal(protect.decision, 'pause');
  assert.equal(fact.decision, 'accept', '既成事实原样放行');
  assert.equal(fact.fact, true);
  near(fact.allowedIntensity, 0.8, '既成事实不被新的承重/感受限制重写');
  console.log(`[2] 同身体/不同处境确定性对照：${safe.decision}(${F(safe.allowedIntensity)}) → `
    + `${protect.decision}(${F(protect.allowedIntensity)})；既成事实 ${fact.decision}(${F(fact.allowedIntensity)})：通过`);

  // 3. 急性 vs 长期（复用 stressRun）+ 长时能力（复用 intensityCap）。
  const acuteState = stressRun({ acute: 0, base: 0 }, 6, 1);
  const chronicState = stressRun(stressRun({ acute: 0, base: 0 }, 24 * 30, 1), 24, 0);
  assert.ok(acuteState.acute > chronicState.acute && chronicState.base > acuteState.base,
    '急性项日内升、长期背景按天升且回落慢');
  const acuteIn = chooseAction({ request: { id: 'c1', requested: 1 }, sensations: {}, constraints: {},
    context: { acuteStress: acuteState.acute, chronicStress: acuteState.base } });
  const chronicIn = chooseAction({ request: { id: 'c2', requested: 1 }, sensations: {}, constraints: {},
    context: { acuteStress: chronicState.acute, chronicStress: chronicState.base } });
  assert.ok(chronicIn.allowedIntensity < acuteIn.allowedIntensity, '长期背景比急性项压得更低');
  const weak = chooseAction({ request: { id: 'c3', requested: 1 }, sensations: {},
    constraints: { intensityCap: intensityCap({ age: 1, adaptation: 0, reserve: 0.4 }) }, context: {} });
  const strong = chooseAction({ request: { id: 'c4', requested: 1 }, sensations: {},
    constraints: { intensityCap: intensityCap({ age: 1, adaptation: 2, reserve: 1 }) }, context: {} });
  assert.ok(weak.allowedIntensity < strong.allowedIntensity, '长时能力单独压低同请求');
  console.log(`[3] 急性 ${F(acuteIn.allowedIntensity)} vs 长期 ${F(chronicIn.allowedIntensity)}；`
    + `长时能力 ${F(weak.allowedIntensity)} → ${F(strong.allowedIntensity)}：通过`);

  // 4. 触热保护反射：直接用 thermalRun 的读数，不硬编码叙事。
  const okRun = thermalRun({ blocked: false, ticks: 10 });
  const blockedRun = thermalRun({ blocked: true, ticks: 10 });
  const heatChoice = (run, id, blocked) => {
    const last = run.rows.at(-1);
    return { choice: chooseAction({
      request: { id, type: 'touch', requested: 0.9 },
      sensations: { heat: S(last.pain, 0.9, 0.1) },
      constraints: { blocked },
      context: { protectionTriggered: last.withdrawTriggered, exposed: last.exposed, source: 'thermalRun' },
    }), last };
  };
  const heatOk = heatChoice(okRun, 'd1', false);
  const heatBlocked = heatChoice(blockedRun, 'd2', true);
  assert.equal(heatOk.choice.decision, 'pause');
  assert.equal(heatBlocked.choice.decision, 'pause');
  assert.ok(heatBlocked.last.dose > heatOk.last.dose, '缩手受阻继续累计剂量（复用导出）');
  assert.ok(heatBlocked.choice.reasons.some((r) => r.factor === '保护反射-受阻暴露继续'));
  const heatReason = heatOk.choice.reasons.find((r) => r.factor === '感受:heat');
  near(heatReason.level, heatOk.last.pain, '感受强度取自 thermalRun 实际读数，非写死');
  console.log(`[4] 触热复用 thermalRun：成功末剂量 ${F(heatOk.last.dose, 1)}/受阻 ${F(heatBlocked.last.dose, 1)}；`
    + `两者均 pause，受阻原因 ${heatBlocked.choice.reasons.at(-1).factor}：通过`);

  // 5. 脚伤恢复复用 applyAll；反馈只记一次、失败/重复不耗能、同 id 冲突拒绝。
  const INJ0 = Object.freeze({ injuryId: null, pain: 0, load: 0, repairSpeed: 1, repair: 0,
    bearingCap: 0.25, distance: 0, spent: 0, charged: [], log: [] });
  const inj = applyAll(INJ0, [{ type: 'injure', id: 'ankle-1' }]);
  const healed = applyAll(inj, [{ type: 'tick', dt: 120 }]);
  const fresh = chooseAction({ request: { id: 'e1', type: 'walk', requested: 1 },
    sensations: {}, constraints: { bearingCap: inj.bearingCap }, context: {} });
  const after = chooseAction({ request: { id: 'e2', type: 'walk', requested: 1 },
    sensations: {}, constraints: { bearingCap: healed.bearingCap }, context: {} });
  near(fresh.allowedIntensity, inj.bearingCap, '允许强度取当下承重能力');
  assert.ok(after.allowedIntensity > fresh.allowedIntensity, '修复后承重回升，同请求允许强度更高');

  const once = recordOutcome(fresh, { id: 'e1', completed: true, actualIntensity: fresh.allowedIntensity });
  near(once.ledger.spent, fresh.allowedIntensity * P.COST, '仅实际完成记耗能');
  assert.equal(once.ledger.log.length, 1);
  const dup = recordOutcome(once, { id: 'e1', completed: true, actualIntensity: fresh.allowedIntensity });
  near(dup.ledger.spent, once.ledger.spent, '重复不加耗能');
  assert.equal(dup.ledger.log.length, 1, '反馈仅记实际完成一次');
  assert.equal(dup.lastFeedback.status, 'duplicate');
  const fail = recordOutcome(once, { id: 'e1', completed: false, actualIntensity: 1 });
  near(fail.ledger.spent, once.ledger.spent, '失败不加耗能');
  assert.equal(fail.lastFeedback.status, 'failure');
  const conflict = recordOutcome(once, { id: 'e1', completed: true, actualIntensity: fresh.allowedIntensity / 2 });
  near(conflict.ledger.spent, once.ledger.spent, '冲突不加耗能');
  assert.equal(conflict.ledger.rejected.length, 1, '同 id 冲突拒绝');
  assert.equal(conflict.lastFeedback.status, 'rejected');
  const over = recordOutcome(fresh, { id: 'e1', completed: true, actualIntensity: 1 });
  near(over.ledger.spent, once.ledger.spent, '实际强度封顶在允许强度');
  const walked = applyAll(inj, [{ type: 'walk', id: 'e1', requested: fresh.allowedIntensity * 100 }]);
  near(walked.distance, fresh.allowedIntensity * 100 * inj.bearingCap, '实际位移复用 applyAll 承重规则');
  assert.ok(walked.spent > 0, '实际位移回写耗能（复用导出）');
  console.log('[5] 脚伤复用 applyAll：' + `${fresh.decision} ${F(fresh.allowedIntensity)} → ${F(after.allowedIntensity)}；`
    + `耗能 ${F(once.ledger.spent)} /重复 ${F(dup.ledger.spent)} /失败 ${F(fail.ledger.spent)} /冲突 ${F(conflict.ledger.spent)}`
    + `（拒绝 ${conflict.ledger.rejected.length} 条）；回写位移 ${walked.distance}：通过`);

  // 6. 纯示意标注；导入本模块不跑任何断言、不写生产。
  const meta = simulateMeta();
  assert.equal(meta.production, false);
  assert.equal(meta.online, false);
  assert.equal(meta.closedLoop, false);
  assert.equal(meta.reuses.length, 4);
  console.log(`[6] 标注 ${meta.integration}/生产=${meta.production}/线上=${meta.online}/闭环=${meta.closedLoop}；复用 ${meta.reuses.length} 处导出：通过`);

  // 7. 可选处境：同一身体可等→暂停、着急→尝试；物理上限始终有效；感受水平不重复扣能力。
  const vagueBody = {
    request: { id: 'g1', requested: 0.6 },
    sensations: { heat: S(12, 0.4, 0.6), thirst: S(10, 0.35, 0.65) },
    constraints: {}, context: {},
  };
  const waitChoice = chooseAction({ ...vagueBody, context: { canWait: true } });
  const urgentChoice = chooseAction({ ...vagueBody, context: { canWait: false } });
  const urgencyChoice = chooseAction({ ...vagueBody, context: { urgency: 0.8 } });
  assert.equal(waitChoice.decision, 'pause', '可等：多路低置信轻微信号 → 暂停');
  assert.equal(waitChoice.allowedIntensity, 0);
  assert.equal(urgentChoice.decision, 'accept', '着急：同一身体照常尝试');
  assert.equal(urgencyChoice.decision, 'accept', 'urgency 高同样不暂停');
  assert.ok(waitChoice.reasons.some((r) => r.factor === '可等-多路低置信不适'));
  assert.ok(urgentChoice.reasons.some((r) => r.factor === '着急-不因模糊不适暂停'));
  assert.deepEqual(chooseAction({ ...vagueBody, context: { canWait: false } }), urgentChoice, '处境重跑逐字段一致');
  const urgentCapped = chooseAction({ ...vagueBody,
    request: { id: 'g4', requested: 1 }, constraints: { bearingCap: 0.3 }, context: { canWait: false } });
  assert.ok(urgentCapped.allowedIntensity <= 0.3, '着急也不越过物理上限');
  assert.equal(urgentCapped.decision, 'reduce');

  const injury = chooseAction({
    request: { id: 'g2', requested: 1 },
    sensations: { pain: S(80, 0.9, 0.05) },
    constraints: { bearingCap: 0.4 }, context: { canWait: false },
  });
  near(injury.allowedIntensity, 0.4 * (1 - 0.25 * 0.05), '能力封顶后疼痛 level 不再扣，只留不确定折减');
  const painReason = injury.reasons.find((r) => r.factor === '感受:pain');
  assert.equal(painReason.hazard, 0, '疼痛水平不重复扣能力');
  assert.equal(painReason.coveredByCap, true);
  const bare = chooseAction({ request: { id: 'g3', requested: 1 },
    sensations: { heat: S(80, 0.9, 0.05) }, constraints: {}, context: { canWait: false } });
  assert.ok(bare.allowedIntensity < 0.9, '无能力上限时感受水平仍按估计扣');
  console.log(`[7] 处境与不重复扣：可等 ${waitChoice.decision}(${F(waitChoice.allowedIntensity)}) → `
    + `着急 ${urgentChoice.decision}(${F(urgentChoice.allowedIntensity)})/urgency ${urgencyChoice.decision}(${F(urgencyChoice.allowedIntensity)})；`
    + `着急承重封顶 ${F(urgentCapped.allowedIntensity)}；`
    + `有承重上限疼痛 ${F(injury.allowedIntensity)} vs 无上限热 ${F(bare.allowedIntensity)}：通过`);

  // ===========================================================================
  // 输出：真运行读数（由模型算出，不是写死曲线）
  // ===========================================================================
  console.log('\n--- 1 三态与允许强度 ---');
  console.log(`  ${clean.decision.padEnd(6)} 请求 ${F(clean.requested, 2)} → 允许 ${F(clean.allowedIntensity)}`
    + `  ${explain(clean.reasons)}`);
  console.log(`  ${reduced.decision.padEnd(6)} 请求 ${F(reduced.requested, 2)} → 允许 ${F(reduced.allowedIntensity)}`
    + `  ${explain(reduced.reasons)}`);
  console.log(`  ${paused.decision.padEnd(6)} 请求 ${F(paused.requested, 2)} → 允许 ${F(paused.allowedIntensity)}`
    + `  ${explain(paused.reasons)}`);

  console.log('\n--- 2 同身体/不同处境 ---');
  for (const [name, r] of [['安全', safe], ['保护反射', protect], ['既成事实', fact]]) {
    console.log(`  ${name.padEnd(6)} ${r.decision.padEnd(6)} 允许 ${F(r.allowedIntensity)}  ${explain(r.reasons)}`);
  }

  console.log('\n--- 3 急性 vs 长期 / 长时能力 ---');
  console.log(`  急性 ${F(acuteState.acute, 2)} / 长期 ${F(acuteState.base, 2)} → 允许 ${F(acuteIn.allowedIntensity)}`);
  console.log(`  急性 ${F(chronicState.acute, 2)} / 长期 ${F(chronicState.base, 2)} → 允许 ${F(chronicIn.allowedIntensity)}`);
  console.log(`  弱储备 ${F(intensityCap({ age: 1, adaptation: 0, reserve: 0.4 }))} → ${F(weak.allowedIntensity)}；`
    + `强储备 ${F(intensityCap({ age: 1, adaptation: 2, reserve: 1 }))} → ${F(strong.allowedIntensity)}`);

  console.log('\n--- 4 触热保护反射（thermalRun 实际读数）---');
  for (const [name, h] of [['缩手成功', heatOk], ['缩手受阻', heatBlocked]]) {
    console.log(`  ${name} 末剂量 ${F(h.last.dose, 1)} 末疼痛 ${F(h.last.pain, 1)} 暴露 ${h.last.exposed}`
      + ` → ${h.choice.decision} 允许 ${F(h.choice.allowedIntensity)}  ${explain(h.choice.reasons)}`);
  }

  console.log('\n--- 5 脚伤恢复与反馈（applyAll 实际读数）---');
  console.log(`  受伤承重 ${F(inj.bearingCap)} → 允许 ${F(fresh.allowedIntensity)}；`
    + `休息 120h 承重 ${F(healed.bearingCap)} → 允许 ${F(after.allowedIntensity)}`);
  console.log(`  完成 1 次耗能 ${F(once.ledger.spent)}，重复/失败/冲突后 ${F(dup.ledger.spent)}/${F(fail.ledger.spent)}/${F(conflict.ledger.spent)}；`
    + `拒绝 ${conflict.ledger.rejected.length} 条；回写位移 ${walked.distance} m / 耗能 ${walked.spent}`);

  console.log('\n--- 7 可选处境 canWait/urgency（同一身体）---');
  for (const [name, r] of [['可等', waitChoice], ['着急', urgentChoice], ['urgency=0.8', urgencyChoice], ['着急+承重', urgentCapped]]) {
    console.log(`  ${name.padEnd(12)} ${r.decision.padEnd(6)} 请求 ${F(r.requested, 2)} → 允许 ${F(r.allowedIntensity)}  ${explain(r.reasons)}`);
  }
  console.log(`  感受水平不重复扣能力：有承重上限疼痛 → ${F(injury.allowedIntensity)}（hazard=0，只留不确定）；`
    + `无上限热 → ${F(bare.allowedIntensity)}（仍按估计扣）`);
  console.log('所有系数与读数均为合成设计假设，无运行时/临床含义；未与真实模拟联验，未接线上。');
}
