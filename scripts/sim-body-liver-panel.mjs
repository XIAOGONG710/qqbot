// 独立肝功能面板：ALT/AST 活性 U、白蛋白 g、胆红素非结合/结合两池 µmol 的【纯合成库存账】。
// 离线、不可变快照变换；不接运行时、不读真实角色资料、不改既有肝肾/循环/水盐/全天账。
//
// 边界（很重要，勿越）：
//  · 既有 sim-body-liver.mjs 只有碳/氮/乳酸/产糖/尿素/能量这些代谢量，根本没有转氨酶、白蛋白、
//    胆红素库存；本模块四项全是【显式合成】新增，不从糖原、尿素、乳酸、血糖或氨基酸代填。
//  · 循环脚本的 pv 是【已存在的量】（BV 减 RCV），读数时由调用方显式传 plasmaVolumeMl；
//    演示取实际循环的 pv，不使用总血容量 bv。pv 只换算浓度，不改任何库存。
//  · 方向依据（公开资料，只给方向与单位口径，不提供本模型任何生理速率）：
//    Merck Manual《Laboratory Tests of the Liver and Gallbladder》与 MedlinePlus《Liver Function Tests》：
//    ALT/AST 升高=肝细胞损伤漏出；AST 还来自心/骨骼肌/肾/红细胞/胰，不假定仅肝，额外来源并入显式 release；
//    白蛋白由肝合成，低值提示合成减少；结合胆红素≈直接、非结合≈间接；胆汁外排只清结合池。
//    模型池与临床直接/间接检验并不等同（那是方法依赖的分数测定），本模块不声称互相换算。
//  · 没有疾病/剂量模型，没有默认生理速率；一切增量都由调用方显式给出，缺通道=本步无外部输入。
//  · 初值未知保持未知，绝不把未知当 0；余额不足/负数/NaN/未知通道一律整步拒绝，无部分写入。
//  · readPanel 是纯快照读数，没有事件 id 去重，不是生产级重放/幂等投递。
//
// 跑法：node scripts/sim-body-liver-panel.mjs
// 回归：node --test scripts/sim-body-liver-panel.test.mjs
import assert from 'node:assert/strict';
import { simulate as simulateCirculation } from './sim-body-circulation.mjs';

const TOL = 1e-9;
export const POOLS = Object.freeze([
  'altU', 'astU', 'albuminG', 'bilirubinUnconjugatedUmol', 'bilirubinConjugatedUmol',
]);

// 显式合成初值（不是角色化验、不是临床标定）：数值只挑来让读数落在常见参考区间附近便于演示。
export const SYNTHETIC_SPEC = Object.freeze({
  altU: 60,
  astU: 45,
  albuminG: 125,
  bilirubinUnconjugatedUmol: 25,
  bilirubinConjugatedUmol: 5,
});

const CHANNELS = Object.freeze({
  alt: Object.freeze(['releaseU', 'inactivateU']),
  ast: Object.freeze(['releaseU', 'inactivateU']),
  albumin: Object.freeze(['synthesizeG', 'clearG']),
  bilirubin: Object.freeze(['generateUmol', 'conjugateUmol', 'excreteBileUmol']),
});
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const finiteNonNeg = (x) => finite(x) && x >= 0;
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < TOL,
  `${msg}：预期 ${b}，实际 ${a}，差 ${(a - b).toExponential(3)}`);
const clonePools = (p) => Object.fromEntries(POOLS.map((k) => [k, p[k] ?? null]));
const emptyExternal = () => ({
  alt: { in: 0, out: 0 },
  ast: { in: 0, out: 0 },
  albumin: { in: 0, out: 0 },
  bilirubin: { generated: 0, conjugated: 0, excreted: 0 },
});
const cloneExternal = (e) => ({
  alt: { ...e.alt }, ast: { ...e.ast }, albumin: { ...e.albumin }, bilirubin: { ...e.bilirubin },
});

function makeState(spec = {}) {
  assert.ok(spec && typeof spec === 'object' && !Array.isArray(spec), '初值须是对象');
  const pools = {};
  for (const k of POOLS) {
    if (spec[k] === undefined || spec[k] === null) pools[k] = null; // 未知就是未知，不填 0
    else {
      assert.ok(finiteNonNeg(spec[k]), `${k} 初值须为有限非负数`);
      pools[k] = spec[k];
    }
  }
  return { pools, origin: { ...pools }, external: emptyExternal(), steps: 0 };
}

// 全未知账：没有任何默认角色数值，所有库存与读数都是「未知」。
export function blank() {
  return makeState();
}

// 显式初值：可只给部分池，未给者保持未知。
export function initial(spec) {
  return makeState(spec);
}

