// 独立纵向联动模拟：一条 40–60 天合成连续历史，把实际摄入/实际完成运动/已完成训练剂量/
// 确认停练/年龄基线/脚伤实际负重修复/统一能量储备/经期预测与确认接在同一份状态里（第 10 项联验）。
// 合同见 docs/ai拟人化/身体框架/100-身体黑盒联动规格.md 第八节、「全天独立模拟的结算与发布」及 R3–R5。
// 复用 sim-body-adaptation.mjs 的 adaptRun/intensityCap/recoveryRun/compareSupply/cycleLedger 与
// sim-body-recovery.mjs 的 applyAll 纯接口；不复制各自样例并列冒充联动（compareSupply 仅作同式交叉核对）。
// 统一能量库存只有一个写者：adaptRun 的 reserve 就是本脚本的 energy；其他接口不写它。
// 全部系数为【设计假设】纯示意值，无实测/临床含义；不做生理拟合、不接线上/真实资料。
// 不宣称生产、闭环或全天事务；不改 sim-body-day.mjs（另有并行 CodeBuddy 在动）。
// TDD：断言先于实现写好（函数声明可提前调用）。
// 跑法：node scripts/sim-body-longitudinal.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { adaptRun, capacity, intensityCap, recoveryRun, compareSupply, cycleLedger } from './sim-body-adaptation.mjs';
import { applyAll } from './sim-body-recovery.mjs';

