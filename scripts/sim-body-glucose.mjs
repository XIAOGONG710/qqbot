// 独立内分泌血糖/糖原反馈：循环拥有血葡萄糖池，内分泌只滞后输出胰岛素/胰高血糖素，储备搬肝糖原与肌肉糖原。
// 复用 sim-body-digestion 已 export 的 run() 取每分钟吸收碳水；四路分账、每步守恒、不双扣、不接运行时。
// TDD：断言先于实现写好。合同见 docs/ai拟人化/身体框架/能量储备/02-运作规格.md 第十节。
// 肝乳酸/尿素氮/全身储备不在此脚本范围（后续任务）。
// 跑法：node scripts/sim-body-glucose.mjs
import assert from 'node:assert/strict';
import { run as runDigestion, BASE_EVENTS, near } from './sim-body-digestion.mjs';

const DURATION = 600; // 覆盖餐糖吸收尾段之后的休息回落
const DT = 1;
const CARB_TO_GLUCOSE = 1; // 显式 toy：1 g 吸收碳水 -> 1 g 葡萄糖当量
export const P = {
  B0: 5,            // g，血池初值【设计】量纲：浓度×血容量
  G0: 60,           // g，肝糖原起点，对齐规格第八节
  G_MAX: 100,       // g
  M0: 300,          // g，肌肉糖原初值【设计】真人餐后主要缓冲池 300–400 g，取下限
  M_MAX: 400,       // g，肌肉糖原上限
  K_MPICK: 0.03,    // g/min 每 mU/L 胰岛素超出基线，肌肉从血池摄取的克数【设计】
  K_MUSE: 0.1,      // g/min 每单位活动强度，肌肉糖原分解回血的克数；强度 1 时按此速率
  REST_USE: 0.05,   // g/min【设计】约 72 g/天，非临床值
  ACT_EXTRA: 2,     // 活动时利用倍数增量，只进 utilization
  INS_BASE: 10, GLU_BASE: 50, // mU/L、pg/mL，设计基线
  INS_K: 2, GLU_K: 30,        // 每 g 血糖偏差对应的激素目标增量
  INS_MAX: 60, GLU_MAX: 200,
  LAG: 0.12,        // 内分泌滞后系数（时间常数约 8 min）
  K_STORE: 0.02,    // g/min 每 mU/L 胰岛素超出基线
  K_OUTPUT: 0.0025, // g/min 每 pg/mL 胰高血糖素超出基线
  // 两条「血糖高于基线时的去处」。没有它们，吃进去超过 REST_USE 的碳水只能在血池里堆。
  LIPO_THRESHOLD: 6.5, // g 血池，约 6.5 mmol/L：超过这条线开始转脂肪储存【设计】非临床分流阈值
  K_LIPO: 0.15,        // 每分钟转掉超出阈值的比例
  RENAL_THRESHOLD: 10, // g 血池，约 10 mmol/L：肾糖阈，超过才开始从尿里排【设计】
  K_RENAL: 0.02,       // 每分钟排掉超出阈值的比例
  // 「血糖低了」这一头：胰岛素掉到基线以下时动员脂肪，甘油送肝造糖，游离脂肪酸氧化给肝供能、余量只作读数。
  FAT0: 12000,         // g，脂肪储备初值【设计】按 60 kg、体脂 20% 取 12 kg
  K_LIPOLYSIS: 0.05,   // g/min 每单位「胰岛素低于基线的缺口」分解多少脂肪【设计】
  GLYCEROL_FRACTION: 0.1, // 脂肪分解释放出来的甘油占比，其余为游离脂肪酸【设计】
  // 脂解出的 FFA 另一条出路：就地氧化给肝供能。真人静息氧化约 60–80 g 脂肪/天
  // （550–730 kcal/天），取 0.05 g/min 这个量级；9 kcal/g 是脂肪的标准燃烧值。
  FFA_OX_PER_MIN: 0.05, // g/min，静息脂肪氧化速率【设计】按 72 g/天量级
  ENERGY_PER_G_FAT: 9,  // kcal/g，脂肪氧化供能（标准值）
  // 「血糖低了」的第二条路：肌肉分解释放氨基酸送肝糖异生。60 kg 成人每天糖异生耗氨基酸 40–60 g，
  // 所以日上限取 AMINO_PER_DAY=60 g；K_PROT 决定缺口多大才开始动员。
  K_PROT: 0.04,        // g/min 每 1 g「血糖低于基线的缺口」分解多少肌肉蛋白【设计】非临床速率
  AMINO_PER_DAY: 60,   // g/天，肌肉蛋白分解上限（分时按 1440 min 折算）
  PROTEIN0: 2000,      // g，可动员的肌肉蛋白储量【设计】成人肌肉约 30 kg，饥饿两周损失 1–2 kg 瘦体重，
                       // 这里取 2 kg 作上限：拆得完，但拆完要走很久。上限就是初值，没有蛋白进项。
  // 报警读数沿用本文件 6.5/10 mmol/L 那两条阈值用的 g↔mmol/L 1:1 换算【设计】。
  HYPO_MILD: 3.9,      // mmol/L（=g 血池），报警起点
  HYPO_SEVERE: 3.0,    // mmol/L（=g 血池），报警拉满
};
const ACTIVITY_WINDOWS = [[80, 110]]; // 餐后活动分钟，其余为休息
const NO_ACTIVITY = () => 0;
const activityAt = (t) => (ACTIVITY_WINDOWS.some(([a, b]) => t >= a && t < b) ? 1 : 0);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
// 低血糖报警强度：血糖掉到 3.9 以下开始报警、到 3.0 拉满，只出 0–1 的数。
// 真人这一段是肾上腺素在顶（心慌、出汗、手抖），谁去用它（神经、表情、说话）由上层决定，这里不接线。
export const hypoSeverityOf = (pool) => clamp((P.HYPO_MILD - pool) / (P.HYPO_MILD - P.HYPO_SEVERE), 0, 1);
const peakT = (arr) => arr.reduce((bi, v, i, a) => (v > a[bi] ? i : bi), 0) + 1;