// 完整合成夹具（显式合成输入，非角色资料）。
export function syntheticInitial() {
  return makeState(SYNTHETIC_SPEC);
}

// 校验：未知池留空、已知池非负；逐池 = 期初 ± 外部账。转移只在两池间挪、不改总量。
export function validate(state) {
  assert.ok(state && state.pools && state.origin && state.external, '账本结构不完整');
  assert.ok(Number.isInteger(state.steps) && state.steps >= 0, '步数须为非负整数');
  for (const k of POOLS) {
    const v = state.pools[k];
    const o = state.origin[k];
    assert.ok(v === null || finiteNonNeg(v), `${k} 库存须为 null 或有限非负数`);
    assert.ok(o === null || finiteNonNeg(o), `${k} 期初须为 null 或有限非负数`);
    if (v === null) assert.equal(o, null, `${k} 未知池不得有期初`);
    else assert.notEqual(o, null, `${k} 已知池缺期初`);
  }
  for (const ch of ['alt', 'ast', 'albumin']) {
    for (const dir of ['in', 'out']) {
      assert.ok(finiteNonNeg(state.external[ch][dir]), `external.${ch}.${dir} 须为有限非负数`);
    }
  }
  const b = state.external.bilirubin;
  for (const dir of ['generated', 'conjugated', 'excreted']) {
    assert.ok(finiteNonNeg(b[dir]), `external.bilirubin.${dir} 须为有限非负数`);
  }
  // 未知池不得带任何非零外部流量（否则当初就该拒绝，不能无声丢质量）。
  const unknownFlow = {
    altU: state.external.alt.in + state.external.alt.out,
    astU: state.external.ast.in + state.external.ast.out,
    albuminG: state.external.albumin.in + state.external.albumin.out,
    bilirubinUnconjugatedUmol: b.generated + b.conjugated,
    bilirubinConjugatedUmol: b.conjugated + b.excreted,
  };
  for (const k of POOLS) {
    if (state.pools[k] === null) near(unknownFlow[k], 0, `未知池 ${k} 不得有外部流量`);
    else near(state.pools[k], state.origin[k] + ({
      altU: state.external.alt.in - state.external.alt.out,
      astU: state.external.ast.in - state.external.ast.out,
      albuminG: state.external.albumin.in - state.external.albumin.out,
      bilirubinUnconjugatedUmol: b.generated - b.conjugated,
      bilirubinConjugatedUmol: b.conjugated - b.excreted,
    })[k], `守恒 ${k}`);
  }
}