const P = Object.freeze({
  DAYS: 60,
  HOURS_PER_DAY: 24,
  LOAD_DOSE_PER_UNIT: 0.1, // 每单位实际完工计入伤处的负重剂量（设计假设）
  MIN_CYCLE: 21,
  MAX_CYCLE: 40,
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);
const clone = (x) => structuredClone(x);

export const INIT = Object.freeze({
  day: 0,
  age: 1,
  adaptation: 0,
  fatigue: 0,
  reserve: 0.8, // 统一能量库存（唯一写者 = adaptRun）
  trainedToday: false,
  seen: [],
  log: [],
  satiation: 1,
  slowSupply: 0.8, // recoveryRun 的慢库（τ=14），只读参照，不参与扣减
  cyclePredict: 1, // recoveryRun 的慢周期估计（τ=60），只读参照，不写事实
  injury: Object.freeze({
    injuryId: null, pain: 0, load: 0, repairSpeed: 1, repair: 0, bearingCap: 1,
    distance: 0, spent: 0, charged: [], log: [],
  }),
  cycle: Object.freeze({
    seenC: [], seenW: [], periodFacts: [], activityFatigue: 0, periodBurden: 0, prediction: null,
  }),
  completions: [], // {id, requested, cap, actual, loadBearing}
  energyWrites: [], // {id, kind, before, after} —— 审计唯一写者
  predictionInputs: [], // {id, anchorDay, cyclePredict, estimatedLength, nextDay}
  seenPredict: [],
  pending: [], // 无有效检查点时晚到事实挂「待校正」
});

// ===========================================================================
// 红灯：断言先于实现（下列函数为函数声明，可提前调用）
// ===========================================================================

// L1. 纯接口审计：applyAll / cycleLedger / recoveryRun 都不写统一能量库存。
function assertSingleWriter() {
  const base = clone(INIT);
  const injured = applyAll(clone(base.injury), [{ type: 'injure', id: 'foot-1' }]);
  assert.equal(injured.bearingCap < 1, true, '受伤才压低承重上限');
  assert.equal(base.reserve, 0.8, 'applyAll 不写能量库存');

  const cycle = cycleLedger(clone(base.cycle), [
    { type: 'confirmPeriod', id: 'p1', day: 1 },
    { type: 'walk', id: 'w1', amount: 0.3 },
  ]);
  assert.equal(base.reserve, 0.8, 'cycleLedger 不写能量库存');

  const rec = recoveryRun({ day: 0, satiation: 1, reserve: base.slowSupply, cyclePredict: 1 }, 3, 0.2);
  assert.equal(base.reserve, 0.8, 'recoveryRun 不写能量库存（其 reserve 只当慢库读数）');
  assert.ok(rec.satiation < rec.reserve && rec.reserve < rec.cyclePredict, '三条慢变量分速恢复、不互相代替');

  const withEvent = adaptRun(clone(base), [{ type: 'meal', id: 'm', gain: 0.2 }]);
  near(withEvent.reserve, 1.0, 'energy 只由 adaptRun 写入');
}

// L2. 量纲与无数据路径。
function assertUnitsAndEmpty() {
  const empty = run({ facts: [], throughDay: P.DAYS });
  assert.equal(empty.day, P.DAYS, '无事实也推进到 throughDay');
  near(empty.reserve, 0.8, '无事实不动能量库存');
  near(empty.adaptation, 0, '无训练剂量则适应为 0');
  near(empty.fatigue, 0, '无活动则当天疲劳为 0');
  near(empty.age, 1 - ageDrift() * P.DAYS, '年龄按日缓慢漂移（无数据路径）');
  assert.deepEqual(empty.cycle.periodFacts, [], '无事实不生成经期事实');
  assert.equal(empty.cycle.prediction, null, '无事实无预测');
  assert.equal(empty.injury.injuryId, null, '无事实不生成受伤');
  assert.equal(empty.injury.bearingCap, 1, '无伤不限制承重');
  assert.deepEqual(empty.completions, [], '无事实无完成量');
  assert.deepEqual(empty.energyWrites, [], '无事实无能量写入');
  for (const k of ['reserve', 'age', 'adaptation', 'fatigue', 'satiation', 'slowSupply', 'cyclePredict']) {
    assert.ok(Number.isFinite(empty[k]), `${k} 必须是有限数`);
  }
  assert.throws(() => run({ facts: [{ id: 'x', day: 1.5, type: 'meal' }], throughDay: 3 }), /整数天/, 'day 必须是整数天');
  assert.throws(() => run({ facts: [{ id: 'x', day: 1, type: 'meal', gain: -0.2 }], throughDay: 3 }), /非负/, '摄入不得为负');
  assert.throws(() => run({ facts: [{ id: 'x', day: 1, type: '活动' }], throughDay: 3 }), /未知事实类型/, '未知类型须外露');
}

// L3. 共同最紧上限一次结算：cap 同时含年龄/适应/能量/疲劳/承重；实际只扣一次。
function assertTightestCapOnce() {
  const fit = adaptRun(clone(INIT), [
    { type: 'meal', id: 'm', gain: 0.2 },
    { type: 'activity', id: 'a', requested: 0.4 },
    { type: 'rest' },
  ]);
  const tired = { ...fit, fatigue: 0.5 };
  const out = adaptRun(clone(tired), [{ type: 'activity', id: 'b', requested: 1 }]).log.at(-1);
  near(out, Math.min(1, intensityCap(tired), capacity(tired) * (1 - tired.fatigue), tired.reserve), '实际完工取共同最紧上限');

  // 已完成剂量回灌必须被同一 id 去重，不二次计适应/二次扣能量。
  const base = adaptRun(clone(INIT), [{ type: 'activity', id: 'same', requested: 0.5 }]);
  const refed = adaptRun(clone(base), [{ type: 'train', id: 'same', dose: 0.5 }]);
  near(refed.adaptation, base.adaptation, '输出事实以同 id 回灌不二次计适应');
  near(refed.reserve, base.reserve, '输出事实回灌不二次扣能量');

  const fatigued = adaptRun(clone(INIT), [{ type: 'activity', id: 'f', requested: 0.8 }]);
  assert.ok(fatigued.fatigue > 0 && fatigued.adaptation > 0, '训练当日同时留疲劳与适应');
  const cleared = adaptRun(fatigued, [{ type: 'rest' }, { type: 'tick', days: 1 }, { type: 'tick', days: 3 }]);
  near(cleared.fatigue, 0, '当天疲劳先清');
  assert.ok(cleared.adaptation > 0 && cleared.adaptation < fatigued.adaptation, '训练适应缓退、不清零');
}

// L4. 长时状态约束同一路段：适应/停练/能量/伤处分别改变同路段实际完成量。
function assertLongitudinalConstraint(hist) {
  const probe = (state) => {
    const load = settleActivity(clone(state), { id: 'probe-load', day: state.day + 1, type: 'activity', requested: 1, loadBearing: true });
    const free = settleActivity(clone(state), { id: 'probe-free', day: state.day + 1, type: 'activity', requested: 1, loadBearing: false });
    return { load: load.completions.at(-1), free: free.completions.at(-1), bearing: state.injury.bearingCap };
  };
  const at14 = probe(run({ facts: hist, throughDay: 14 }));
  const at16 = probe(run({ facts: hist, throughDay: 16 }));
  const at25 = probe(run({ facts: hist, throughDay: 25 }));
  const at35 = probe(run({ facts: hist, throughDay: 35 }));
  const at50 = probe(run({ facts: hist, throughDay: 50 }));
  assert.ok(at14.load.actual > at25.load.actual, '受伤/低储备后同路段实际完成量下降');
  assert.ok(at25.load.actual > at35.load.actual, '持续停练+低供给进一步压低同路段完成量');
  assert.ok(at50.load.actual > at35.load.actual, '恢复进食与训练后同路段完成量回升');
  const a25 = run({ facts: hist, throughDay: 25 }).adaptation;
  const a30 = run({ facts: hist, throughDay: 30 }).adaptation;
  assert.ok(a30 < a25, '确认停练数日训练适应缓退');
  assert.ok(at16.load.actual <= at16.bearing + 1e-12, '伤脚只按承重上限收负重');
  assert.ok(at16.free.actual > at16.load.actual, '不承重的路段不被伤处限制（伤处只收负重）');
  assert.ok(at14.load.actual <= at14.load.cap + 1e-12, '完成量不超过共同上限');
}

// L5. 检查点 JSON + 续算等价。
function assertCheckpoint(hist) {
  const full = run({ facts: hist, throughDay: P.DAYS });
  const first = run({ facts: hist, throughDay: 30 });
  const json = checkpoint(first);
  assert.equal(typeof json, 'string', '检查点可序列化为 JSON 字符串');
  assert.deepEqual(JSON.parse(json), first, '检查点 JSON 往返一致');
  const second = run({ facts: hist, throughDay: P.DAYS, from: 31, init: JSON.parse(json) });
  assert.deepEqual(second.cycle.periodFacts, full.cycle.periodFacts, '续算保留同一份确认事实');
  near(second.reserve, full.reserve, '续算能量库存与一次跑到底一致');
  near(second.adaptation, full.adaptation, '续算适应与一次跑到底一致');
  near(second.cyclePredict, full.cyclePredict, '续算慢周期估计与一次跑到底一致');
  near(second.injury.repair, full.injury.repair, '续算局部修复与一次跑到底一致');
  assert.deepEqual(second.completions, full.completions, '续算完成量逐条一致');
}

// L6. 迟到修正 + 重复 ID + 未来事实不泄漏。
function assertLateAndDuplicate(hist) {
  const late = { id: 'period-late', day: 12, type: 'confirmPeriod' };
  const all = [...hist, late];
  const full = run({ facts: all, throughDay: 60 });
  assert.equal(full.cycle.periodFacts.filter((p) => p.id === late.id).length, 1, '迟到事实进入事实集一次');

  // 有效前缀检查点（day 5 < 12）：从 day 6 回放，结果与一次跑到底一致。
  const cp5 = run({ facts: hist, throughDay: 5 });
  const replayed = reconcile({ published: run({ facts: hist, throughDay: 60 }), checkpoint: cp5, facts: all, lateFacts: [late] });
  assert.deepEqual(replayed.pending, [], '有有效前缀检查点时队列清空');
  near(replayed.state.reserve, full.reserve, '回放后能量与一次跑到底一致');
  assert.deepEqual(replayed.state.cycle.periodFacts, full.cycle.periodFacts, '回放后事实集与一次跑到底一致');

  // 无有效检查点（day 20 > 12）：保留已发布状态并标待校正。
  const cp20 = run({ facts: hist, throughDay: 20 });
  const published = run({ facts: hist, throughDay: 60 });
  const held = reconcile({ published, checkpoint: cp20, facts: all, lateFacts: [late] });
  assert.deepEqual(held.state, published, '无有效检查点保持已发布状态不动');
  assert.deepEqual(held.pending, [late.id], '无有效检查点标待校正');

  // 重复 ID：迟到事实重投不新增；同一进食/活动/剂量重投不重复结算。
  const dup = run({ facts: [...all, late, { ...late }, { id: 'meal-d1', day: 1, type: 'meal', gain: 0.2 }], throughDay: 60 });
  assert.equal(dup.cycle.periodFacts.filter((p) => p.id === late.id).length, 1, '重投迟到事实不新增');
  assert.equal(dup.energyWrites.filter((w) => w.id === 'meal-d1').length, 1, '重复进食 id 只写一次能量');

  // 未来事实（day 70）不泄漏到 throughDay=60。
  const future = hist.find((f) => f.day > 60);
  assert.ok(future, '合成历史含 day>throughDay 的未来事实');
  assert.equal(full.energyWrites.some((w) => w.id === future.id), false, '未来事实不进入结算');

  // 预测不得确认经期。
  const predOnly = run({ facts: hist.filter((f) => f.type !== 'confirmPeriod'), throughDay: 60 });
  assert.equal(predOnly.cycle.periodFacts.length, 0, '只有预测时经期事实仍为 0');
  assert.ok(predOnly.cycle.prediction === null, '无锚点时不产生预测');
}

// L7. 与 compareSupply 的同式交叉核对（对比函数只核公式，不冒充联动）。
function assertPredictionMatchesReference(hist) {
  const state = run({ facts: hist, throughDay: 60 });
  assert.ok(state.predictionInputs.length > 0, '合成历史含预测事件');
  for (const inp of state.predictionInputs) {
    const supply = { reserve: inp.supplyReserve, cyclePredict: inp.cyclePredict };
    const activityStub = {
      age: 1, adaptation: 0, fatigue: 0, reserve: inp.supplyReserve, trainedToday: false, seen: [], log: [],
    };
    const cycleStub = {
      seenC: [], seenW: [], periodFacts: [{ id: 'anchor', day: inp.anchorDay }],
      activityFatigue: 0, periodBurden: 0, prediction: null,
    };
    const ref = compareSupply(supply, activityStub, cycleStub);
    assert.equal(ref.cycle.prediction.nextDay, inp.nextDay, '预测公式与 compareSupply 同式');
    assert.equal(inp.estimatedLength, Math.round(28 + 10 * (1 - inp.cyclePredict)), '估算周期长度由慢供给唯一决定');
  }
  assert.equal(state.cycle.periodFacts.length, 3, '三次确认才三条事实');
  assert.equal(state.cycle.prediction.nextDay > 0, true, '预测给出估算读数');

  // 开/关供给对照：同一锚点、同一 throughDay，只改摄入，慢供给实际改变预计日。
  const rich = hist.map((f) => (f.type === 'meal' ? { ...f, gain: 0.2 } : f));
  const lowDay = run({ facts: hist, throughDay: 40 }).predictionInputs.at(-1).nextDay;
  const richDay = run({ facts: rich, throughDay: 40 }).predictionInputs.at(-1).nextDay;
  assert.ok(richDay < lowDay, '低供给把周期预计日推后，恢复供给则提前');
}

// ===========================================================================
// 实现：一条状态、一个能量写者；各纯接口只写自己的账。
// ===========================================================================

// P.AGE_DRIFT 从 adaptation 暴露值反推一次（避免在断言里写死另一个常数）。
function ageDrift() {
  const d = adaptRun(clone(INIT), [{ type: 'tick', days: 10 }]);
  return (1 - d.age) / 10;
}

// 实际活动：先取共同最紧上限，再交给 adaptRun 一次结算；再把实际完工量分别喂给伤处与周期账。
export function settleActivity(state, fact) {
  const isNew = !state.seen.includes(fact.id);
  const bearing = fact.loadBearing ? state.injury.bearingCap : 1;
  const cap = Math.min(1, intensityCap(state), capacity(state) * (1 - state.fatigue), state.reserve, bearing);
  const requested = Math.min(fact.requested, cap);
  const before = state.reserve;
  let next = adaptRun(state, [{ type: 'activity', id: fact.id, requested }]);
  if (!isNew) return next; // adaptRun 已按 id 去重：不重复结算、不重复记账
  const actual = next.log.at(-1);
  next = {
    ...next,
    reserve: next.reserve,
    completions: [...next.completions, {
      id: fact.id, requested: fact.requested, cap, actual, loadBearing: !!fact.loadBearing,
    }],
    energyWrites: [...next.energyWrites, { id: fact.id, kind: 'activity', before, after: next.reserve, actual }],
  };
  if (fact.loadBearing && actual > 0 && bearing > 0) {
    // 反推 requested，使 applyAll 的 walk 位移恰为实际完工量（不二次套承重上限）。
    next = { ...next, injury: applyAll(next.injury, [{
      type: 'walk', id: `load-${fact.id}`, requested: actual / bearing,
      amount: actual * P.LOAD_DOSE_PER_UNIT,
    }]) };
  }
  next = { ...next, cycle: cycleLedger(next.cycle, [{
    type: 'walk', id: `walk-${fact.id}`, amount: actual,
  }]) };
  return next;
}

// 纯函数：facts 按发生日排序，from 为窗口下界，throughDay 为上界；init 可接检查点续算。
export function run({ facts, throughDay = P.DAYS, from = -Infinity, init = INIT }) {
  assert.ok(Number.isInteger(throughDay) && throughDay >= init.day, '结算日不得早于检查点');
  const start = from === -Infinity ? init.day + 1 : from;
  assert.equal(start, init.day + 1, '续跑窗口须与检查点相邻');
  const ordered = facts
    .filter((f) => f.day >= start && f.day <= throughDay)
    .slice()
    .sort((a, b) => a.day - b.day || String(a.id).localeCompare(String(b.id)));
  let s = clone(init);
  const receipts = new Map(s.receipts ?? []);

  const checkFact = (f) => {
    assert.ok(typeof f.id === 'string' && f.id.length > 0, '事实须有稳定 ID');
    assert.ok(Number.isInteger(f.day) && f.day >= 1, 'day 必须是正整数天');
    assert.ok(Number.isFinite(f.requested ?? f.dose ?? f.gain ?? 0) && (f.requested ?? f.dose ?? f.gain ?? 0) >= 0,
      '事实数量必须有限非负');
    assert.ok(['meal', 'activity', 'train', 'rest', 'injure', 'confirmPeriod', 'predict'].includes(f.type),
      `未知事实类型: ${f.type}`);
  };
  for (const f of ordered) checkFact(f);

  for (let d = start; d <= throughDay; d++) {
    const today = ordered.filter((f) => f.day === d);
    for (const f of today) {
      const payload = JSON.stringify(Object.entries(f).sort(([a], [b]) => a.localeCompare(b)));
      if (receipts.has(f.id)) {
        assert.equal(receipts.get(f.id), payload, '同一事实 ID 的载荷冲突');
        continue;
      }
      receipts.set(f.id, payload);
      if (f.type === 'meal') {
        const before = s.reserve;
        const isNew = !s.seen.includes(f.id);
        s = { ...adaptRun(s, [{ type: 'meal', id: f.id, gain: f.gain }]), day: s.day };
        if (isNew) s = { ...s, energyWrites: [...s.energyWrites, { id: f.id, kind: 'meal', before, after: s.reserve }] };
      } else if (f.type === 'activity') {
        s = settleActivity(s, f);
      } else if (f.type === 'train') {
        s = { ...adaptRun(s, [{ type: 'train', id: f.id, dose: f.dose }]), day: s.day };
      } else if (f.type === 'rest') {
        s = { ...adaptRun(s, [{ type: 'rest' }]), day: s.day };
      } else if (f.type === 'injure') {
        s = { ...s, injury: applyAll(s.injury, [{ type: 'injure', id: f.id }]) };
      } else if (f.type === 'confirmPeriod') {
        s = { ...s, cycle: cycleLedger(s.cycle, [{ type: 'confirmPeriod', id: f.id, day: d }]) };
      } else if (f.type === 'predict') {
        if (s.seenPredict.includes(f.id)) continue;
        const anchor = s.cycle.periodFacts.at(-1);
        if (!anchor) continue; // 无锚点不外推事实
        const estimatedLength = Math.round(28 + 10 * (1 - s.cyclePredict));
        assert.ok(estimatedLength >= P.MIN_CYCLE && estimatedLength <= P.MAX_CYCLE, '估算周期长度在量纲范围内');
        s = {
          ...s,
          seenPredict: [...s.seenPredict, f.id],
          cycle: cycleLedger(s.cycle, [{ type: 'predict', id: f.id, day: anchor.day, cycleLength: estimatedLength }]),
          predictionInputs: [...s.predictionInputs, {
            id: f.id, anchorDay: anchor.day, cyclePredict: s.cyclePredict, estimatedLength,
            supplyReserve: s.reserve, nextDay: anchor.day + estimatedLength,
          }],
        };
      }
    }

    // 日界：年龄漂移/停练去适应 → 慢库与周期估计分速推进 → 伤处修复。
    s = { ...adaptRun(s, [{ type: 'tick', days: 1 }]), day: d };
    if (s.injury.injuryId !== null) {
      s = { ...s, injury: applyAll(s.injury, [{ type: 'tick', dt: P.HOURS_PER_DAY }]) };
    }
    const rec = recoveryRun({ day: s.day, satiation: s.satiation, reserve: s.slowSupply, cyclePredict: s.cyclePredict }, 1, s.reserve);
    s = { ...s, satiation: rec.satiation, slowSupply: rec.reserve, cyclePredict: rec.cyclePredict };
  }
  return { ...s, receipts: [...receipts] };
}

// 检查点：完整已处理前缀的 JSON 快照（含日界时刻与事实游标）。
export function checkpoint(state) {
  return JSON.stringify(state);
}

// 迟到修正：有效前缀检查点（严格早于最早晚到事实）→ 回放；否则持久化待校正、保持已发布状态。
export function reconcile({ published, checkpoint: cp, facts, lateFacts, pending = [] }) {
  const queue = new Map();
  for (const fact of [...pending, ...lateFacts]) {
    if (queue.has(fact.id)) assert.deepEqual(queue.get(fact.id), fact, '待校正事实 ID 的载荷冲突');
    queue.set(fact.id, fact);
  }
  const waiting = [...queue.values()];
  if (waiting.length === 0) return { state: published, pending: [], queue: [] };
  const earliest = Math.min(...waiting.map((fact) => fact.day));
  if (cp && cp.day < earliest) {
    return { state: run({ facts: [...facts, ...waiting], throughDay: published.day, init: cp }), pending: [], queue: [] };
  }
  return { state: published, pending: waiting.map((fact) => fact.id), queue: clone(waiting) };
}

// 合成 60 天连续历史：建适应 → 伤脚+低供给停练 → 恢复进食与训练，确认与预测分账。
export function makeFacts() {
  const f = [];
  for (let d = 1; d <= 14; d++) {
    f.push({ id: `meal-d${d}`, day: d, type: 'meal', gain: 0.2 });
    f.push({ id: `act-d${d}`, day: d, type: 'activity', requested: 0.5, loadBearing: false });
    f.push({ id: `rest-d${d}`, day: d, type: 'rest' });
  }
  f.push({ id: 'period-c2', day: 2, type: 'confirmPeriod' });
  f.push({ id: 'injure-foot', day: 15, type: 'injure' });
  for (let d = 16; d <= 25; d++) {
    f.push({ id: `lowmeal-d${d}`, day: d, type: 'meal', gain: 0.05 });
    f.push({ id: `walk-a-d${d}`, day: d, type: 'activity', requested: 1, loadBearing: true });
    f.push({ id: `walk-b-d${d}`, day: d, type: 'activity', requested: 1, loadBearing: true });
    f.push({ id: `rest-d${d}`, day: d, type: 'rest' });
  }
  for (let d = 26; d <= 30; d++) {
    f.push({ id: `detrain-rest-d${d}`, day: d, type: 'rest' }); // 确认停练窗口：无训练刺激
  }
  for (let d = 31; d <= 35; d++) {
    f.push({ id: `lowmeal-d${d}`, day: d, type: 'meal', gain: 0.05 });
    f.push({ id: `walk-a-d${d}`, day: d, type: 'activity', requested: 1, loadBearing: true });
    f.push({ id: `walk-b-d${d}`, day: d, type: 'activity', requested: 1, loadBearing: true });
    f.push({ id: `rest-d${d}`, day: d, type: 'rest' });
  }
  f.push({ id: 'predict-d20', day: 20, type: 'predict' });
  f.push({ id: 'period-c30', day: 30, type: 'confirmPeriod' });
  f.push({ id: 'predict-d34', day: 34, type: 'predict' });
  for (let d = 36; d <= 60; d++) {
    f.push({ id: `meal1-d${d}`, day: d, type: 'meal', gain: 0.2 });
    f.push({ id: `meal2-d${d}`, day: d, type: 'meal', gain: 0.2 });
    f.push({ id: `train-d${d}`, day: d, type: 'train', dose: 0.4 }); // 已完成的上肢剂量，与下肢负重分开
    f.push({ id: `walk-d${d}`, day: d, type: 'activity', requested: 0.6, loadBearing: true });
    f.push({ id: `rest-d${d}`, day: d, type: 'rest' });
  }
  f.push({ id: 'predict-d40', day: 40, type: 'predict' });
  f.push({ id: 'predict-d50', day: 50, type: 'predict' });
  f.push({ id: 'period-c58', day: 58, type: 'confirmPeriod' });
  f.push({ id: 'future-d70', day: 70, type: 'meal', gain: 0.2 });
  return f;
}

export function simulateMeta() {
  return {
    integration: '同一状态联验', production: false, fitted: false, online: false,
    singleEnergyWriter: 'adaptRun.reserve',
    reused: 'sim-body-adaptation + sim-body-recovery.applyAll',
    regression: 'scripts/sim-body-adaptation.mjs, scripts/sim-body-recovery.mjs',
  };
}

if (import.meta.main) {
  if (process.argv[2] === '--resume-longitudinal') {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(reconcile(input)));
    process.exit(0);
  }

  const firstMeal = { id: 'receipt', type: 'meal', day: 1, gain: 0.1 };
  const received = run({ facts: [firstMeal], throughDay: 1 });
  const wire = JSON.parse(checkpoint(received));
  assert.deepEqual(run({ facts: [firstMeal], throughDay: 2, init: wire }),
    run({ facts: [firstMeal], throughDay: 2 }));
  assert.throws(() => run({ facts: [firstMeal, { ...firstMeal, gain: 0.2 }], throughDay: 1 }), /载荷冲突/);
  const later = { id: 'late-d3', type: 'meal', day: 3, gain: 0.1 };
  const heldReceipt = reconcile({ published: run({ facts: [firstMeal], throughDay: 3 }), facts: [firstMeal], lateFacts: [later] });
  const mergedReceipt = reconcile({ published: heldReceipt.state, checkpoint: wire,
    facts: [firstMeal], lateFacts: JSON.parse(JSON.stringify(heldReceipt.queue)) });
  assert.deepEqual(mergedReceipt.state, run({ facts: [firstMeal, later], throughDay: 3 }));
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--resume-longitudinal'], {
    input: JSON.stringify({ published: heldReceipt.state, checkpoint: wire, facts: [firstMeal],
      pending: heldReceipt.queue, lateFacts: [later] }),
    encoding: 'utf8', timeout: 15000,
  });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), mergedReceipt, '重启后的待校正完整载荷可重复投递并整批续算');
  assert.throws(() => reconcile({ published: heldReceipt.state, facts: [firstMeal],
    pending: heldReceipt.queue, lateFacts: [{ ...later, gain: 0.2 }] }), /载荷冲突/);
  console.log('[纵向恢复] 待校正载荷跨独立进程和重复投递后，结算与按时投递一致。');


  const hist = makeFacts();
  assertSingleWriter();
  assertUnitsAndEmpty();
  assertTightestCapOnce();
  assertLongitudinalConstraint(hist);
  assertCheckpoint(hist);
  assertLateAndDuplicate(hist);
  assertPredictionMatchesReference(hist);
  console.log('[L1] 唯一写者审计：applyAll/cycleLedger/recoveryRun 不写能量，adaptRun 写：通过');
  console.log('[L2] 量纲+无数据路径：通过');
  console.log('[L3] 共同最紧上限一次结算+回灌去重：通过');
  console.log('[L4] 长时状态约束同路段完成量+伤处只收负重：通过');
  console.log('[L5] 检查点 JSON+续算等价：通过');
  console.log('[L6] 迟到修正+重复 ID+未来事实不泄漏+预测不确认：通过');
  console.log('[L7] 预测公式与 compareSupply 同式交叉核对：通过');

  const full = run({ facts: hist, throughDay: P.DAYS });
  const at = (d) => run({ facts: hist, throughDay: d });
  const f = (x, n = 4) => x.toFixed(n);
  const p14 = at(14), p16 = at(16), p25 = at(25), p30 = at(30), p35 = at(35), p50 = at(50);
  const probe = (s) => settleActivity(clone(s), { id: 'show', day: s.day + 1, type: 'activity', requested: 1, loadBearing: true }).completions.at(-1).actual;
  console.log('\n--- 同一 1 单位路段（负重）实际完成量 ---');
  console.log(`  第14天 ${f(probe(p14))} → 第25天 ${f(probe(p25))} → 第35天 ${f(probe(p35))} → 第50天 ${f(probe(p50))}`);
  console.log(`  第16天承重上限 ${f(p16.injury.bearingCap)}（伤脚只收负重）；不承重路段 ${f(
    settleActivity(clone(p16), { id: 'show2', day: 17, type: 'activity', requested: 1, loadBearing: false }).completions.at(-1).actual)}`);
  console.log('\n--- 统一能量 + 适应 + 年龄 ---');
  console.log(`  能量 0.8→第14天 ${f(p14.reserve)} →第35天 ${f(p35.reserve)} →第60天 ${f(full.reserve)}`);
  console.log(`  适应 第14天 ${f(p14.adaptation)} →第25天 ${f(p25.adaptation)} →第30天 ${f(p30.adaptation)}（停练5天去适应）→第60天 ${f(full.adaptation)}`);
  console.log(`  年龄基线 1→${f(full.age)}；当天疲劳 ${f(full.fatigue)}`);
  console.log('\n--- 脚伤负重修复 ---');
  console.log(`  承重上限 ${f(p16.injury.bearingCap)}→${f(full.injury.bearingCap)}；修复 ${f(p16.injury.repair)}→${f(full.injury.repair)}；疼痛 ${f(full.injury.pain)}`);
  console.log(`  伤处只收负重：负重事件 ${full.injury.charged.length} 条，位移 ${f(full.injury.distance, 2)} m，局部耗能读数 ${f(full.injury.spent, 4)}（统一能量账另扣一次）`);
  console.log('\n--- 慢变量分速恢复 + 周期预测/确认 ---');
  console.log(`  第35天 饱食 ${f(p35.satiation)} / 慢库 ${f(p35.slowSupply)} / 周期估计 ${f(p35.cyclePredict)}`);
  console.log(`  第60天 饱食 ${f(full.satiation)} / 慢库 ${f(full.slowSupply)} / 周期估计 ${f(full.cyclePredict)}（三条分速恢复，周期仍留滞后）`);
  console.log(`  预计日随慢供给调整：${full.predictionInputs.map((p) => p.nextDay).join(', ')}；确认事实 ${full.cycle.periodFacts.length} 条（预测不添加）`);
  const richRun = run({ facts: hist.map((x) => (x.type === 'meal' ? { ...x, gain: 0.2 } : x)), throughDay: 40 });
  console.log(`  同一锚点开/关供给对照：低供给预计日 ${run({ facts: hist, throughDay: 40 }).predictionInputs.at(-1).nextDay}`
    + ` → 足供给 ${richRun.predictionInputs.at(-1).nextDay}`);
  console.log(`  预测日与 compareSupply 同式：${full.predictionInputs.length} 条全部核对；事实 ${full.cycle.periodFacts.map((p) => p.day).join(',')}`);
  console.log(`  能量写入 ${full.energyWrites.length} 条（唯一写者），完成结算 ${full.completions.length} 条，待校正 ${full.pending.length}`);
  const meta = simulateMeta();
  console.log(`\n  状态 ${meta.integration}/生产=${meta.production}/拟合=${meta.fitted}/线上=${meta.online}；回归 ${meta.regression}`);
  console.log('所有系数与读数均为合成设计假设（纯示意），无运行时/临床含义；未做生理拟合，未接线上。');
}
