// 喝一杯水：消化 → 循环 → 泌尿 三段链的最小验证脚本
// 用途：改身体框架任何一段的公式后，跑它看账平不平、曲线形状对不对。
// 不是实现，是纸面验算的自动化版本；参数全部取自 docs/ai拟人化/身体框架/ 下的文档。
// 渗透压/ADH/尿率曲线只作形状对照，不是临床校准，不当验收阈值。
// 跑法：node scripts/sim-body-drink.mjs
//
// v6（2026-12-03）：拆掉净血浆代理，改用真实可用体液余额的守恒分区（中心池 + 其余池）
// 驱动渗透压；吸收按原比例入池、产尿由其余池按比例回补、两池只做等量转移，消除第 45 分钟假反冲。
// v5（2026-12-03）：水量总账与血浆净代理拆成两本。胃排空 95% 吸收、5% 留肠池；
// 产尿是体液→膀胱的内部转移，只有显式排尿事实（第 100 分钟，行为确认）才记实际排出；
// 确认前不按容量自动清空。t=0 是快照，1..180 正好 180 步。
// 三路 ADH 与全部参数照旧（v4），血浆净代理只驱动曲线、不进水量总账。
// v4（2026-12-02）：ADH 改为三路输入——渗透压主通路 × 容量抑制 × 胃肠抑制，
// 公式与 docs/ai拟人化/身体框架/内分泌系统/02-运作规格.md 第七节一致。
// 权重 w_volume / w_gut 为拟合初值（实测值待查），调参过程记在第七节。
// v3 基线：尿率峰 6.5 ml/min @16 min；真人 8–10 ml/min @30–60 min。
import assert from 'node:assert/strict';

const DT = 1;
const T_HALF_WATER = 12;
const PLASMA_ML = 3000;
const OSM_BASE = 290;
const GFR = 125;
const K_PLASMA_SHARE = 0.18;
const T_REBALANCE = 30;
const ADH_TAU = 15;

// ADH 三路输入：渗透压主通路（斜率 0.8 是脚本原值，本次不动）
//   × 容量抑制 × 胃肠抑制；两个权重是拟合初值，实测值待查（见 02 第七节）。
//   W_VOLUME = 4.0：按"扩张 25% 完全抑制、10% 抑制四成"从端点反推，不是实测。
const W_VOLUME = 4.0;
const W_GUT = 0.9;
const GUT_FULL_ML = 90;

const ABSORB_SHARE = 0.95; // 胃排空后 95% 吸收，5% 留肠池
const BLADDER0 = 100; // 初始膀胱是快照，不是本次摄入
const VOID_MINUTE = 100; // 显式模拟排尿事实（行为确认）
const STEPS = 180;
const TOL = 1e-6;

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const reabsAt = (adh) =>
  Math.min(0.995, Math.max(0.80, 0.90 + 0.095 / (1 + Math.exp(-(adh - 0.25) / 0.12))));
const adhOsmAt = (osm) => 1 / (1 + Math.exp(-(osm - 290) / 0.8));

const URINE_BASE = GFR * (1 - reabsAt(adhOsmAt(OSM_BASE)));

