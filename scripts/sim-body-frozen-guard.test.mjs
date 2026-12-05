// 冻结边界回归护栏：只读现有模块，一行实现都不改。
// 权威清单：docs/ai拟人化/身体框架/101-完成度对账与冻结清单.md:32-51
// （她本人 2026-12-04 的答复；32 行「永远保持现状、不用再问的项」，51 行「照这个写完就行，不用再问我」）。
//
// 不能自动检查的语义项（101:35 原话「体温偏离感知、呼吸不觉察、消化无感觉、免疫不发烧」）：
// - 体温偏离感知：说的是她主观上觉不觉得体温偏了。readouts 里的 coreTemp 是计算出的温度值，
//   不是「被感知到的偏离」；没有哪个字段能表示「她注意到了」，改实现也不会产生可判定的结构变化。
// - 呼吸不觉察：spo2/paCO2/tidal 是血气与通气读数，不是「她是否觉察到呼吸」。
//   breathlessness 是既有呼吸困难代理，不能靠字段有无判断「不觉察」这条主观边界。
// - 消化无感觉：hunger 是允许保留的单链读数；「无内脏感觉」是对体验的描述，
//   不是某个字段的缺失，任何自动断言都只能证明某个数值字段不在，证明不了她没感觉。
// - 免疫不发烧：tempTarget/coreTemp 反映病程驱动的体温目标，MODEL 里没有「发烧」这个主观标签；
//   发烧与否是对体温曲线的语义解释，不能靠字段有无判定。
// 以上四条只能由人按 101:35 的原话评审，下面只对可结构判定的冻结项写断言。
// 每条断言上方均注明清单行号 + 她的原话。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initial as reproInitial, advance as reproAdvance, readouts as reproReadouts,
  simulateMeta as reproMeta,
} from './sim-body-reproductive.mjs';
import { initial as endoInitial, advance as endoAdvance, readouts as endoReadouts } from './sim-body-endocrine.mjs';
import { runIllness } from './sim-body-recovery.mjs';
import { adaptRun } from './sim-body-adaptation.mjs';
import { initial as renalInitial } from './sim-body-renal-ledger.mjs';
import { simulate as breathe } from './sim-body-respiration.mjs';
import { runBodyScenario } from './sim-body-scenario.mjs';

const allKeys = (value, out = new Set()) => {
  if (Array.isArray(value)) {
    for (const v of value) allKeys(v, out);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      allKeys(v, out);
    }
  }
  return out;
};

const DAY = 86400000;
const reproduction = reproAdvance(
  reproInitial(0, Date.UTC(2026, 11, 1)),
  Date.UTC(2026, 11, 1) + 20 * DAY,
  { gnrh_pulse: 1, gonadotropin_level: 1, genital_blood_flow: 80, ovarian_hormone_feedback: 1 },
);
const repro = reproReadouts(reproduction);
const endocrine = endoReadouts(
  endoAdvance(endoInitial(), { glucose: 5, stress: 1, osmolality: 300, cold: 1, asleep: true, hour: 12, renin: 0.8 }, 240),
);
const ill = runIllness(72, [], { course: 0.9, tempTarget: 38.08, appetite: 0.37, staminaCap: 0.28, energy: 0.7, seen: [] });
const adaptation = adaptRun(
  { age: 1, adaptation: 0, fatigue: 0, reserve: 0.8, trainedToday: false, seen: [], log: [] },
  [{ type: 'train', id: 'guard-train', dose: 0.5 }, { type: 'meal', id: 'guard-meal' }],
);
const renal = renalInitial();
const breath = breathe({ duration: 1, activityOf: () => 0 }).rows[0];

const fact = (id, kind, at, extra = {}) => ({ id, kind, at, ...extra });
const publicSample = runBodyScenario({
  mode: 'synthetic',
  untilMinute: 11,
  sampleMinutes: [1, 2, 3, 4, 5, 6, 7, 8, 10, 11],
  facts: [
    fact('bed', '确认入睡', 1), fact('wake', '确认醒来', 2),
    fact('cup', '饮水', 3, { water: 200 }),
    fact('meal', '进餐', 4, { water: 100, carb: 40, fat: 4, protein: 15, res: 20, salt: 4 }),
    fact('ill', '生病', 5, { onset: 0.8 }), fact('void', '排尿', 6, { fraction: 0.4 }),
    fact('stand', '姿势', 7, { phase: '起身' }),
    fact('start', '活动', 7, { action: '走路', phase: '开始', intensity: 1 }),
    fact('stop', '活动', 10, { action: '走路', phase: '停止' }),
    fact('face', '醒转外观观测', 2, { wakeId: 'wake', pressureMark: 11 }),
  ],
}).samples;
const sampleKeys = new Set();
for (const row of publicSample) allKeys(row, sampleKeys);