// 被 import 时只暴露下面的纯函数，不跑红灯断言与样例输出。
// 直接 node 运行时 import.meta.main 为真，断言逐字保留、行为与改动前一致。
if (import.meta.main) {
// ===========================================================================
// 红灯：断言先于实现写好。
// ===========================================================================
const digest = runDigestion({ events: BASE_EVENTS, until: DURATION });
const main = simulate({ flows: digest.flows });

// ---- 测试 1：真实流水逐分钟守恒、四路分账、无双扣 ----
assert.equal(main.rows.length, DURATION, `须产出 t=1..${DURATION}`);
for (let t = 1; t <= DURATION; t++) {
  const r = main.rows[t - 1];
  near(r.mealIn, digest.flows[t - 1].absorb.carb * CARB_TO_GLUCOSE, `t=${t} 餐糖逐分钟等于消化吸收碳水`);
  // 守恒把两条去处也算进来：转脂肪的和从尿里排的同样是「离开血池」，不能凭空消失。
  // 转脂进了脂肪池，所以它已经含在 fatStore 里，不再单列；尿糖和脂解（FFA 那份离开）留在左端。
  // 蛋白现在进了账：左端加本分钟的 proteinStore，右端用 PROTEIN0 顶上初始存量。
  // 旧的 + cum.proteolysis 是把它当外部进项；现在 cum.proteolysis = PROTEIN0 − proteinStore，
  // 把 proteinStore 移到左端正好换成 PROTEIN0，蛋白→血那笔就是内部转移，账仍闭合。
  near(r.glucosePool + r.liverGlycogen + r.muscleGlycogen + r.fatStore + r.proteinStore
    + r.cum.excretion + r.cum.lipolysis,
    P.B0 + P.G0 + P.M0 + P.FAT0 + P.PROTEIN0 + r.cum.mealIn + r.cum.glycerolIn - r.cum.utilization,
    `t=${t} 血池+肝糖原+肌肉糖原+脂肪+蛋白守恒`);
  assert.ok(r.lipogenesis >= 0 && r.excretion >= 0, `t=${t} 两条去处不得为负`);
  assert.ok(r.lipogenesis + r.excretion <= r.poolBefore + r.mealIn + r.liverOut - r.storage + 1e-9,
    `t=${t} 去处合计不得超过可用血糖`);
  assert.ok(r.storage <= r.poolBefore + 1e-9, `t=${t} 储存不得超出血糖池`);
  assert.ok(r.liverOut <= r.glyBefore + 1e-9, `t=${t} 肝输出不得超过肝糖原`);
  assert.ok(r.utilization <= r.poolBefore + r.mealIn + r.liverOut - r.storage + 1e-9,
    `t=${t} 利用不得超过可用血糖`);
  assert.ok(!(r.storage > 0 && r.liverOut > 0), `t=${t} 不得同分钟储存与肝输出双扣`);
  assert.ok(r.glucosePool >= -1e-9 && r.liverGlycogen >= -1e-9, `t=${t} 库存不得为负`);
}
near(main.totals.mealIn, digest.state.absorbed.carb, '餐糖合计=消化累计吸收碳水');
near(main.totals.mealIn,
  main.totals.utilization + main.totals.excretion + main.totals.lipolysis
  + (main.state.circulation.glucosePool - P.B0)
  + (main.state.reserve.liverGlycogen - P.G0)
  + (main.state.reserve.muscleGlycogen - P.M0)
  + (main.state.reserve.fatStore - P.FAT0)
  + (main.state.reserve.proteinStore - P.PROTEIN0)
  // 甘油来自脂肪池，仍是餐糖之外的进项，要扣掉；蛋白分解已改成「蛋白池 → 血池」的内部转移，
  // 它同时体现在血池增量和蛋白池减量（proteinStore − PROTEIN0 = −cum.proteolysis）里，
  // 再扣一次 proteolysis 就是双算，所以这一项去掉才闭合。
  - main.totals.glycerolIn,
  '总餐糖进项=组织利用+尿糖+脂解+血池/肝/肌肉/脂肪/蛋白增量−甘油造糖');
assert.ok(main.rows.some((r) => r.storage > 0), '餐后应出现储存');
console.log('[测试1] 真实流水逐分钟守恒、四路分账、无双扣：通过');

// ---- 测试 2：空腹按实际持续分钟与静息消耗，肝糖原支撑 ----
const emptyDigest = runDigestion({ events: [], until: DURATION });
const fast = simulate({ flows: emptyDigest.flows });
near(fast.totals.mealIn, 0, '空腹餐糖为零');
assert.ok(fast.totals.liverOut > 0, '空腹须有肝净输出支撑');
near(fast.totals.liverOut, P.G0 - fast.state.reserve.liverGlycogen, '空腹肝输出=肝糖原净下降');
// 蛋白进账后，proteolysis 是蛋白池搬到血池的内部转移，不再是外部进项。
// 左端加上当前 proteinStore，右端用 PROTEIN0 顶上初始存量：
// proteinStore = PROTEIN0 − cum.proteolysis，两边各换一次，旧的 + cum.proteolysis 就被抵掉，账仍闭合。
near(fast.state.circulation.glucosePool + fast.state.reserve.liverGlycogen + fast.state.reserve.proteinStore,
  P.B0 + P.G0 + P.PROTEIN0 - P.REST_USE * DURATION + fast.totals.glycerolIn,
  '空腹血池+肝糖原+蛋白=初值−实际时长×静息消耗+甘油造糖（非假冒临床值）');
assert.ok(fast.state.circulation.glucosePool > 0, '空腹血池不得归零');
console.log('[测试2] 空腹实际时长×静息消耗、肝输出支撑：通过');

// ---- 测试 3：进餐吸收 + 胰岛素升高 + 储存 ----
assert.ok(main.totals.mealIn > 0, '主场须有餐糖');
const peakInsulin = Math.max(...main.rows.map((r) => r.insulin));
assert.ok(peakInsulin > P.INS_BASE + 1, `餐后胰岛素应高于基线：${peakInsulin.toFixed(2)}`);
assert.ok(main.totals.storage > 0, '餐后须有储存');
const peakGly = Math.max(...main.rows.map((r) => r.liverGlycogen));
assert.ok(peakGly > P.G0 + 1, `餐后肝糖原应自 60 g 上升：${peakGly.toFixed(2)}`);
const storeRow = main.rows.find((r) => r.storage > 0);
assert.ok(storeRow.insulin > P.INS_BASE, '储存须发生在胰岛素高于基线时');
console.log('[测试3] 进餐吸收+胰岛素升高+肝糖原储存：通过');

// ---- 测试 4：饭后活动增加利用；同时刻不运动对照 ----
const active = simulate({ flows: digest.flows, activity: activityAt });
const rest = simulate({ flows: digest.flows, activity: NO_ACTIVITY });
const [aw, ae] = ACTIVITY_WINDOWS[0];
for (let t = 1; t <= DURATION; t++) {
  near(active.rows[t - 1].mealIn, rest.rows[t - 1].mealIn, `t=${t} 活动不改餐糖`);
}
for (let t = aw; t < ae; t++) {
  near(active.rows[t - 1].utilization, P.REST_USE * (1 + P.ACT_EXTRA), `t=${t} 活动利用率`);
  near(rest.rows[t - 1].utilization, P.REST_USE, `t=${t} 休息利用率`);
  assert.ok(active.rows[t - 1].utilization > rest.rows[t - 1].utilization, `t=${t} 活动利用更高`);
}
assert.ok(active.totals.utilization > rest.totals.utilization, '活动累计利用更高');
assert.ok(active.rows[ae - 1].glucosePool < rest.rows[ae - 1].glucosePool, '活动结束时血池更低');
// 断肝输出后两路完全相同，活动差异只能落在利用上
const aNoLiver = simulate({ flows: digest.flows, activity: activityAt, connectLiver: false });
const rNoLiver = simulate({ flows: digest.flows, activity: NO_ACTIVITY, connectLiver: false });
for (let t = 1; t <= DURATION; t++) {
  near(aNoLiver.rows[t - 1].mealIn, rNoLiver.rows[t - 1].mealIn, `t=${t} 断肝对照餐糖相同`);
  near(aNoLiver.rows[t - 1].liverOut, 0, `t=${t} 断肝对照肝输出为零`);
  if (t >= aw && t < ae) {
    assert.ok(aNoLiver.rows[t - 1].utilization > rNoLiver.rows[t - 1].utilization, `t=${t} 断肝对照活动利用更高`);
    assert.ok(aNoLiver.rows[t - 1].glucosePool <= rNoLiver.rows[t - 1].glucosePool + 1e-9,
      `t=${t} 断肝对照活动血池不高于休息`);
  }
}
console.log('[测试4] 饭后活动增加利用、同时刻不运动对照（含断肝隔离）：通过');

// ---- 测试 5：吸收峰后休息逐步回落 ----
const peakIdx = peakT(main.rows.map((r) => r.glucosePool)) - 1;
assert.ok(peakIdx < DURATION - 80, `血池峰值应早于末尾：t=${peakIdx + 1}`);
const b1 = main.rows[peakIdx + 10].glucosePool;
const b2 = main.rows[peakIdx + 40].glucosePool;
const b3 = main.rows[peakIdx + 80].glucosePool;
assert.ok(b2 < b1 && b3 < b2, `休息后应逐步回落：${b1.toFixed(2)} → ${b2.toFixed(2)} → ${b3.toFixed(2)}`);
const afterActivityPeak = peakT(active.rows.map((r) => r.glucosePool));
// 加了转脂和尿糖两条去处以后，血糖在餐后早期就见顶（口服负荷 30–60 分钟达峰），
// 不再像只有组织利用一条出路时那样一路堆到吸收尾段才见顶；这里改约束峰值落在餐后早期。
assert.ok(afterActivityPeak <= 90, `活动主线峰值应落在餐后 90 分钟内：t=${afterActivityPeak}`);
assert.ok(active.rows[afterActivityPeak + 79].glucosePool < active.rows[afterActivityPeak + 9].glucosePool,
  '活动后休息期间血池应从餐后峰值回落');
console.log('[测试5] 吸收峰后休息逐步回落：通过');

// ---- 测试 6：断餐糖/断肝输出对照，证明不是写死曲线 ----
const noMeal = simulate({ flows: digest.flows, connectMeal: false });
near(noMeal.totals.mealIn, 0, '断餐糖：餐糖为零');
assert.ok(noMeal.totals.liverOut > 0, '断餐糖：肝输出补位');
assert.ok(Math.max(...noMeal.rows.map((r) => r.glucosePool))
  < Math.max(...main.rows.map((r) => r.glucosePool)), '断餐糖：血池峰值更低');
const noLiver = simulate({ flows: emptyDigest.flows, connectLiver: false }); // 空腹主场才调用肝输出
near(noLiver.totals.liverOut, 0, '断肝输出：肝净输出为零');
near(noLiver.state.reserve.liverGlycogen, P.G0 + noLiver.totals.storage, '断肝输出：肝糖原只进不出');
assert.ok(noLiver.rows.some((r, i) => r.glucosePool < fast.rows[i].glucosePool - 1e-3),
  '断肝输出：空腹血池轨迹与有肝输出时不同');
console.log('[测试6] 断餐糖/断肝输出对照，轨迹由流量算出：通过');

// ---- 测试 7：极端餐糖护栏，不超库存、不双扣 ----
const hugeFlows = Array.from({ length: DURATION }, (_, i) => ({
  t: i + 1, absorb: { carb: i === 0 ? 1e6 : 0 },
}));
const stress = simulate({ flows: hugeFlows });
for (const r of stress.rows) {
  assert.ok(r.storage <= r.poolBefore + 1e-9, '极端餐糖：储存不超血糖池');
  assert.ok(r.liverGlycogen <= P.G_MAX + 1e-9, '极端餐糖：肝糖原不超上限');
  assert.ok(r.glucosePool >= -1e-9, '极端餐糖：血池非负');
  assert.ok(!(r.storage > 0 && r.liverOut > 0), '极端餐糖：不双扣');
}
console.log('[测试7] 极端餐糖护栏（库存/上限/双扣）：通过');

// ---- 测试 8：饿两天，肝糖原见底后靠糖异生兜住血糖 ----
const fast2dFlows = Array.from({ length: 2880 }, (_, i) => ({ t: i + 1, absorb: { carb: 0 } }));
const fast2d = simulate({ flows: fast2dFlows });
const glucoseMin2d = Math.min(...fast2d.rows.map((r) => r.glucosePool));
// 真人饿两天空腹血糖稳在 3.5–4.5 之间（Marliss 1970 一类饥饿研究），不该掉进 3.9 以下的报警区。
// 掉到 3.5 以下说明造糖跟不上静息消耗，那是造糖这一头还缺东西。
assert.ok(glucoseMin2d >= 3.5, `饿两天血糖全程不得低于 3.5：${glucoseMin2d.toFixed(3)}`);
const emptyIdx = fast2d.rows.findIndex((r) => r.liverGlycogen <= 1e-9);
assert.ok(emptyIdx >= 0, '饿两天肝糖原应见底');
for (let i = emptyIdx; i < fast2d.rows.length; i++) {
  near(fast2d.rows[i].liverGlycogen, 0, `t=${i + 1} 肝糖原见底后不再下降`);
}
assert.ok(fast2d.totals.proteolysis > 0, '饿两天须有肌肉蛋白分解造糖');
const protBefore = fast2d.rows.slice(0, emptyIdx).reduce((s, r) => s + r.proteolysis, 0) / Math.max(1, emptyIdx);
const protAfter = fast2d.rows.slice(emptyIdx).reduce((s, r) => s + r.proteolysis, 0) / (fast2d.rows.length - emptyIdx);
// 肝糖原还在时缺口只有零点几克（肝输出在顶），见底后缺口拉大、速率接近日上限；
// 实测约 2.5 倍，这里取 2 倍作「明显变快」的下界，不把阈值贴到实测值上。
assert.ok(protAfter > protBefore * 2,
  `肝糖原见底后蛋白分解应明显变快：${protBefore.toFixed(5)} → ${protAfter.toFixed(5)} g/min`);
// 扛住了就不该报警：这是「身体自调节成功」的反面证据，比触发报警更难做对。
assert.equal(fast2d.totals.hypoMinutes, 0,
  `饿两天血糖全程在 ${glucoseMin2d.toFixed(2)} 以上，不该进报警区`);
const track = [0, 360, 720, 1080, 1440, 1800, 2160, 2520, 2880]
  .map((m) => `t=${m}:${(m === 0 ? P.B0 : fast2d.rows[m - 1].glucosePool).toFixed(2)}`);
console.log(`[测试8] 饿两天血糖轨迹（每 6 h）：${track.join('  ')}；全程最低 ${glucoseMin2d.toFixed(2)}、`
  + `未进报警区（阈值 ${P.HYPO_MILD}）；肝糖原见底 t=${emptyIdx + 1}；`
  + `蛋白分解均速 ${protBefore.toFixed(5)}→${protAfter.toFixed(5)} g/min，累计 ${fast2d.totals.proteolysis.toFixed(2)} g`);

// ---- 测试 9：报警读数只在 0–1，正常吃饱不报 ----
near(hypoSeverityOf(P.HYPO_MILD), 0, `血糖 ${P.HYPO_MILD} 不报警`);
near(hypoSeverityOf((P.HYPO_MILD + P.HYPO_SEVERE) / 2), 0.5, '血糖 3.45 报警半程');
near(hypoSeverityOf(P.HYPO_SEVERE), 1, `血糖 ${P.HYPO_SEVERE} 报警拉满`);
for (const r of fast2d.rows) {
  assert.ok(r.hypoSeverity >= 0 && r.hypoSeverity <= 1, `t=${r.t} 报警强度须在 0–1`);
  near(r.hypoSeverity, hypoSeverityOf(r.glucosePool), `t=${r.t} 报警读数取本步血池`);
}
assert.equal(main.totals.hypoMinutes, 0, '正常吃饱的场景不报警');
console.log('[测试9] 报警阈值 3.9→0 / 3.45→0.5 / 3.0→1，正常餐无报警：通过');

// ---- 测试 10：断掉肝输出，糖异生独自兜底的上限在哪 ----
// 这一条量的是「造糖这条路的力气」：肝一点都不出糖时，蛋白分解要顶多少、血糖还能稳在几。
// 结果是它顶得住（血糖仍 4.0 附近、蛋白累计翻倍），所以报警读数在这两个场景里都亮不起来——
// 这是模型的自调节偏强，不是读数写错了。要让报警亮，得等真有低血糖来源（见 ADR 里的欠项）。
const noLiver2d = simulate({ flows: fast2dFlows, connectLiver: false });
const noLiverMin = Math.min(...noLiver2d.rows.map((r) => r.glucosePool));
assert.ok(noLiverMin >= 3.5, `断肝两天血糖仍应撑在 3.5 以上：${noLiverMin.toFixed(3)}`);
assert.ok(noLiver2d.totals.proteolysis > fast2d.totals.proteolysis * 1.5,
  `断肝后蛋白分解应顶上来：${fast2d.totals.proteolysis.toFixed(2)} → ${noLiver2d.totals.proteolysis.toFixed(2)} g`);
console.log(`[测试10] 断肝两天：血糖最低 ${noLiverMin.toFixed(2)}、仍不进报警区；`
  + `蛋白累计 ${fast2d.totals.proteolysis.toFixed(2)} → ${noLiver2d.totals.proteolysis.toFixed(2)} g（多顶了 `
  + `${(noLiver2d.totals.proteolysis - fast2d.totals.proteolysis).toFixed(2)} g）`);

// ---- 测试 11：蛋白拆完就没了，报警才亮 ----
// 100 g 在「空腹两天」里只拆得掉 66.46 g（与测试 8 同速），还轮不到耗尽；先把这个实测事实钉住，
// 再把空腹窗口延长到 4320 min，让蛋白真的见底，验「拆完 → 造糖停 → 血糖掉 → 报警亮」。
const lowProt2d = simulate({ flows: fast2dFlows, initial: { reserve: { proteinStore: 100 } } });
near(lowProt2d.state.reserve.proteinStore, 100 - lowProt2d.totals.proteolysis, '两天窗口蛋白只减不增');
assert.equal(lowProt2d.totals.hypoMinutes, 0, '100 g 撑得住两天，两天窗口不该报警');
const drainedFlows = Array.from({ length: 4320 }, (_, i) => ({ t: i + 1, absorb: { carb: 0 } }));
const drained = simulate({ flows: drainedFlows, initial: { reserve: { proteinStore: 100 } } });
const emptyProtIdx = drained.rows.findIndex((r) => r.proteinStore <= 1e-9);
assert.ok(emptyProtIdx >= 0, `100 g 蛋白应被拆完：proteinMin=${drained.totals.proteinMin.toFixed(2)}`);
near(drained.totals.proteolysis, 100, '蛋白累计分解恰等于初始储量 100 g');
near(drained.totals.proteinMin, 0, '全程最低蛋白储量归零');
// 见底那一步还在拆最后一点（proteolysis = 当时剩下的蛋白），从下一步起才一滴也出不来。
for (let i = emptyProtIdx; i < drained.rows.length; i++) {
  near(drained.rows[i].proteinStore, 0, `t=${i + 1} 蛋白见底后不再为负`);
  assert.ok(drained.rows[i].proteolysis >= 0, `t=${i + 1} proteolysis 不得为负`);
}
for (let i = emptyProtIdx + 1; i < drained.rows.length; i++) {
  near(drained.rows[i].proteolysis, 0, `t=${i + 1} 蛋白见底后 proteolysis 归零`);
}
// 耗尽之前血糖靠蛋白+甘油顶住，不报警；耗尽之后血池失去这份进项，持续下掉。
assert.ok(drained.rows.slice(0, emptyProtIdx).every((r) => r.hypoSeverity === 0),
  '蛋白没拆完前不该报警');
const gluAtDrain = drained.rows[emptyProtIdx].glucosePool;
const gluAtEnd = drained.state.circulation.glucosePool;
assert.ok(gluAtEnd < gluAtDrain - 0.5, `蛋白耗尽后血糖应继续下掉：${gluAtDrain.toFixed(2)} → ${gluAtEnd.toFixed(2)}`);
const firstAlarmIdx = drained.rows.findIndex((r) => r.hypoSeverity > 0);
const fullAlarmIdx = drained.rows.findIndex((r) => r.hypoSeverity >= 1 - 1e-9);
assert.ok(firstAlarmIdx > emptyProtIdx, `报警首次须晚于蛋白耗尽：t=${firstAlarmIdx + 1}`);
assert.ok(fullAlarmIdx >= firstAlarmIdx, `报满须晚于报警首次：t=${fullAlarmIdx + 1}`);
assert.ok(drained.totals.hypoMinutes > 0, `报警累计分钟须大于零：${drained.totals.hypoMinutes}`);
const afterDrainTrack = [0, 60, 120, 240, 360, 480, 600]
  .filter((m) => emptyProtIdx + m < drained.rows.length)
  .map((m) => `t=${emptyProtIdx + 1 + m}:${drained.rows[emptyProtIdx + m].glucosePool.toFixed(2)}`);
console.log(`[测试11] 蛋白 100 g：空腹两天只拆 ${lowProt2d.totals.proteolysis.toFixed(2)} g（未耗尽、不报警）；`
  + `延长空腹后 t=${emptyProtIdx + 1} 蛋白耗尽；耗尽后血糖 ${afterDrainTrack.join('  ')}；`
  + `报警首次 t=${firstAlarmIdx + 1}、报满 t=${fullAlarmIdx + 1}、报警累计 ${drained.totals.hypoMinutes} min`);

// ---- 测试 12：蛋白充足是对照，报警只在储备真的没了的时候亮 ----
const fullProt = simulate({ flows: fast2dFlows, initial: { reserve: { proteinStore: P.PROTEIN0 } } });
assert.equal(fullProt.totals.hypoMinutes, 0, '蛋白充足空腹两天不该报警');
assert.deepEqual(fullProt.totals, fast2d.totals, '显式传满额初值与不传 initial 行为逐位一致');
console.log(`[测试12] 蛋白充足 ${P.PROTEIN0} g 空腹两天：蛋白最低 ${fullProt.totals.proteinMin.toFixed(2)} g、`
  + `累计分解 ${fullProt.totals.proteolysis.toFixed(2)} g、血糖最低 ${Math.min(...fullProt.rows.map((r) => r.glucosePool)).toFixed(2)}、`
  + `报警累计 ${fullProt.totals.hypoMinutes} min`);

// ---- 测试 13：糖异生能力因子（task-glucose-cortisol）----
// 主线场景血糖全程 4.60~9.23 g、不低于 1；因子 2 时每分钟蛋白分解仍在既有日上限护栏内。
const factorBase = simulate({ flows: digest.flows });
// 缺省逐位相同：钉住血糖峰值、肝糖原终值、蛋白累计
assert.equal(Math.max(...factorBase.rows.map((r) => r.glucosePool)), 9.229387748781503,
  '缺省因子：血糖峰值与改动前逐位相同');
assert.equal(factorBase.state.reserve.liverGlycogen, 65.77983920081559,
  '缺省因子：肝糖原终值与改动前逐位相同');
assert.equal(factorBase.totals.proteolysis, 5.0732153480963404,
  '缺省因子：蛋白累计与改动前逐位相同');
// 因子生效：用 4.5 g 起始的 20 分钟短窗。窗口短是因为闭环会负反馈：新糖把血池抬高、
// 缺口被磨平后两条路自己会收敛（长窗稳态比值只有 10/7），短窗才量得到因子本身的力气。
// 这 20 分钟血糖全程 ≥4.4 g（不低于 1），且每分钟蛋白分解不撞既有日上限护栏。
const factorFastingFlows = Array.from({ length: 20 }, (_, i) => ({ t: i + 1, absorb: { carb: 0 } }));
const factorLowInit = { circulation: { glucosePool: 4.5 } };
const factorBaseFast = simulate({ flows: factorFastingFlows, initial: factorLowInit });
const factorTwoFast = simulate({ flows: factorFastingFlows, initial: factorLowInit, gluconeogenesisFactor: 2 });
assert.ok(Math.min(...factorTwoFast.rows.map((r) => r.glucosePool)) >= 1,
  '因子 2 场景血糖全程不低于 1');
assert.ok(factorTwoFast.totals.proteolysis > factorBaseFast.totals.proteolysis * 1.5,
  `因子 2 蛋白累计须至少多 50%：${factorBaseFast.totals.proteolysis.toFixed(3)} → ${factorTwoFast.totals.proteolysis.toFixed(3)} g`);
console.log(`[测试13] 糖异生因子：缺省逐位不变、因子 2 蛋白累计 ${factorBaseFast.totals.proteolysis.toFixed(3)} → `
  + `${factorTwoFast.totals.proteolysis.toFixed(3)} g：通过`);

// ---- 输出 ----
const range = (key) => {
  const xs = main.rows.map((r) => r[key]);
  return `${Math.min(...xs).toFixed(2)}~${Math.max(...xs).toFixed(2)}`;
};
console.log('\n--- 真实运行（消化 → 血糖/肝糖原，%d min）---', DURATION);
console.log(`  餐糖进项 ${main.totals.mealIn.toFixed(2)} g（=消化吸收碳水），肝净输出 ${main.totals.liverOut.toFixed(2)} g，储存 ${main.totals.storage.toFixed(2)} g，组织利用 ${main.totals.utilization.toFixed(2)} g`);
console.log(`  血池 ${range('glucosePool')} g（初值 ${P.B0}），肝糖原 ${range('liverGlycogen')} g（初值 ${P.G0}，上限 ${P.G_MAX}）`);
console.log(`  肌肉糖原 ${range('muscleGlycogen')} g（初值 ${P.M0}，上限 ${P.M_MAX}；肌肉摄取 ${main.totals.musclePick.toFixed(2)} g，活动分解 ${main.totals.muscleUse.toFixed(2)} g）`);
console.log(`  胰岛素 ${range('insulin')} mU/L（基线 ${P.INS_BASE}），胰高血糖素 ${range('glucagon')} pg/mL（基线 ${P.GLU_BASE}）`);
console.log(`  活动分钟 ${aw}..${ae - 1}：利用 ${(P.REST_USE * (1 + P.ACT_EXTRA)).toFixed(3)} vs 休息 ${P.REST_USE.toFixed(3)} g/min；活动累计利用 ${active.totals.utilization.toFixed(2)} > 休息 ${rest.totals.utilization.toFixed(2)} g`);
console.log(`  断餐糖峰值 ${Math.max(...noMeal.rows.map((r) => r.glucosePool)).toFixed(2)} g < 主场 ${Math.max(...main.rows.map((r) => r.glucosePool)).toFixed(2)} g；断肝输出（空腹）肝糖原 ${noLiver.state.reserve.liverGlycogen.toFixed(2)} g（只进不出）`);
console.log(`  空腹 ${DURATION} min：肝输出 ${fast.totals.liverOut.toFixed(2)} g = G0−G ${(P.G0 - fast.state.reserve.liverGlycogen).toFixed(2)} g；静息利用 ${(P.REST_USE * DURATION).toFixed(2)} g`);
console.log(`  脂肪储备 ${range('fatStore')} g（初值 ${P.FAT0}），累计脂解 ${main.totals.lipolysis.toFixed(2)} g，累计 FFA ${main.totals.ffaRelease.toFixed(2)} g`);
}