// 一步已知增量的纯快照变换：返回新账本，不改入参。
// 固定顺序：先新增（释放/合成/生成）→ 再内部转移（结合 U→C）→ 最后移除（失活/清除/胆汁外排）。
// 因此同一步里刚生成的胆红素可被结合、刚结合的可被外排，但每一步都逐池守恒。
// 缺通道 / 缺字段 = 本步该通道零增量（无外部输入），不填默认生理速率。
export function applyStep(state, step = {}) {
  validate(state);
  assert.ok(step && typeof step === 'object' && !Array.isArray(step), 'step 须是对象');
  for (const ch of Object.keys(step)) {
    assert.ok(Object.hasOwn(CHANNELS, ch), `未知通道 ${ch}（不从糖原/尿素/乳酸/血糖/氨基酸代填）`);
    assert.ok(step[ch] && typeof step[ch] === 'object' && !Array.isArray(step[ch]), `${ch} 须是对象`);
    for (const f of Object.keys(step[ch])) {
      assert.ok(CHANNELS[ch].includes(f), `未知字段 ${ch}.${f}`);
      assert.ok(finiteNonNeg(step[ch][f]), `${ch}.${f} 须为显式有限非负数`);
    }
  }
  const amt = (ch, f) => (step[ch]?.[f] ?? 0);

  // 未知池遇到非零流量 → 整步拒绝（明确不能结算），绝不默默丢掉这笔质量。
  const needKnown = (k, used) => {
    if (used > 0 && state.pools[k] === null) {
      throw new Error(`${k} 初始库存未知，拒绝使用非零流量 ${used}（本步不能结算）`);
    }
  };
  needKnown('altU', amt('alt', 'releaseU') + amt('alt', 'inactivateU'));
  needKnown('astU', amt('ast', 'releaseU') + amt('ast', 'inactivateU'));
  needKnown('albuminG', amt('albumin', 'synthesizeG') + amt('albumin', 'clearG'));
  const conjugate = amt('bilirubin', 'conjugateUmol');
  needKnown('bilirubinUnconjugatedUmol', amt('bilirubin', 'generateUmol') + conjugate);
  needKnown('bilirubinConjugatedUmol', conjugate + amt('bilirubin', 'excreteBileUmol'));

  const next = {
    pools: clonePools(state.pools),
    origin: clonePools(state.origin),
    external: cloneExternal(state.external),
    steps: state.steps + 1,
  };
  // 未知池只能沾零流量；null 参与算术会被 JS 隐式转成 0，所以这里显式跳过，保持未知。
  const bump = (k, delta) => {
    if (next.pools[k] === null) {
      assert.ok(delta === 0, `${k} 未知池不得有非零流量`); // -0 也算零
      return;
    }
    next.pools[k] += delta;
  };
  const removable = (k, amount, what) => {
    if (next.pools[k] === null) {
      assert.ok(amount === 0, `${k} 未知池不得有非零流量`); // -0 也算零
      return;
    }
    assert.ok(amount <= next.pools[k], `${what} ${amount} 超过现有 ${next.pools[k]}`);
  };

  // 1. 新增：外部输入只加，不碰转移/移除。
  bump('altU', amt('alt', 'releaseU'));
  bump('astU', amt('ast', 'releaseU')); // AST release 是确认总释放，含非肝来源，不假定仅肝
  bump('albuminG', amt('albumin', 'synthesizeG'));
  bump('bilirubinUnconjugatedUmol', amt('bilirubin', 'generateUmol'));
  next.external.alt.in += amt('alt', 'releaseU');
  next.external.ast.in += amt('ast', 'releaseU');
  next.external.albumin.in += amt('albumin', 'synthesizeG');
  next.external.bilirubin.generated += amt('bilirubin', 'generateUmol');

  // 2. 内部转移：U → C 等量；可用本步刚生成的 U（上一步已加），但不得超过转移前的 U。
  removable('bilirubinUnconjugatedUmol', conjugate, '结合转移 µmol');
  bump('bilirubinUnconjugatedUmol', -conjugate);
  bump('bilirubinConjugatedUmol', conjugate);
  next.external.bilirubin.conjugated += conjugate;

  // 3. 移除：失活/清除/胆汁外排；超额一律整步拒绝（此时 next 尚未提交）。
  const inactAlt = amt('alt', 'inactivateU');
  const inactAst = amt('ast', 'inactivateU');
  const clearAlb = amt('albumin', 'clearG');
  const excrete = amt('bilirubin', 'excreteBileUmol');
  removable('altU', inactAlt, 'ALT 失活 U');
  removable('astU', inactAst, 'AST 失活 U');
  removable('albuminG', clearAlb, '白蛋白清除 g');
  removable('bilirubinConjugatedUmol', excrete, '胆汁外排 µmol');
  bump('altU', -inactAlt);
  bump('astU', -inactAst);
  bump('albuminG', -clearAlb);
  bump('bilirubinConjugatedUmol', -excrete);
  next.external.alt.out += inactAlt;
  next.external.ast.out += inactAst;
  next.external.albumin.out += clearAlb;
  next.external.bilirubin.excreted += excrete;

  validate(next); // 全量守恒先过，才返回新状态；失败不留半笔
  return next;
}

// 纯读数：库存 / (同刻血浆体积 mL / 1000) = 每升浓度。
// 只有同刻显式 plasmaVolumeMl 为有限正数时给浓度；库存未知或体积未知 → null（不填 0、不估算）。
// 总胆红素只在非结合与结合两池【都完整】时合并；模型池与临床直接/间接分数检验非等同。
export function readPanel(state, { plasmaVolumeMl } = {}) {
  validate(state);
  const vol = finite(plasmaVolumeMl) && plasmaVolumeMl > 0 ? plasmaVolumeMl : null;
  const inventories = Object.fromEntries(POOLS.map((k) => [k, state.pools[k] ?? null]));
  const perL = (k) => {
    const v = inventories[k];
    if (v === null || vol === null) return null;
    const out = 1000 * v / vol;
    return finite(out) ? out : null;
  };
  const u = inventories.bilirubinUnconjugatedUmol;
  const c = inventories.bilirubinConjugatedUmol;
  const total = u === null || c === null ? null : (() => {
    const out = 1000 * (u + c) / vol;
    return finite(out) ? out : null;
  })();
  return {
    plasmaVolumeMl: vol,
    altUL: perL('altU'),
    astUL: perL('astU'),
    albuminGL: perL('albuminG'),
    bilirubinUnconjugatedUmolL: perL('bilirubinUnconjugatedUmol'),
    bilirubinConjugatedUmolL: perL('bilirubinConjugatedUmol'),
    bilirubinTotalUmolL: total,
    inventories,
  };
}