function simulate(voidMinute, drinkMl = 500) {
  let stomach = 0;
  let gut = 0;
  let available = 0; // 可用体液：真实水量余额，只由吸收(+)/产尿(-)驱动
  // 把 available 守恒分区：中心池偏差 + 其余池偏差 = available。
  // 渗透压只认中心池的水与固定参考溶质，不再用「只收 18% 吸收水却被扣 100% 尿」的净代理。
  let central = 0; // 中心池相对基线的水
  let peripheral = 0; // 其余池相对基线的水
  let bladder = BLADDER0;
  let voidedMl = 0; // 实际排出：只由行为确认的排尿写入
  let urineTotal = 0; // 累计产尿：从可用体液转入膀胱的量
  let intakeTotal = 0;
  let overCapacitySteps = 0;
  let adhNorm = adhOsmAt(OSM_BASE);
  let maxErrWhole = 0;
  let maxErrBladder = 0;
  let maxErrPool = 0;

  // t=0 是快照，不推进任何一步
  const rows = [
    {
      t: 0,
      stomach,
      osm: OSM_BASE,
      adhNorm,
      urineRate: URINE_BASE,
      bladder,
      central,
    },
  ];

  for (let t = 1; t <= STEPS; t += DT) {
    if (t <= 3) {
      const sip = (drinkMl / 3) * DT;
      stomach += sip;
      intakeTotal += sip;
    }

    const empty = stomach * (1 - Math.pow(2, -DT / T_HALF_WATER));
    stomach -= empty;
    const absorbed = empty * ABSORB_SHARE;
    gut += empty * (1 - ABSORB_SHARE); // 5% 未吸收水留肠池，不再凭空消失
    available += absorbed;
    // 饮水吸收按原比例进两个池（18% 中心 / 82% 其余），总水量守恒。
    central += absorbed * K_PLASMA_SHARE;
    peripheral += absorbed * (1 - K_PLASMA_SHARE);

    // 再分布：中心池多余的水按原 30 分钟半衰期等量移到其余池，只转移不增减。
    const redistributed = central * (1 - Math.pow(2, -DT / T_REBALANCE));
    central -= redistributed;
    peripheral += redistributed;

    // 中心浓度 = 固定参考溶质 / 本池水（纯水场景约化；溶质不随水增减）。
    const osm = (OSM_BASE * PLASMA_ML) / (PLASMA_ML + central);
    // 容量：中心池净增水 / 基线血浆容量（低压容量感受器的纸面代理，0–1）
    const volumeExpansion = clamp01(central / PLASMA_ML);
    // 胃肠：胃与十二指肠撑开程度，用胃内容 / 90 mL 代（0–1）
    const gutDistension = clamp01(stomach / GUT_FULL_ML);
    const adhTarget = adhOsmAt(osm)
      * clamp01(1 - W_VOLUME * volumeExpansion)
      * (1 - W_GUT * gutDistension);
    adhNorm += (adhTarget - adhNorm) * (DT / ADH_TAU);

    const reabs = reabsAt(adhNorm);
    const urineRate = GFR * (1 - reabs);

    const produced = urineRate * DT;
    // 实际尿从中心池移到膀胱；其余池按同一比例回补中心池（回流配对）。
    // 中心池只承担与它入水份额（K_PLASMA_SHARE）相称的尿量，不再「只收 18% 却扣 100%」。
    const backflow = produced * (1 - K_PLASMA_SHARE);
    central -= produced;
    peripheral -= backflow; // 回补：其余池 → 中心池的等量转移
    central += backflow;
    available -= produced; // 体液 → 膀胱，体内转移
    bladder += produced;
    urineTotal += produced;

    // 确认前不按容量自动清空；只有显式排尿事实（行为确认）才扣实际排出
    if (voidMinute !== null && t === voidMinute) {
      voidedMl += bladder;
      bladder = 0;
    }
    if (bladder > 500) overCapacitySteps += 1;

    // 逐步守恒断言
    const errWhole = intakeTotal - (stomach + gut + available + (bladder - BLADDER0) + voidedMl);
    const errBladder = BLADDER0 + urineTotal - (bladder + voidedMl);
    maxErrWhole = Math.max(maxErrWhole, Math.abs(errWhole));
    maxErrBladder = Math.max(maxErrBladder, Math.abs(errBladder));
    assert.ok(
      Math.abs(errWhole) < TOL,
      `t=${t} 全身守恒不成立：摄入 ${intakeTotal.toFixed(3)} − (胃 ${stomach.toFixed(3)} + 肠 ${gut.toFixed(3)} + 可用体液 ${available.toFixed(3)} + 膀胱变化 ${(bladder - BLADDER0).toFixed(3)} + 实际排出 ${voidedMl.toFixed(3)}) = ${errWhole.toFixed(6)} mL`
    );
    assert.ok(
      Math.abs(errBladder) < TOL,
      `t=${t} 膀胱子账不成立：初始 ${BLADDER0} + 累计产尿 ${urineTotal.toFixed(3)} − (膀胱 ${bladder.toFixed(3)} + 实际排出 ${voidedMl.toFixed(3)}) = ${errBladder.toFixed(6)} mL`
    );
    // 跨池守恒：中心 + 其余 = 真实可用体液余额；两池之间只有等量转移。
    const errPool = central + peripheral - available;
    maxErrPool = Math.max(maxErrPool, Math.abs(errPool));
    assert.ok(
      Math.abs(errPool) < TOL,
      `t=${t} 跨池守恒不成立：中心 ${central.toFixed(3)} + 其余 ${peripheral.toFixed(3)} − 可用体液 ${available.toFixed(3)} = ${errPool.toFixed(6)} mL`
    );

    rows.push({
      t,
      stomach,
      osm,
      adhNorm,
      urineRate,
      bladder,
      central,
    });
  }

  return {
    rows,
    intakeTotal,
    gut,
    available,
    urineTotal,
    voidedMl,
    bladder,
    central,
    peripheral,
    overCapacitySteps,
    maxErrWhole,
    maxErrBladder,
    maxErrPool,
  };
}

const main = simulate(VOID_MINUTE);
const control = simulate(null);
// 无饮水基线：同样时长、同样排尿设定，只是不喝那杯水；用来给渗透压扰动定参照。
const baseline = simulate(VOID_MINUTE, 0);

