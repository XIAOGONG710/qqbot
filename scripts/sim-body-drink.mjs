// 喝一杯水：消化 → 循环 → 泌尿 三段链的最小验证脚本
// 用途：改身体框架任何一段的公式后，跑它看账平不平、曲线形状对不对。
// 不是实现，是纸面验算的自动化版本；参数全部取自 docs/ai拟人化/身体框架/ 下的文档。
// 跑法：node scripts/sim-body-drink.mjs
//
// v4（2026-12-02）：ADH 改为三路输入——渗透压主通路 × 容量抑制 × 胃肠抑制，
// 公式与 docs/ai拟人化/身体框架/内分泌系统/02-运作规格.md 第七节一致。
// 权重 w_volume / w_gut 为拟合初值（实测值待查），调参过程记在第七节。
// v3 基线：尿率峰 6.5 ml/min @16 min；真人 8–10 ml/min @30–60 min。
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

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const reabsAt = (adh) =>
  Math.min(0.995, Math.max(0.80, 0.90 + 0.095 / (1 + Math.exp(-(adh - 0.25) / 0.12))));
const adhOsmAt = (osm) => 1 / (1 + Math.exp(-(osm - 290) / 0.8));

const URINE_BASE = GFR * (1 - reabsAt(adhOsmAt(OSM_BASE)));

let stomach = 0;
let netWater = 0;
let bladder = 100;
let voided = 0;
let urineTotal = 0;
let adhNorm = adhOsmAt(OSM_BASE);

const rows = [];

for (let t = 0; t <= 180; t += DT) {
  if (t < 3) stomach += (500 / 3) * DT;

  const empty = stomach * (1 - Math.pow(2, -DT / T_HALF_WATER));
  stomach -= empty;
  const absorbed = empty * 0.95;

  netWater += absorbed * K_PLASMA_SHARE;
  netWater *= Math.pow(2, -DT / T_REBALANCE);

  const osm = (OSM_BASE * PLASMA_ML) / (PLASMA_ML + netWater);
  // 容量：血浆净增水 / 基线血浆容量（低压容量感受器的纸面代理，0–1）
  const volumeExpansion = clamp01(netWater / PLASMA_ML);
  // 胃肠：胃与十二指肠撑开程度，用胃内容 / 90 mL 代（0–1）
  const gutDistension = clamp01(stomach / GUT_FULL_ML);
  const adhTarget = adhOsmAt(osm)
    * clamp01(1 - W_VOLUME * volumeExpansion)
    * (1 - W_GUT * gutDistension);
  adhNorm += (adhTarget - adhNorm) * (DT / ADH_TAU);

  const reabs = reabsAt(adhNorm);
  const urineRate = GFR * (1 - reabs);

  netWater -= (urineRate - URINE_BASE) * DT;
  urineTotal += urineRate * DT;
  bladder += urineRate * DT;
  if (bladder >= 500) {
    bladder = 0;
    voided += 1;
  }

  rows.push({ t, stomach, osm, adhNorm, urineRate, bladder, netWater });
}

const marks = [0, 3, 10, 20, 30, 45, 60, 75, 90, 120, 150, 180];
console.log('t    胃ml   渗透压  ADH   尿率  膀胱  净水位');
for (const r of rows) {
  if (!marks.includes(r.t)) continue;
  console.log(
    String(r.t).padStart(4) +
      String(r.stomach.toFixed(0)).padStart(7) +
      String(r.osm.toFixed(1)).padStart(7) +
      String(r.adhNorm.toFixed(2)).padStart(6) +
      String(r.urineRate.toFixed(1)).padStart(6) +
      String(r.bladder.toFixed(0)).padStart(6) +
      String(r.netWater.toFixed(0)).padStart(7)
  );
}

const f = (p) => rows.find(p);
const peak = rows.reduce((a, b) => (b.urineRate > a.urineRate ? b : a));
const minOsm = rows.reduce((a, b) => (b.osm < a.osm ? b : a));
const last = rows[rows.length - 1];

console.log('\n--- 事件 ---');
console.log('胃基本空(<20ml):', f((r) => r.stomach < 20)?.t ?? '未到', 'min');
console.log('初始尿意(150):', f((r) => r.bladder >= 150)?.t ?? '未到', 'min');
console.log('尿意强(250):', f((r) => r.bladder >= 250)?.t ?? '未到', 'min');
console.log('尿率峰值:', peak.urineRate.toFixed(1), 'ml/min @', peak.t, 'min');
console.log('渗透压最低:', minOsm.osm.toFixed(2), '@', minOsm.t, 'min');
console.log('180 min: 渗透压', last.osm.toFixed(2), '尿率', last.urineRate.toFixed(1), '膀胱', last.bladder.toFixed(0), '排尿', voided, '次');
console.log('总账：喝进 500，尿出', urineTotal.toFixed(0), '，体内未排', (500 - urineTotal).toFixed(0), '，净水位', last.netWater.toFixed(1));

