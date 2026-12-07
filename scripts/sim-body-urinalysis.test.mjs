// 独立尿常规：只读【合成尿样】读数验收（先红后绿）。
// 离线纯函数、无状态、无持久化；不读真实角色资料、不接 QQ/packages/线上、不改全天账与机制、不动水盐。
// 本文件所有样本数值都是显式合成输入，绝不是「角色的化验结果」，也不产临床结论。
// 跑法：node --test scripts/sim-body-urinalysis.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import * as ua from './sim-body-urinalysis.mjs';
import * as renal from './sim-body-renal-ledger.mjs';
import * as glucose from './sim-body-glucose.mjs';

const {
  estimateSpecificGravity, estimateUrineAnalyteMgDl, readDipstickOccultBlood, readUrineSample,
} = ua;
const near = (a, b, tol = 1e-12) => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);
const sg = (urine, water) => estimateSpecificGravity({
  urineDensityGPerMl: urine, waterReferenceDensityGPerMl: water,
});
const analyte = (volumeMl, massMg) => estimateUrineAnalyteMgDl({ volumeMl, massMg });

// ========================= 比重：两个显式密度相除 =========================

test('比重 = 同温度尿样密度 / 纯水参考密度，逐项对独立重算', () => {
  const cases = [
    [1.020, 0.9982], // 同温度纯水不是恰好 1
    [1.010, 1.0000],
    [1.030, 0.9970],
    [0.999, 0.9982],
  ];
  for (const [urine, water] of cases) near(sg(urine, water), urine / water);
  // 两个不同尿密度、同一参考 → 比重不同
  assert.ok(sg(1.030, 0.9982) > sg(1.010, 0.9982), '尿密度高者比重大');
  // 同一尿密度、两个不同参考 → 比重也不同，说明参考密度真是输入而非写死常数
  assert.ok(sg(1.020, 0.9982) > sg(1.020, 1.0000), '纯水参考更小则比重更大');
});

test('比重缺项、非有限、非正一律 null（不用默认值顶替）', () => {
  assert.equal(estimateSpecificGravity(), null);
  assert.equal(estimateSpecificGravity({}), null);
  assert.equal(sg(1.020, undefined), null, '缺纯水参考');
  assert.equal(sg(undefined, 0.9982), null, '缺尿样密度');
  assert.equal(sg(NaN, 0.9982), null);
  assert.equal(sg(1.020, Infinity), null);
  assert.equal(sg(0, 0.9982), null, '零密度越界');
  assert.equal(sg(-1.020, 0.9982), null, '负密度越界');
  assert.equal(sg(1.020, 0), null, '零参考越界');
  assert.equal(sg(1.020, -0.9982), null, '负参考越界');
  assert.equal(sg('1.020', 0.9982), null, '字符串非数');
});

test('比重不从尿量、总盐、尿渗透压或肾累计糖推测', () => {
  const stray = {
    volumeMl: 50, saltTotalG: 1.2, osmolality: 320,
    renalGlucoseLossG: 12, voidedMl: 500, bladderWater: 300,
  };
  assert.equal(estimateSpecificGravity(stray), null, '只有旁证、没有两个密度 → 未知');
  assert.equal(estimateSpecificGravity({ urineDensityGPerMl: 1.020, ...stray }), null,
    '有尿密度但缺纯水参考 → 仍未知，不用渗透压补');
  assert.equal(estimateSpecificGravity({ waterReferenceDensityGPerMl: 0.9982, ...stray }), null,
    '有参考但缺尿密度 → 仍未知，不用尿量/总盐补');
});

// ========================= 尿总蛋白 / 尿葡萄糖定量 =========================

test('尿蛋白、尿糖定量：mg/dL = 100×mg/mL；显式零质量得 0', () => {
  near(analyte(100, 15), 15, 1e-12);          // 15 mg / 100 mL = 0.15 mg/mL = 15 mg/dL
  near(analyte(50, 2.5), 5, 1e-12);           // 2.5 mg / 50 mL = 0.05 mg/mL = 5 mg/dL
  near(analyte(1, 1), 100, 1e-12);            // 与 BUN 同一量纲换算
  assert.equal(analyte(100, 0), 0, '显式 0 质量得 0，不是 null');
  // 同含量稀释依次减半
  near(analyte(50, 1), 2 * analyte(100, 1));
  near(analyte(200, 1), analyte(100, 1) / 2);
});

test('定量：正体积与显式质量缺任一项、非有限、越界一律 null', () => {
  assert.equal(estimateUrineAnalyteMgDl(), null);
  assert.equal(analyte(100, undefined), null, '缺质量');
  assert.equal(analyte(undefined, 10), null, '缺体积');
  assert.equal(analyte(0, 10), null, '零体积');
  assert.equal(analyte(-100, 10), null, '负体积');
  assert.equal(analyte(Infinity, 10), null, '非有限体积');
  assert.equal(analyte(100, -1), null, '负质量');
  assert.equal(analyte(100, NaN), null, '非有限质量');
  assert.equal(analyte('100', 10), null, '字符串非数');
});

