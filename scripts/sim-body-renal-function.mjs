// 独立肾功能：两个【只读合成样本】读数——血尿素氮 BUN 与 2021 CKD-EPI 肌酐 eGFR。
// 纯函数、离线夹具、不接运行时、不读真实角色资料、不改既有肾账/血流/默认系数/水盐/全天快照/QQ/packages。
//
// 边界（很重要，勿越）：
//  · 这两个函数算的是「显式喂进来的合成样本」的读数，绝不是角色本人的化验结果；
//    函数不会从角色资料推断，也不会拿肾灌注代理或混合尿素池拼一个数出来。
//  · 仓库里的 `available.ureaNitrogen` 是「可用体液混合池」的库存点，不是血浆样本；
//    `available.water` 是全身体液水，不是样本体积。绝不拿它们相除冒充 BUN。
//  · `renalPerfusion` 是无量纲相对灌注代理，不是 GFR/eGFR，本模型也没有肌酐池；
//    因此既不估急性短时 GFR，也不从灌注反推 eGFR。
//  · 肌酐生成/清除、血浆尿素分布、血肌酐浓度、eGFR 的生理演化都仍未知，留作缺口。
//
// 跑法：node scripts/sim-body-renal-function.mjs
// 回归：node --test scripts/sim-body-renal-function.test.mjs
//
// 公式来源（只读口径；不代表本模型有这些生理量）：
//  1. NIDDK 2021 CKD-EPI 成人肌酐方程（race-free；输入须为标准化血清肌酐 mg/dL）：
//     https://www.niddk.nih.gov/research-funding/research-programs/kidney-clinical-research-epidemiology/laboratory/glomerular-filtration-rate-equations/adults
//  2. NCBI Bookshelf《BUN and Creatinine》章节（尿素氮的报告口径与单位）：
//     https://www.ncbi.nlm.nih.gov/sites/books/NBK305/?report=reader
import assert from 'node:assert/strict';

const finite = (x) => typeof x === 'number' && Number.isFinite(x);

// ===========================================================================
// 血尿素氮 BUN：同一血浆样本里显式给出尿素氮质量(mg N)与样本体积(mL)时
//   BUN(mg/dL) = 100 × 质量(mg N) / 体积(mL)
// 因为 1 dL = 100 mL，mg/mL × 100 = mg/dL。质量与体积必须显式、有限且在域内：
// 质量 >= 0（显式 0 合法，得 0）、体积 > 0；任一项缺失/非有限/越界返回 null（明确未知）。
// 不读 available.*、不读混合尿素池、不读任何模型状态——只看调用者给的样本两个数。
// ===========================================================================
export function estimateBun({ ureaNitrogenMassMg, sampleVolumeMl } = {}) {
  if (!finite(ureaNitrogenMassMg) || !finite(sampleVolumeMl)) return null;
  if (ureaNitrogenMassMg < 0) return null;
  if (sampleVolumeMl <= 0) return null;
  const bun = 100 * ureaNitrogenMassMg / sampleVolumeMl;
  return Number.isFinite(bun) ? bun : null;
}

// ===========================================================================
// eGFR：NIDDK 2021 CKD-EPI 成人肌酐方程（只读估算，mL/min/1.73m²）
//   eGFR = 142 × min(SCr/k,1)^alpha × max(SCr/k,1)^(-1.2)
//          × 0.9938^age × (女 1.012 : 男 1)
//   k = 女 0.7 / 男 0.9；alpha = 女 -0.241 / 男 -0.302；SCr 单位 mg/dL，须为标准化血清肌酐。
// 只在「显式标准化肌酐(mg/dL) + 成人年龄(>=18) + 公式性别 female/male」三者齐全且合法时计算；
// 其他一律 null。不从角色真资料推断、不拿灌注代理替代、不估急性短时 GFR。
// ===========================================================================
const EGFR_COEF = Object.freeze({
  A: 142, B: -1.2, AGE: 0.9938, FEMALE_FACTOR: 1.012,
  K: Object.freeze({ female: 0.7, male: 0.9 }),
  ALPHA: Object.freeze({ female: -0.241, male: -0.302 }),
});

