// 独立肾功能：BUN 与 NIDDK 2021 CKD-EPI 肌酐 eGFR 的【合成样本】读数验收（先红后绿）。
// 只读纯函数、离线夹具；不读真实角色资料、不接线上、不改既有肾账/血流/水盐/全天快照。
// 本文件的样本数值全是显式合成输入，绝非「角色的化验结果」。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as rf from './sim-body-renal-function.mjs';
import * as renal from './sim-body-renal-ledger.mjs';
import * as circ from './sim-body-circulation.mjs';

const { estimateBun, estimateEgfr } = rf;
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);

// 独立重算参考值（与被测实现分开写，防止同错同证）
const egfrRef = (scr, age, sex) => {
  const k = sex === 'female' ? 0.7 : 0.9;
  const alpha = sex === 'female' ? -0.241 : -0.302;
  return 142 * Math.min(scr / k, 1) ** alpha * Math.max(scr / k, 1) ** -1.2
    * 0.9938 ** age * (sex === 'female' ? 1.012 : 1);
};

// ========================= BUN =========================

test('显式血浆样本：BUN = 100×尿素氮质量(mg N)/样本体积(mL) mg/dL', () => {
  near(estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: 1 }), 100);
  near(estimateBun({ ureaNitrogenMassMg: 0.8, sampleVolumeMl: 2 }), 40);
  near(estimateBun({ ureaNitrogenMassMg: 2.5, sampleVolumeMl: 5 }), 50);
});

test('同含量稀释：质量不变、体积加倍，BUN 依次减半（不是固定值）', () => {
  const a = estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: 1 });
  const b = estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: 2 });
  const c = estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: 4 });
  assert.ok(a > b && b > c);
  near(b, a / 2);
  near(c, a / 4);
});

test('显式零质量给出 0（不是 null，也不是缺失）', () => {
  assert.equal(estimateBun({ ureaNitrogenMassMg: 0, sampleVolumeMl: 2 }), 0);
});

test('BUN：缺任一项、非有限、越界一律 null（明确未知，不填默认/不冒充）', () => {
  assert.equal(estimateBun(), null);
  assert.equal(estimateBun({}), null);
  assert.equal(estimateBun({ ureaNitrogenMassMg: 1 }), null, '缺体积');
  assert.equal(estimateBun({ sampleVolumeMl: 1 }), null, '缺质量');
  assert.equal(estimateBun({ ureaNitrogenMassMg: NaN, sampleVolumeMl: 1 }), null);
  assert.equal(estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: Infinity }), null);
  assert.equal(estimateBun({ ureaNitrogenMassMg: -1, sampleVolumeMl: 1 }), null, '负质量越界');
  assert.equal(estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: 0 }), null, '零体积越界');
  assert.equal(estimateBun({ ureaNitrogenMassMg: 1, sampleVolumeMl: -1 }), null, '负体积越界');
  assert.equal(estimateBun({ ureaNitrogenMassMg: '1', sampleVolumeMl: 1 }), null, '字符串非数');
});

// ========================= eGFR（2021 CKD-EPI 肌酐） =========================

test('四个分式：女/男 × 阈值下/阈值上/阈值同值，逐项对独立重算', () => {
  const cases = [
    ['female', 0.5, 30], // 女、阈值 0.7 以下
    ['female', 0.7, 30], // 女、阈值同值
    ['female', 1.0, 30], // 女、阈值 0.7 以上
    ['male', 0.6, 40],   // 男、阈值 0.9 以下
    ['male', 0.9, 40],   // 男、阈值同值
    ['male', 1.2, 40],   // 男、阈值 0.9 以上
  ];
  for (const [sex, scr, age] of cases) {
    const got = estimateEgfr({ serumCreatinineMgDl: scr, ageYears: age, sex });
    assert.ok(got !== null && Number.isFinite(got), `${sex} scr=${scr} 须给出数`);
    near(got, egfrRef(scr, age, sex), 1e-6);
  }
  // 阈值同值时 min=max=1，分式退化为 142×0.9938^age×(女 1.012)
  near(estimateEgfr({ serumCreatinineMgDl: 0.7, ageYears: 30, sex: 'female' }), 119.244575, 1e-5);
  near(estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 40, sex: 'male' }), 110.725600, 1e-5);
});

test('eGFR：年龄/肌酐/性别任一非显式或缺省即 null', () => {
  assert.equal(estimateEgfr(), null);
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0.9 }), null, '缺年龄与性别');
  assert.equal(estimateEgfr({ ageYears: 30, sex: 'male' }), null, '缺标准化肌酐');
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0.9, sex: 'male' }), null, '缺年龄');
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 30 }), null, '缺性别');
});

test('eGFR：未成年/非有限/越界/未知性别一律 null', () => {
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 17, sex: 'male' }), null, '未成年');
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0, ageYears: 30, sex: 'male' }), null, '零肌酐');
  assert.equal(estimateEgfr({ serumCreatinineMgDl: -1, ageYears: 30, sex: 'male' }), null, '负肌酐');
  assert.equal(estimateEgfr({ serumCreatinineMgDl: NaN, ageYears: 30, sex: 'male' }), null);
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: Infinity, sex: 'male' }), null);
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 30, sex: 'other' }), null, '未知性别');
  assert.equal(estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 30, sex: 'MALE' }), null, '性别大小写不匹配');
});

test('eGFR 方向：同人肌酐越高越低、年龄越大略低（不能拿灌注代替）', () => {
  const lowCr = estimateEgfr({ serumCreatinineMgDl: 0.7, ageYears: 30, sex: 'female' });
  const highCr = estimateEgfr({ serumCreatinineMgDl: 1.0, ageYears: 30, sex: 'female' });
  assert.ok(lowCr > highCr, `肌酐升高须压低 eGFR：${lowCr.toFixed(2)} > ${highCr.toFixed(2)}`);
  const young = estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 30, sex: 'male' });
  const old = estimateEgfr({ serumCreatinineMgDl: 0.9, ageYears: 70, sex: 'male' });
  assert.ok(young > old, `年龄增长须略降 eGFR：${young.toFixed(2)} > ${old.toFixed(2)}`);
});

// ========================= 既有账/代理不自动出结果 =========================

test('混合池与灌注代理喂进来不得自动变读数；也不改既有肾账/血流', () => {
  const pool = renal.initial().available;
  const flow = circ.simulate({ until: 1 }).rows[0];
  // 只给池或灌注形状，不给显式样本字段 → null（不是 0、不是估算）
  assert.equal(estimateBun({ available: pool }), null, '混合尿素池不能直接出 BUN');
  assert.equal(estimateEgfr({ renalPerfusion: flow.renalPerfusion }), null, '肾灌注代理不能当肌酐出 eGFR');
  // 新模块只暴露两个纯读数，没有任何「池→BUN / 灌注→eGFR」的自动换算入口
  assert.deepEqual(Object.keys(rf).sort(), ['estimateBun', 'estimateEgfr']);
  // 既有肾账/血流既没有被加字段，也没有被改数值
  assert.equal('bun' in pool, false);
  assert.equal('egfr' in pool, false);
  assert.equal('bun' in flow, false);
  assert.equal('egfr' in flow, false);
  near(pool.water, 10000, 1e-9);
  near(pool.ureaNitrogen, 0.5, 1e-9);
  near(flow.renalPerfusion, circ.simulate({ until: 1 }).rows[0].renalPerfusion, 1e-12);
});