// ===========================================================================
// 实现（函数声明提升，红灯段可先行调用）
// ===========================================================================
export function newState() {
  return {
    circulation: { glucosePool: P.B0 },   // 循环拥有血池
    endocrine: { insulin: P.INS_BASE, glucagon: P.GLU_BASE }, // 只输出控制
    reserve: {
      liverGlycogen: P.G0,                // 肝糖原，本模块写者
      muscleGlycogen: P.M0,               // 肌肉糖原，本模块第三池
      fatStore: P.FAT0,                   // 脂肪储备，本模块第四池
      proteinStore: P.PROTEIN0,           // 可动员的肌肉蛋白储备，本模块第五池；只出不进
    },
  };
}

export function simulate({ flows, activity = NO_ACTIVITY, connectMeal = true, connectLiver = true, initial,
  gluconeogenesisFactor = 1 } = {}) {
  assert.ok(Array.isArray(flows) && flows.length > 0, '须传入消化流水');
  const st = newState();
  // 初始覆盖：只改传进来的键，其余保持 newState() 的默认值；不传 initial 时行为逐位不变。
  // 用键名白名单挡住拼写错误，否则一个错键会静默造出一个新池子，守恒式就漏账。
  if (initial) {
    for (const zone of ['circulation', 'reserve']) {
      const patch = initial[zone];
      if (!patch) continue;
      for (const [key, value] of Object.entries(patch)) {
        assert.ok(Object.hasOwn(st[zone], key), `initial.${zone}.${key} 不是已知状态键`);
        st[zone][key] = value;
      }
    }
  }
  assert.ok(st.circulation.glucosePool >= 0, '初始血池非负');
  assert.ok(st.reserve.liverGlycogen >= 0 && st.reserve.liverGlycogen <= P.G_MAX, '初始肝糖原须在 0~上限');
  assert.ok(st.reserve.muscleGlycogen >= 0 && st.reserve.muscleGlycogen <= P.M_MAX, '初始肌肉糖原须在 0~上限');
  assert.ok(st.reserve.fatStore >= 0, '初始脂肪储备非负');
  assert.ok(st.reserve.proteinStore >= 0 && st.reserve.proteinStore <= P.PROTEIN0, '初始蛋白储备须在 0~上限');
  const rows = [];
  const totals = { mealIn: 0, liverOut: 0, storage: 0, musclePick: 0, muscleUse: 0, utilization: 0,
    lipolysis: 0, ffaRelease: 0, fatEnergy: 0, glycerolIn: 0, proteolysis: 0,
    proteinMin: st.reserve.proteinStore, hypoMinutes: 0 };
  for (let t = 1; t <= flows.length; t++) {
    const row = advance(st, flows[t - 1], t, activity, connectMeal, connectLiver, totals, null, gluconeogenesisFactor);
    totals.proteinMin = Math.min(totals.proteinMin, st.reserve.proteinStore);
    rows.push(row);
  }
  return { state: st, rows, totals };
}