// ===========================================================================
// CLI：全是显式合成库存；pv 虽取实际循环值，场景本身仍是合成的，不是角色化验
// ===========================================================================
if (import.meta.main) {
  const pv = simulateCirculation({ until: 1 }).rows[0].pv; // 同刻 pv，非 bv
  const label = (name, r) => console.log(
    `  ${name.padEnd(6)} ALT ${r.altUL.toFixed(2).padStart(7)} U/L`
    + `  AST ${r.astUL.toFixed(2).padStart(7)} U/L`
    + `  ALB ${r.albuminGL.toFixed(2).padStart(7)} g/L`
    + `  TBIL ${r.bilirubinTotalUmolL.toFixed(2).padStart(7)} µmol/L`
    + `（非结合 ${r.bilirubinUnconjugatedUmolL.toFixed(2)} / 结合 ${r.bilirubinConjugatedUmolL.toFixed(2)}）`
  );

  console.log('=== 独立肝功能面板（纯合成库存账，非角色化验、非临床）===');
  console.log(`同刻血浆体积取实际循环 pv = ${pv.toFixed(1)} mL（非总血容量 bv；只换浓度、不改库存）`);

  const base = syntheticInitial();
  validate(base);
  console.log('\n[基线] 显式合成库存：ALT 60 U / AST 45 U / 白蛋白 125 g / 非结合 25 µmol / 结合 5 µmol');
  label('基线', readPanel(base, { plasmaVolumeMl: pv }));

  // 释放：ALT/AST 各加显式释放并扣失活；AST 的 release 含非肝来源，模型不拆分。
  const release = applyStep(base, {
    alt: { releaseU: 120, inactivateU: 20 },
    ast: { releaseU: 90, inactivateU: 15 },
  });
  console.log('\n[释放] ALT +120/−20 U，AST +90/−15 U（AST 的总释放含非肝来源，不假定仅肝）');
  label('释放', readPanel(release, { plasmaVolumeMl: pv }));
  console.log(`  → 库存 ALT ${base.pools.altU} → ${release.pools.altU} U，AST ${base.pools.astU} → ${release.pools.astU} U`);

  // 转移：先生成 12 µmol 进非结合，再等量结合 8 µmol；总量只增生成量。
  const transfer = applyStep(release, { bilirubin: { generateUmol: 12, conjugateUmol: 8 } });
  console.log('\n[转移] 胆红素生成 +12 µmol（进非结合），结合转移 8 µmol（U→C 等量，不改总量）');
  label('转移', readPanel(transfer, { plasmaVolumeMl: pv }));
  const tBefore = release.pools.bilirubinUnconjugatedUmol + release.pools.bilirubinConjugatedUmol;
  const tAfter = transfer.pools.bilirubinUnconjugatedUmol + transfer.pools.bilirubinConjugatedUmol;
  console.log(`  → 总量 ${tBefore} → ${tAfter} µmol（+12=生成量）；非结合 ${release.pools.bilirubinUnconjugatedUmol} → ${transfer.pools.bilirubinUnconjugatedUmol}，结合 ${release.pools.bilirubinConjugatedUmol} → ${transfer.pools.bilirubinConjugatedUmol}`);

  // 清除：胆汁外排只扣结合池使血浆总量下降；白蛋白另走合成/清除，与酶活互不相干。
  const cleared = applyStep(transfer, {
    bilirubin: { excreteBileUmol: 6 },
    albumin: { synthesizeG: 4, clearG: 1 },
  });
  console.log('\n[清除] 胆汁外排 −6 µmol（只扣结合池），白蛋白 +4/−1 g（与酶活账独立）');
  label('清除', readPanel(cleared, { plasmaVolumeMl: pv }));
  console.log(`  → 总胆红素 ${tAfter} → ${cleared.pools.bilirubinUnconjugatedUmol + cleared.pools.bilirubinConjugatedUmol} µmol；白蛋白 ${transfer.pools.albuminG} → ${cleared.pools.albuminG} g`);
  validate(cleared);

  console.log('\n[未知与拒绝] 空账读数全 null；未知池非零流量整步拒绝；余额不足/负数/NaN 无部分写入。');
  const empty = readPanel(blank(), { plasmaVolumeMl: pv });
  assert.equal(empty.altUL, null);
  assert.equal(empty.bilirubinTotalUmolL, null);
  assert.throws(() => applyStep(blank(), { alt: { releaseU: 1 } }), /未知/);

  console.log('\n说明：pv 来自实际循环脚本，但四项库存全是显式合成输入；模型结合/非结合池不等于临床直接/间接检验。');
  console.log('本模块是纯快照读数，无事件去重、不接线上、不产角色化验、不给生理速率或疾病/剂量模型。');
}