test('101:34 生殖整块与生殖激素耦合没有进入读数', () => {
  // 101:34「生殖系统整块、生殖激素耦合」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(repro, 'estrogenLevel'), '雌激素真值仍不在生殖读数里');
  // 101:34「生殖系统整块、生殖激素耦合」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(repro, 'progesteroneLevel'), '孕酮真值仍不在生殖读数里');
  // 101:34「生殖系统整块、生殖激素耦合」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(repro, 'setpoint'), '体温设定点仍不写进生殖状态');
  // 101:34「生殖激素耦合」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.equal(endocrine.gnrh, 0, '内分泌的生殖轴占位仍恒为 0');
  // 101:34「生殖激素耦合」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(reproduction, 'gonadotropinDriveTrue'), '即使喂入四路信号也不写激素真值');
  // 101:34「生殖系统整块」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(reproduction, 'hpaFeedback'), '性激素对 HPA 的负反馈仍未启用');
  // 101:34「生殖系统整块」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.deepEqual(reproMeta().pending,
    ['gnrh_pulse', 'gonadotropin_level', 'genital_blood_flow', 'ovarian_hormone_feedback'], '四条冻结接口仍全在暂挂');
  // 101:34「生殖系统整块」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.deepEqual(reproduction.flags.pendingSignals.map((p) => p.name),
    ['gnrh_pulse', 'gonadotropin_level', 'genital_blood_flow', 'ovarian_hormone_feedback'], '喂入合成输入也不把暂挂项算作已接入');
});

test('101:34 抗体、淋巴与病理分支：2026-12-05 解冻后仍限定量纲', () => {
  // 101:34 原文「抗体/淋巴/病理分支」；她 2026-12-04：「永远保持现状、不用再问的项」。
  // 用户 2026-12-05 明确要求解冻并已实现（IgM/IgG 分项、淋巴回流与淋巴结肿大、
  // 局部感染/全身炎症两条路，见 scripts/sim-body-recovery.mjs 的 A 组）。
  // 解冻的是「有没有这块」，不是「可以写真实滴度」——下面守的仍是她说过的相对量口径。
  assert.ok(!Object.hasOwn(ill, 'pathology'), '病理切片仍没有实现，只做 local/systemic 两条路');
  assert.ok(!Object.hasOwn(ill, 'antibodyTiter'), '抗体仍是 0–1 相对量，不做滴度');
  assert.ok(ill.antibody >= 0 && ill.antibody <= 1, '抗体占位恒在 0–1，不冒出真实滴度量纲');
  for (const key of ['igm', 'igg']) {
    assert.ok(Object.hasOwn(ill, key), `${key} 分项已按 2026-12-05 解冻实现`);
    assert.ok(ill[key] >= 0 && ill[key] <= 1, `${key} 仍是 0–1 相对量，不冒出真实滴度量纲`);
  }
  assert.ok(ill.path === null || ['local', 'systemic', 'mixed'].includes(ill.path),
    '病理分支只取 local/systemic/mixed 或未指定');
  assert.ok(ill.lymphNodeSwelling >= 0 && ill.lymphNodeSwelling <= 1, '淋巴结肿大是 0–1 相对量');
});