// gluconeogenesisFactor 只放大「造新糖」的两条路（蛋白分解、甘油），缺省 1 时乘数恰为 1、逐位等价。
// 糖原分解与胰岛素/胰高血糖素不受它影响；它的新名字放在第 9 个参数，前 8 个调用点（含 day.mjs）不用改。
export function advance(st, flow, t, activity, connectMeal, connectLiver, totals, hepatic = null, gluconeogenesisFactor = 1) {
  assert.equal(flow.t, t, `流水时刻错位：${flow.t} vs ${t}`);
  const poolBefore = st.circulation.glucosePool;
  const glyBefore = st.reserve.liverGlycogen;
  const mBefore = st.reserve.muscleGlycogen;

  // 餐糖进血：与肝输出分列，断开时置 0
  const mealIn = connectMeal ? flow.absorb.carb * CARB_TO_GLUCOSE : 0;
  assert.ok(Number.isFinite(mealIn) && mealIn >= 0, `t=${t} 餐糖须为有限非负数`);

  // 内分泌只按血糖偏差滞后输出控制，不直接搬糖
  const insTarget = clamp(P.INS_BASE + P.INS_K * (poolBefore - P.B0), 0, P.INS_MAX);
  const gluTarget = clamp(P.GLU_BASE + P.GLU_K * (P.B0 - poolBefore), 0, P.GLU_MAX);
  st.endocrine.insulin += (insTarget - st.endocrine.insulin) * P.LAG;
  st.endocrine.glucagon += (gluTarget - st.endocrine.glucagon) * P.LAG;
  const insulin = st.endocrine.insulin;
  const glucagon = st.endocrine.glucagon;
  const insDrive = Math.max(0, insulin - P.INS_BASE);
  const gluDrive = Math.max(0, glucagon - P.GLU_BASE);

  // 脂肪动员：只在胰岛素掉到基线以下（空腹/餐间）非零；餐后胰岛素高时 insGap 为零。
  const fatBefore = st.reserve.fatStore;
  const insGap = Math.max(0, P.INS_BASE - insulin);
  const lipolysis = Math.min(fatBefore, P.K_LIPOLYSIS * insGap);
  const glycerolIn = lipolysis * P.GLYCEROL_FRACTION * gluconeogenesisFactor; // 甘油进肝的糖异生入口，最终进血池
  // 脂解出来的 FFA 有一部分就地氧化给肝供能：只用本次脂解的产出，不动脂肪池本金，
  // 脂肪池的增减仍只由 lipogenesis / lipolysis 决定。每分钟给肝的能量 = 氧化克数 × 9 kcal/g。
  const ffaOxidized = Math.min(lipolysis, P.FFA_OX_PER_MIN * DT);
  const fatEnergyKcalPerMin = ffaOxidized * P.ENERGY_PER_G_FAT; // kcal/min，每分钟给肝的能量
  // 原来整份 FFA 只作读数，现在扣掉被氧化的部分：余下的才是「未氧化、仅读出」的 FFA，不参与利用计算。
  const ffaRelease = lipolysis - ffaOxidized;

  // 血糖掉到基线以下时，肌肉分解释放氨基酸，进肝的糖异生入口；每天封顶 AMINO_PER_DAY。
  // 蛋白现在进了账：第 3 个参数是本步开始时蛋白池里还剩多少，拆完就一滴也出不来。
  // 【设计】换算：1 g 蛋白 → 1 g 葡萄糖（真实约 0.6，取 1 是为了守恒式干净），蛋白池只减不增。
  const proteinBefore = st.reserve.proteinStore;
  const gluGap = Math.max(0, P.B0 - poolBefore);
  const proteolysis = Math.min(P.AMINO_PER_DAY / 1440 * gluconeogenesisFactor,
    P.K_PROT * gluGap * gluconeogenesisFactor, proteinBefore);
  const newProtein = proteinBefore - proteolysis;
  // 上限随糖异生能力因子一起放大：皮质醇高时允许拆得更多，因子 1 时等于原来的日上限。
  assert.ok(proteolysis >= 0 && proteolysis <= P.AMINO_PER_DAY / 1440 * gluconeogenesisFactor + 1e-9,
    `t=${t} 蛋白分解须非负且不超日上限`);
  assert.ok(newProtein >= -1e-9, `t=${t} 蛋白储备为负：${newProtein}`);

  // 互补：肝储存与肝输出同一步只留一个（防双扣）；肌肉不是肝，断肝时照常摄糖。
  let storage = 0;
  let musclePick = 0;
  let liverOut = 0;
  if (insDrive > 0) {
    storage = Math.min(poolBefore, P.K_STORE * insDrive, P.G_MAX - glyBefore);
    // 肌肉摄糖：先扣掉肝已取走的，再按胰岛素超出基线取，同时留出肌肉糖原剩余容量。
    musclePick = Math.min(poolBefore - storage, P.K_MPICK * insDrive, P.M_MAX - mBefore);
  } else if (gluDrive > 0) {
    liverOut = Math.min(glyBefore, P.K_OUTPUT * gluDrive);
  }
  if (!connectLiver) liverOut = 0;
  storage = Math.max(0, storage);
  musclePick = Math.max(0, musclePick);
  liverOut = Math.max(0, liverOut);
  assert.ok(storage <= poolBefore + 1e-9, `t=${t} 储存超出血糖池`);
  assert.ok(storage + musclePick <= poolBefore + 1e-9, `t=${t} 肝与肌肉摄糖合计超出血糖池`);
  assert.ok(liverOut <= glyBefore + 1e-9, `t=${t} 肝输出超出肝糖原`);
  assert.ok(!(storage > 0 && liverOut > 0), `t=${t} 储存与肝输出双扣`);

  // 新生糖直接储存只占肝糖原剩余容量，满仓部分同一步流入血糖池。
  const { lactateIn = 0, aminoIn = 0, toStorage = 0 } = hepatic ?? {};
  assert.ok([lactateIn, aminoIn, toStorage].every((value) => Number.isFinite(value) && value >= 0),
    `t=${t} 肝产糖各入口须为有限非负数`);
  const directStorage = Math.min(toStorage, Math.max(0, P.G_MAX - (glyBefore + storage - liverOut)));
  const storageOverflow = toStorage - directStorage;
  // lactateIn / aminoIn / toStorage 是外部（肝模型）传进来的；proteolysis 和 glycerolIn 是体内储备
  // （蛋白池 / 脂肪池）搬到血池的内部转移。四者都进同一条糖异生入口，但来源不同，不能混成一个变量。
  // hepaticIn 保留 proteolysis 是因为血池确实收到这份糖；守恒式里另用 newProtein/proteinBefore 把它
  // 记成内部转移，不再当外部进项，两处口径不同，不能重复相加。
  const hepaticIn = lactateIn + aminoIn + proteolysis + glycerolIn + storageOverflow;

  // 肌肉糖原只在活动时分解，补进血池：肝产糖之外的另一个进项，静息时 activity=0 一点不动。
  const mUse = Math.min(mBefore, P.K_MUSE * activity(t));
  // 活动只进组织实际利用；断肝/断餐都不动这一路
  const available = poolBefore + mealIn + hepaticIn + liverOut + mUse - storage - musclePick;
  assert.ok(available >= -1e-9, `t=${t} 可用血糖为负`);
  const useRate = P.REST_USE * (1 + P.ACT_EXTRA * activity(t)) * DT;
  const utilization = Math.min(Math.max(available, 0), useRate);

  // 出口一：血糖高过阈值，多出来的按比例转成脂肪储存（不发散，也不凭空消失）
  const afterUse = Math.max(available, 0) - utilization;
  const lipogenesis = Math.min(afterUse, Math.max(0, afterUse - P.LIPO_THRESHOLD) * P.K_LIPO);
  // 出口二：血糖高过肾糖阈，多出来的从尿里排
  const afterLipo = afterUse - lipogenesis;
  const excretion = Math.min(afterLipo, Math.max(0, afterLipo - P.RENAL_THRESHOLD) * P.K_RENAL);

  const newPool = afterLipo - excretion;
  // 用本步算完的血池取报警强度，而不是上一步的 poolBefore。
  const hypoSeverity = hypoSeverityOf(newPool);
  const newGly = glyBefore + storage + directStorage - liverOut;
  const newM = mBefore + musclePick - mUse;
  // 脂肪池两头都动：转脂进来的加上，脂解出去的减掉。
  // 甘油那一份经 hepaticIn 回到血池，游离脂肪酸那一份离开被跟踪的池子（只作 FFA 读数）。
  const newFat = fatBefore + lipogenesis - lipolysis;
  assert.ok(newPool >= -1e-9, `t=${t} 血池为负`);
  assert.ok(newGly >= -1e-9 && newGly <= P.G_MAX + 1e-9, `t=${t} 肝糖原越界：${newGly}`);
  assert.ok(newM >= -1e-9 && newM <= P.M_MAX + 1e-9, `t=${t} 肌肉糖原越界：${newM}`);
  assert.ok(newFat >= -1e-9, `t=${t} 脂肪储备为负：${newFat}`);
  // 血↔肌的摄取与分解都是内部转移：musclePick 和 mUse 在 available 与 newM 中一进一出相消。
  // 脂肪池少了整份 lipolysis，其中甘油经 hepaticIn 回到血池、FFA 不再回来；右端 hepaticIn 已含甘油，
  // 左端补一份 lipolysis 抵消 newFat 里的扣减，守恒式才闭合。
  // 转脂（lipogenesis）已经在 newFat 里，不再单列；尿糖（excretion）是真正离开的，留在左端。
  // 蛋白池少了 proteolysis（左端 newProtein = proteinBefore − proteolysis），这份糖经 hepaticIn 进了血池。
  // 右端 hepaticIn 里那笔 proteolysis 必须减掉：它是内部转移，不是外部进项；只减这一笔、不动 hepaticIn，
  // 免得血池那一侧的进项被重复算成两份。净效果是右端多一个 proteinBefore，恰与左端减掉的 proteolysis 相消。
  near(newPool + newGly + newM + newFat + newProtein + excretion + lipolysis,
    poolBefore + glyBefore + mBefore + fatBefore + proteinBefore + mealIn + hepaticIn + directStorage
    - utilization - proteolysis, `t=${t} 单步守恒`);

  st.circulation.glucosePool = newPool;
  st.reserve.liverGlycogen = newGly;
  st.reserve.muscleGlycogen = newM;
  st.reserve.fatStore = newFat;
  st.reserve.proteinStore = newProtein;
  totals.mealIn += mealIn;
  totals.liverOut += liverOut;
  totals.storage += storage;
  totals.utilization += utilization;
  // day 场景自带 totals 初值没有这两项，用 ?? 兼容，不改它的初始化。
  totals.musclePick = (totals.musclePick ?? 0) + musclePick;
  totals.muscleUse = (totals.muscleUse ?? 0) + mUse;
  totals.lipogenesis = (totals.lipogenesis ?? 0) + lipogenesis;
  totals.excretion = (totals.excretion ?? 0) + excretion;
  totals.lipolysis = (totals.lipolysis ?? 0) + lipolysis;
  totals.ffaRelease = (totals.ffaRelease ?? 0) + ffaRelease;
  totals.fatEnergy = (totals.fatEnergy ?? 0) + fatEnergyKcalPerMin;
  totals.glycerolIn = (totals.glycerolIn ?? 0) + glycerolIn;
  totals.proteolysis = (totals.proteolysis ?? 0) + proteolysis;
  totals.hypoMinutes = (totals.hypoMinutes ?? 0) + (hypoSeverity > 0 ? 1 : 0);

  if (hepatic) {
    totals.lactateIn = (totals.lactateIn ?? 0) + lactateIn;
    totals.aminoIn = (totals.aminoIn ?? 0) + aminoIn;
    totals.directStorage = (totals.directStorage ?? 0) + directStorage;
    totals.storageOverflow = (totals.storageOverflow ?? 0) + storageOverflow;
  }
  const cum = { ...totals };
  return {
    t, mealIn, liverOut, storage, musclePick, muscleUse: mUse, utilization, lipogenesis, excretion, insulin, glucagon,
    lipolysis, ffaRelease, proteolysis, hypoSeverity,
    fatEnergyKcalPerMin, // kcal/min，本次脂解出的 FFA 氧化后每分钟给肝的能量
    ...(hepatic && { lactateIn, aminoIn, directStorage, storageOverflow }),
    poolBefore, glyBefore, mBefore, glucosePool: newPool, liverGlycogen: newGly, muscleGlycogen: newM,
    fatStore: newFat, proteinStore: newProtein, cum,
  };
}