// 回归（针对旧代理反冲）：喝水后不得出现 v5 记录里第 45 分钟 301.3 那种水负荷反冲。
// 判据用相对无饮水基线的变化，容差 0.5%（≈1.45 mmol/L）；轻微反冲允许，整体水负荷反冲不允许。
const REBOUND_TOL = 0.005;
const maxRebound = Math.max(...main.rows.map((r, i) => r.osm - baseline.rows[i].osm));
assert.ok(
  maxRebound / OSM_BASE < REBOUND_TOL,
  `水负荷反冲超限：相对无饮水基线最大上冲 ${maxRebound.toFixed(2)} mmol/L ` +
    `(${(100 * maxRebound / OSM_BASE).toFixed(2)}%)，超过容差 ${100 * REBOUND_TOL}% ` +
    `（v5 记录第 45 分钟 301.3 即此处反冲）`
);

// 无排尿对照：清空不该改写尿率，且实际排出为零
assert.equal(control.voidedMl, 0, '无排尿对照的实际排出必须为 0');
const sameRate = control.rows.every(
  (r, i) => Math.abs(r.urineRate - main.rows[i].urineRate) < 1e-12
);
assert.ok(sameRate, '尿率被膀胱清空改写：本场景的产尿不读取排尿事实');

const rows = main.rows;
const marks = [0, 3, 10, 20, 30, 45, 60, 75, 90, 120, 150, 180];
console.log('t    胃ml   渗透压  ADH   尿率  膀胱  中心池偏差');
for (const r of rows) {
  if (!marks.includes(r.t)) continue;
  console.log(
    String(r.t).padStart(4) +
      String(r.stomach.toFixed(0)).padStart(7) +
      String(r.osm.toFixed(1)).padStart(7) +
      String(r.adhNorm.toFixed(2)).padStart(6) +
      String(r.urineRate.toFixed(1)).padStart(6) +
      String(r.bladder.toFixed(0)).padStart(6) +
      String(r.central.toFixed(0)).padStart(9)
  );
}

const f = (p) => rows.find(p);
const peak = rows.reduce((a, b) => (b.urineRate > a.urineRate ? b : a));
const minOsm = rows.reduce((a, b) => (b.osm < a.osm ? b : a));
const last = rows[rows.length - 1];

console.log('\n--- 事件 ---');
console.log('胃基本空(<20ml):', f((r) => r.t > 0 && r.stomach < 20)?.t ?? '未到', 'min');
console.log('初始尿意(150):', f((r) => r.bladder >= 150)?.t ?? '未到', 'min');
console.log('尿意强(250):', f((r) => r.bladder >= 250)?.t ?? '未到', 'min');
console.log('模拟排尿(第', VOID_MINUTE, '分钟): 实际排出', main.voidedMl.toFixed(1), 'mL');
console.log('尿率峰值:', peak.urineRate.toFixed(1), 'ml/min @', peak.t, 'min');
console.log('渗透压最低:', minOsm.osm.toFixed(2), '@', minOsm.t, 'min');
console.log('180 min: 渗透压', last.osm.toFixed(2), '尿率', last.urineRate.toFixed(1), '膀胱', last.bladder.toFixed(0), '实际排出', main.voidedMl.toFixed(1), 'mL');

console.log('\n--- 水量总账（180 步，mL） ---');
console.log('摄入', main.intakeTotal.toFixed(0), '= 胃', last.stomach.toFixed(1), '+ 肠池', main.gut.toFixed(1), '+ 可用体液变化', main.available.toFixed(1), '+ 膀胱变化', (main.bladder - BLADDER0).toFixed(1), '+ 实际排出', main.voidedMl.toFixed(1));
console.log('中心池偏差(守恒分区，不是水量账):', main.central.toFixed(2), '| 其余池偏差', main.peripheral.toFixed(2), '| 两池之和 = 可用体液变化', main.available.toFixed(2));
console.log('累计产尿', main.urineTotal.toFixed(1), '| 实际排出', main.voidedMl.toFixed(1), '| 膀胱余额', main.bladder.toFixed(1));
console.log('膀胱子账: 初始', BLADDER0, '+ 累计产尿', main.urineTotal.toFixed(1), '= 膀胱余额', main.bladder.toFixed(1), '+ 实际排出', main.voidedMl.toFixed(1));
console.log('守恒误差: 全身', main.maxErrWhole.toExponential(2), '| 膀胱', main.maxErrBladder.toExponential(2), '| 跨池', main.maxErrPool.toExponential(2), 'mL (容差', TOL, 'mL)');
console.log('超 500 mL 未排尿的分钟数:', main.overCapacitySteps);
console.log('无排尿对照: 实际排出', control.voidedMl, '| 尿率逐点与主跑一致', sameRate ? '是' : '否', '| 180 min 膀胱', control.bladder.toFixed(1));
console.log('无饮水基线: 180 min 渗透压', baseline.rows[baseline.rows.length - 1].osm.toFixed(2), '| 相对基线最大上冲', maxRebound.toFixed(2), 'mmol/L (' + (100 * maxRebound / OSM_BASE).toFixed(2) + '%，容差 ' + (100 * REBOUND_TOL).toFixed(1) + '%)', '| 跨池误差', baseline.maxErrPool.toExponential(2));
