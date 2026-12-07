// 独立尿常规：四个【只读合成尿样】纯读数——比重、尿总蛋白、尿葡萄糖、试纸潜血。
// 无状态、无持久化、无治疗/诊断结论；不读真实角色资料、不接 QQ/packages/线上、不改全天账与水盐机制。
//
// 边界（很重要，勿越）：
//  · 这些函数只读「调用者显式给出的这一管样本」，绝不是角色本人的化验结果；不从角色资料推断。
//  · 比重 = 同温度尿样密度 / 同温度纯水参考密度，两者都必须是显式有限正数(g/mL)。
//    不从尿量、总盐、尿渗透压或膀胱水量估——本模型没有尿渗透压与溶质组成，估了就是捏造。
//  · 尿总蛋白/尿葡萄糖：同一标识样本须显式给正体积(mL)与该样本各自的定量质量(mg)；
//    mg/dL = 100×mg/mL（1 dL = 100 mL）。显式 0 质量得 0；缺任一项返回 null。
//    绝不从血糖池、累计肾性失糖(renalGlucoseLossG)、累计排尿量代入尿糖。
//  · 试纸潜血只认显式 true/false，false 是阴性、不是缺项；不从模型推诊，
//    也不等于显微镜红细胞计数。各字段缺项相互独立。
//
// 跑法：node scripts/sim-body-urinalysis.mjs
// 回归：node --test scripts/sim-body-urinalysis.test.mjs
//
// 口径来源（只用于读数的定义与单位，不代表本模型有相应生理机制）：
//  1. NCBI Bookshelf NBK302（尿液分析/尿比重与尿试纸的读法）：https://www.ncbi.nlm.nih.gov/books/NBK302/
//  2. doi:10.1515/cclm-2024-0070（尿液定量报告口径）：https://doi.org/10.1515/cclm-2024-0070
import assert from 'node:assert/strict';

const finite = (x) => typeof x === 'number' && Number.isFinite(x);

// ===========================================================================
// 比重：同温度尿样密度 / 纯水参考密度。两者都必须显式有限正数(g/mL)；
// 缺项、非有限、零或负一律 null（明确未知），不用尿量/总盐/渗透压补位。
// ===========================================================================
export function estimateSpecificGravity({ urineDensityGPerMl, waterReferenceDensityGPerMl } = {}) {
  if (!finite(urineDensityGPerMl) || !(urineDensityGPerMl > 0)) return null;
  if (!finite(waterReferenceDensityGPerMl) || !(waterReferenceDensityGPerMl > 0)) return null;
  const ratio = urineDensityGPerMl / waterReferenceDensityGPerMl;
  return finite(ratio) ? ratio : null;
}

// ===========================================================================
// 尿中某一分析物的定量：mg/dL = 100 × 质量(mg)/体积(mL)。
// 体积须显式有限正数，质量须显式有限非负数（0 合法，得 0）；其余 null。
// 调用方须把质量明确标成「这一管尿样里测到的质量」，不传血糖/累计量蒙混。
// ===========================================================================
export function estimateUrineAnalyteMgDl({ volumeMl, massMg } = {}) {
  if (!finite(volumeMl) || !(volumeMl > 0)) return null;
  if (!finite(massMg) || massMg < 0) return null;
  const result = 100 * massMg / volumeMl;
  return finite(result) ? result : null;
}

// ===========================================================================
// 试纸潜血：只认显式 true/false；false 是明确阴性，必须保留。
// 不推诊、不等于显微镜红细胞，其它任何值一律 null（未知）。
// ===========================================================================
export function readDipstickOccultBlood({ dipstickOccultBloodPositive } = {}) {
  if (typeof dipstickOccultBloodPositive === 'boolean') return dipstickOccultBloodPositive;
  return null;
}

// ===========================================================================
// 一管样本一次读出各字段；缺项彼此独立，互不代入，也不产出诊断结论。
// 只认已知字段名：体积、质量、密度都必须是这一管显式给的，旁证字段一律不读。
// ===========================================================================
export function readUrineSample(sample = {}) {
  const sampleId = typeof sample.sampleId === 'string' && sample.sampleId.length > 0
    ? sample.sampleId : null;
  return {
    sampleId,
    specificGravity: estimateSpecificGravity(sample),
    proteinMgDl: estimateUrineAnalyteMgDl({ volumeMl: sample.volumeMl, massMg: sample.proteinMassMg }),
    glucoseMgDl: estimateUrineAnalyteMgDl({ volumeMl: sample.volumeMl, massMg: sample.glucoseMassMg }),
    occultBloodPositive: readDipstickOccultBlood(sample),
  };
}

// ===========================================================================
// 直接运行：输出可复跑的合成例子（全是显式合成输入，不是角色化验）
// ===========================================================================
if (import.meta.main) {
  const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);

  console.log('=== 独立尿常规读数（合成尿样，非角色化验、非临床结论）===');

  console.log('\n[比重] 尿样密度 / 同温度纯水参考密度');
  const sgCases = [[1.020, 0.9982], [1.010, 1.0000], [1.030, 0.9970]];
  for (const [urine, water] of sgCases) {
    const v = estimateSpecificGravity({ urineDensityGPerMl: urine, waterReferenceDensityGPerMl: water });
    assert.ok(v !== null, `显式密度 ${urine}/${water} 须给出数`);
    console.log(`  尿 ${urine.toFixed(4)} g/mL / 水 ${water.toFixed(4)} g/mL → ${v.toFixed(4)}`);
  }
  near(estimateSpecificGravity({ urineDensityGPerMl: 1.020, waterReferenceDensityGPerMl: 0.9982 }), 1.020 / 0.9982);
  assert.equal(estimateSpecificGravity({ volumeMl: 50, osmolality: 320, saltTotalG: 1.2 }), null,
    '尿量/渗透压/总盐不能估比重');

  console.log('\n[定量] mg/dL = 100×质量(mg)/体积(mL)');
  const full = readUrineSample({
    sampleId: 'SYN-1', urineDensityGPerMl: 1.020, waterReferenceDensityGPerMl: 0.9982,
    volumeMl: 100, proteinMassMg: 15, glucoseMassMg: 0, dipstickOccultBloodPositive: false,
  });
  console.log(`  S=${full.sampleId}：比重 ${full.specificGravity.toFixed(4)}，`
    + `尿总蛋白 ${full.proteinMgDl.toFixed(2)} mg/dL，尿糖 ${full.glucoseMgDl.toFixed(2)} mg/dL，`
    + `试纸潜血 ${full.occultBloodPositive}`);
  near(full.proteinMgDl, 15);
  assert.equal(full.glucoseMgDl, 0, '显式零质量得 0');
  assert.equal(full.occultBloodPositive, false, '阴性保留 false');
  const missing = readUrineSample({ sampleId: 'SYN-2', volumeMl: 100, glucoseMassMg: 5 });
  assert.equal(missing.proteinMgDl, null, '缺蛋白质量为未知');
  near(missing.glucoseMgDl, 5);
  assert.equal(missing.occultBloodPositive, null, '缺试纸为未知');
  const stray = readUrineSample({ volumeMl: 100, bloodGlucose: 9, renalGlucoseLossG: 12, voidedMl: 500 });
  assert.equal(stray.glucoseMgDl, null, '血糖/累计肾糖/排尿量不能代入尿糖');
  console.log('  缺项相互独立 → null；显式 0 → 0；血糖/累计肾糖/排尿量/渗透压不能直接出结果');

  console.log('\n都只是纯读数：不产蛋白、不产尿糖、不推诊；全天自产样本仍缺同步尿样组成的机制。');
}