test('同一标识样本一次读出各字段，缺项相互独立', () => {
  const full = readUrineSample({
    sampleId: 'S1',
    urineDensityGPerMl: 1.020, waterReferenceDensityGPerMl: 0.9982,
    volumeMl: 100, proteinMassMg: 15, glucoseMassMg: 0,
    dipstickOccultBloodPositive: true,
  });
  assert.equal(full.sampleId, 'S1');
  near(full.specificGravity, 1.020 / 0.9982);
  near(full.proteinMgDl, 15);
  assert.equal(full.glucoseMgDl, 0, '显式零质量仍是数值 0');
  assert.equal(full.occultBloodPositive, true);

  // 缺蛋白质量：只蛋白 null，其余仍可读
  const noProtein = readUrineSample({
    sampleId: 'S1',
    urineDensityGPerMl: 1.020, waterReferenceDensityGPerMl: 0.9982,
    volumeMl: 100, glucoseMassMg: 5, dipstickOccultBloodPositive: false,
  });
  assert.equal(noProtein.proteinMgDl, null);
  near(noProtein.glucoseMgDl, 5);
  near(noProtein.specificGravity, 1.020 / 0.9982);
  assert.equal(noProtein.occultBloodPositive, false, '阴性 false 必须保留，不能当缺项');

  // 缺葡萄糖质量：只葡萄糖 null；缺体积：两项定量都 null，但比重与试纸仍独立可读
  const noGlucose = readUrineSample({
    sampleId: 'S2', volumeMl: 100, proteinMassMg: 15,
    urineDensityGPerMl: 1.010, waterReferenceDensityGPerMl: 1,
  });
  assert.equal(noGlucose.glucoseMgDl, null);
  near(noGlucose.proteinMgDl, 15);
  const noVolume = readUrineSample({
    sampleId: 'S3', proteinMassMg: 15, glucoseMassMg: 5,
    urineDensityGPerMl: 1.010, waterReferenceDensityGPerMl: 1,
    dipstickOccultBloodPositive: false,
  });
  assert.equal(noVolume.proteinMgDl, null, '缺体积则蛋白未知');
  assert.equal(noVolume.glucoseMgDl, null, '缺体积则尿糖未知');
  near(noVolume.specificGravity, 1.010);
  assert.equal(noVolume.occultBloodPositive, false);
});

test('尿糖不从血糖、累计肾糖、排尿量或膀胱库存代入', () => {
  const record = readUrineSample({
    sampleId: 'S4',
    volumeMl: 100,
    glucose: 9, bloodGlucose: 9, renalGlucoseLossG: 12,
    voidedMl: 500, bladderWater: 300, saltTotalG: 1.2, osmolality: 320,
  });
  assert.equal(record.glucoseMgDl, null, '只给旁证、没有该样本显式尿糖质量 → 未知');
  assert.equal(record.proteinMgDl, null, '蛋白同样不靠旁证');
  assert.equal(record.specificGravity, null, '比重同样不靠旁证');
  // 直接把累计量塞进「质量」字段也不认：没有明确标成样本质量就不读
  assert.equal(readUrineSample({ volumeMl: 100, renalGlucoseLossG: 12 }).glucoseMgDl, null);
});

// ========================= 试纸潜血 =========================

test('试纸潜血只认显式 true/false，阴性保留 false，不推诊断也不等于红细胞', () => {
  assert.equal(readDipstickOccultBlood({ dipstickOccultBloodPositive: true }), true);
  assert.equal(readDipstickOccultBlood({ dipstickOccultBloodPositive: false }), false,
    'false 是明确的阴性，不是缺项');
  assert.equal(readDipstickOccultBlood({}), null);
  assert.equal(readDipstickOccultBlood({ dipstickOccultBloodPositive: undefined }), null);
  assert.equal(readDipstickOccultBlood({ dipstickOccultBloodPositive: 'negative' }), null,
    '不从文字推断阴阳');
  assert.equal(readDipstickOccultBlood({ dipstickOccultBloodPositive: 1 }), null,
    '不从数字推断阴阳');
  assert.equal(readDipstickOccultBlood({ microscopicRbcCount: 3 }), null,
    '显微镜红细胞不是试纸潜血，不能互相代入');
  const rec = readUrineSample({ sampleId: 'S5', dipstickOccultBloodPositive: false });
  assert.equal(rec.occultBloodPositive, false);
  assert.equal('diagnosis' in rec, false, '不产出临床结论');
});

// ========================= 只读、无状态、账本不变 =========================

test('只读无状态：不改样本、不重扣糖、不动既有账本、无持久化或治疗入口', () => {
  const sample = Object.freeze({
    sampleId: 'S6', urineDensityGPerMl: 1.020, waterReferenceDensityGPerMl: 0.9982,
    volumeMl: 100, proteinMassMg: 15, glucoseMassMg: 5, dipstickOccultBloodPositive: false,
  });
  const first = readUrineSample(sample);
  const second = readUrineSample(sample);
  assert.deepEqual(first, second, '重复读出结果一致');
  assert.equal(sample.volumeMl, 100, '不改输入样本');

  const renalState = renal.initial();
  const renalSnapshot = JSON.stringify(renalState);
  const glucoseState = glucose.newState();
  const glucoseSnapshot = JSON.stringify(glucoseState);
  readUrineSample({ ...sample, renalGlucoseLossG: 12 });
  assert.equal(JSON.stringify(renalState), renalSnapshot, '肾账不变');
  assert.equal(JSON.stringify(glucoseState), glucoseSnapshot, '糖账不变（不再次扣糖）');
  assert.deepEqual(Object.keys(ua).sort(), [
    'estimateSpecificGravity', 'estimateUrineAnalyteMgDl', 'readDipstickOccultBlood', 'readUrineSample',
  ], '导出面只有四个纯读数函数，无持久化/治疗/诊断入口');
});