export function estimateEgfr({ serumCreatinineMgDl, ageYears, sex } = {}) {
  if (!finite(serumCreatinineMgDl) || !(serumCreatinineMgDl > 0)) return null;
  if (!finite(ageYears) || !(ageYears >= 18)) return null;
  if (sex !== 'female' && sex !== 'male') return null;
  const k = EGFR_COEF.K[sex];
  const alpha = EGFR_COEF.ALPHA[sex];
  const ratio = serumCreatinineMgDl / k;
  const result = EGFR_COEF.A
    * Math.min(ratio, 1) ** alpha
    * Math.max(ratio, 1) ** EGFR_COEF.B
    * EGFR_COEF.AGE ** ageYears
    * (sex === 'female' ? EGFR_COEF.FEMALE_FACTOR : 1);
  return Number.isFinite(result) ? result : null;
}

// ===========================================================================
// 直接运行：输出可复跑的合成例子（全是显式合成输入，不是角色化验）
// ===========================================================================
if (import.meta.main) {
  const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);

  console.log('=== 独立肾功能读数（合成样本，非角色化验、非临床）===');
  console.log('\n[BUN] BUN = 100×尿素氮质量(mg N)/样本体积(mL) mg/dL');
  const bunCases = [
    [1, 1], [1, 2], [1, 4], [0.8, 2], [2.5, 5], [0, 2],
  ];
  console.log('  质量(mg N)  体积(mL)   BUN(mg/dL)');
  for (const [mass, volume] of bunCases) {
    const v = estimateBun({ ureaNitrogenMassMg: mass, sampleVolumeMl: volume });
    assert.ok(v !== null, `显式样本 ${mass}/${volume} 须给出数`);
    console.log(`  ${String(mass).padStart(9)}  ${String(volume).padStart(8)}  ${v.toFixed(4).padStart(11)}`);
  }
  // 同含量稀释与显式零
  near(estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: 1 }), 100);
  near(estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: 2 }), 50);
  near(estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: 4 }), 25);
  assert.equal(estimateBun({ ureaNitrogenMassMg: 0, sampleVolumeMl: 2 }), 0);
  assert.equal(estimateBun({ sampleVolumeMl: 2 }), null, '缺质量→未知');
  console.log('  缺质量/体积、负值、非有限 → null；显式 0 质量 → 0');

  console.log('\n[eGFR] 2021 CKD-EPI 肌酐方程，mL/min/1.73m²（输入为标准化 SCr mg/dL）');
  const egfrCases = [
    ['female', 0.5, 30], ['female', 0.7, 30], ['female', 1.0, 30], ['female', 0.8, 65],
    ['male', 0.6, 40], ['male', 0.9, 40], ['male', 1.2, 40], ['male', 1.0, 65],
  ];
  console.log('  性别     SCr(mg/dL)  年龄   eGFR');
  for (const [sex, scr, age] of egfrCases) {
    const v = estimateEgfr({ serumCreatinineMgDl: scr, ageYears: age, sex });
    assert.ok(v !== null && Number.isFinite(v), `${sex} ${scr} ${age} 须给出数`);
    console.log(`  ${sex.padEnd(6)}  ${String(scr).padStart(10)}  ${String(age).padStart(4)}  ${v.toFixed(3).padStart(9)}`);
  }
  near(estimateEgfr({ serumCreatinineMgDl: 0.7, ageYears: 30, sex: 'female' }), 119.244575, 1e-5);
  near(estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 40, sex: 'male' }), 110.725600, 1e-5);
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 17, sex: 'male' }), null, '未成年→未知');
  assert.equal(estimateEgfr({ renalPerfusion: 1 }), null, '灌注代理不能当肌酐');
  console.log('  年龄<18、未知性别、非有限/越界、只给灌注 → null（明确未知）');

  console.log('\n都只是纯读数：不产肌酐、不清尿素、不估 GFR；真实 Cr/BUN/eGFR 仍未知。');
}