test('101:36 肌肉、消化、泌尿与呼吸的冻结项没有顺手实现', () => {
  // 101:36「肌肉氧债」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(adaptation, 'oxygenDebt'), '肌肉氧债仍未写入运动状态');
  // 101:36「肌纤维」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(adaptation, 'muscleFiber'), '肌纤维分型仍未写入运动状态');
  // 101:36「力量增益」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(adaptation, 'strengthGain'), '力量增益仍未写入运动状态');
  // 101:36「胃肠盐流」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!allKeys(renal).has('giSaltFlux'), '泌尿账里没有胃肠盐流子账');
  // 101:36「恶心呕吐」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('vomit'), '公开快照没有呕吐事件');
  // 101:36「肠道菌群」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('microbiota'), '公开快照没有菌群读数');
  // 101:36「大肠细节」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('colonSegments'), '公开快照没有大肠分段细节');
  // 101:36「排尿烫/急」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('voidBurn'), '公开快照没有排尿灼热/急迫读数');
  // 101:36「夜尿控尿」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('nocturia'), '公开快照没有夜尿/控尿读数');
  // 101:36「钠钾氯精细子账」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!allKeys(renal).has('sodium'), '泌尿账仍只有总量盐，没有钠子账');
  // 101:36「钠钾氯精细子账」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!allKeys(renal).has('potassium'), '泌尿账没有钾子账');
  // 101:36「钠钾氯精细子账」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!allKeys(renal).has('chloride'), '泌尿账没有氯子账');
  // 101:36「肺泡表面积因子」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!allKeys(breath).has('alveolarArea'), '呼吸行没有肺泡表面积因子');
  // 101:36「月经周期本身」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.deepEqual(Object.keys(publicSample[0].systems.生殖).sort(), ['pain', 'simulatedCycleDay'],
    '公开快照只保留既有周期天数与痛读数，不新增周期模型字段');
});

test('101:37-38 腹压、感官与月经激素曲线冻结项没有进入公开读数', () => {
  // 101:37「腹部/术后腹压」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('abdominalPressure'), '公开快照没有腹压读数');
  // 101:37「腹部/术后腹压」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('postOpPressure'), '公开快照没有术后腹压读数');
  // 101:37「性唤起生殖血流」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('arousalBloodFlow'), '公开快照没有性唤起血流读数');
  // 101:37「性唤起生殖血流」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(reproduction.flags.pendingSignals.some((p) => p.name === 'genital_blood_flow'),
    '生殖器官供血仍挂在暂挂接口上，没有变成公开读数');
  // 101:38「食物温度/辣/油腻触感」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('foodTemperature'), '公开快照没有食物温度触感');
  // 101:38「食物温度/辣/油腻触感」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('spiciness'), '公开快照没有辣味触感');
  // 101:38「食物温度/辣/油腻触感」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('greasiness'), '公开快照没有油腻触感');
  // 101:38「气味串味」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('odorMix'), '公开快照没有气味串味读数');
  // 101:38「吸入温度敏感」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('inhaledTempSensitivity'), '公开快照没有吸入温度敏感读数');
  // 101:38「腋下汗味」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('underarmOdor'), '公开快照没有腋下汗味读数');
  // 101:38「眼屎」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('eyeDischarge'), '公开快照没有眼屎读数');
  // 101:38「嘴干蜕皮」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('dryMouthPeeling'), '公开快照没有嘴干蜕皮读数');
  // 101:38「耳朵堵」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('earBlockage'), '公开快照没有耳堵读数');
  // 101:38「皮肤汗液残留」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('skinSweatResidue'), '公开快照没有皮肤汗液残留读数');
  // 101:38「月经四段激素曲线精确值」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!Object.hasOwn(repro, 'hormoneCurve'), '公开生殖读数仍只有相位对照值，没有精确激素曲线');
  // 101:38「月经四段激素曲线精确值」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('estrogenLevel'), '公开快照没有雌激素精确值');
});

test('101:39 睡眠分期参数没有进入公开读数', () => {
  // 101:39「睡眠分期参数」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('sleepStage'), '公开快照没有睡眠分期字段');
  // 101:39「睡眠分期参数」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('N3'), '公开快照没有深睡分期读数');
  // 101:39「睡眠分期参数」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('REM'), '公开快照没有 REM 分期读数');
  // 101:39「睡眠分期参数」；她 2026-12-04：「永远保持现状、不用再问的项」。
  assert.ok(!sampleKeys.has('deepSleepMin'), '公开快照没有深睡分钟参数');
});

test('101:41 她补充的皮肤油光与酒精不单独建模', () => {
  // 101:41「皮肤油光这类日常小事别为它单独跑一套激素」——她本人 2026-12-04 的补充。
  assert.ok(!sampleKeys.has('skinOil'), '公开快照没有皮肤油光读数，也没有为它跑激素');
  // 101:41「酒精只是随口一嘴，不是让你建模」——她本人 2026-12-04 的补充。
  assert.ok(!sampleKeys.has('alcohol'), '公开快照没有酒精建模字段');
});
