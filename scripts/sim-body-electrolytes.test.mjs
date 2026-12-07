// 独立电解质守恒账（Na/K/Cl 分项）：先红后绿的专项回归。
// 全部使用显式合成夹具，不读角色私料、不接运行时、不改全天/水盐/QQ/packages/默认参数。
// 本文件只验「分项库存 + 体积 → 同室浓度」「显式流入/外排/转移守恒」两件事，
// 不声称已模拟电中性、总渗透压、跨膜调控、肾调节、吸收或汗液比例。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as el from './sim-body-electrolytes.mjs';

const near = (a, b, tol = 1e-9, msg = '') =>
  assert.ok(Math.abs(a - b) < tol, `${msg} ${a} vs ${b}`);
const fixture = () => el.syntheticInitial();
const total = (s, field) => el.COMPARTMENTS.reduce((acc, c) => acc + s.compartments[c][field], 0);

// ========================= 合成夹具与量纲 =========================

test('合成夹具：三室浓度等于显式输入，库存=浓度×mL/1000，总量守恒', () => {
  const s = fixture();
  near(el.concentration(s, 'plasma', 'na'), 140, 1e-9, '血浆钠');
  near(el.concentration(s, 'plasma', 'k'), 4, 1e-9, '血浆钾');
  near(el.concentration(s, 'plasma', 'cl'), 104, 1e-9, '血浆氯');
  near(el.concentration(s, 'interstitial', 'cl'), 108, 1e-9, '组织液氯');
  near(el.concentration(s, 'intracellular', 'k'), 140, 1e-9, '细胞内钾');
  near(s.compartments.plasma.na, 420, 1e-9, '血浆钠库存');
  near(s.compartments.intracellular.k, 686, 1e-9, '细胞内钾库存');
  near(total(s, 'ml'), 10000, 1e-9, '三室水合计');
  el.validate(s);

  // 初始化本身不携带任何默认角色数值：空白账各室为零、浓度未知。
  const blank = el.initial();
  near(total(blank, 'na'), 0, 1e-9);
  assert.equal(el.concentration(blank, 'plasma', 'na'), null);
});

// ========================= 逐项守恒验证 =========================

test('水而无离子：注入 1000 mL 零离子水，Na/K/Cl 浓度下降、库存不变、守恒', () => {
  const s0 = fixture();
  const naStock = s0.compartments.plasma.na;
  const kStock = s0.compartments.plasma.k;
  const clStock = s0.compartments.plasma.cl;
  const s1 = el.applyEvent(s0, {
    id: 'water-1', kind: 'inflow', to: 'plasma', ml: 1000, na: 0, k: 0, cl: 0, at: 't=0',
  });
  near(total(s1, 'ml'), 11000, 1e-9, '水只增不减');
  near(s1.compartments.plasma.na, naStock, 1e-9, '钠库存不随水变');
  near(s1.compartments.plasma.k, kStock, 1e-9, '钾库存不随水变');
  near(s1.compartments.plasma.cl, clStock, 1e-9, '氯库存不随水变');
  assert.ok(el.concentration(s1, 'plasma', 'na') < el.concentration(s0, 'plasma', 'na'), '钠被稀释');
  assert.ok(el.concentration(s1, 'plasma', 'k') < el.concentration(s0, 'plasma', 'k'), '钾被稀释');
  assert.ok(el.concentration(s1, 'plasma', 'cl') < el.concentration(s0, 'plasma', 'cl'), '氯被稀释');
  el.validate(s1);
});

test('细胞内/外钾转移等量：源减=靶增，总量与其它离子/水不变', () => {
  const s0 = fixture();
  const s1 = el.applyEvent(s0, {
    id: 'k-shift-1', kind: 'transfer', from: 'intracellular', to: 'plasma',
    ml: 0, na: 0, k: 70, cl: 0, at: 't=1',
  });
  near(s0.compartments.intracellular.k - s1.compartments.intracellular.k, 70, 1e-9, '源钾减 70');
  near(s1.compartments.plasma.k - s0.compartments.plasma.k, 70, 1e-9, '靶钾增 70');
  near(total(s1, 'k'), total(s0, 'k'), 1e-9, '钾总量不变');
  near(total(s1, 'ml'), total(s0, 'ml'), 1e-9, '转移不带水');
  near(s1.compartments.plasma.na, s0.compartments.plasma.na, 1e-9, '钠不动');
  near(s1.compartments.plasma.cl, s0.compartments.plasma.cl, 1e-9, '氯不动');
  el.validate(s1);
});

test('NaCl 摄入不隐式写钾：显式 na/cl、k=0，血浆钾库存与浓度不变', () => {
  const s0 = fixture();
  const kStock = s0.compartments.plasma.k;
  const kConc = el.concentration(s0, 'plasma', 'k');
  const s1 = el.applyEvent(s0, {
    id: 'nacl-1', kind: 'inflow', to: 'plasma', ml: 0, na: 50, k: 0, cl: 50, at: 't=2',
  });
  near(s1.compartments.plasma.na, s0.compartments.plasma.na + 50, 1e-9, '钠显式 +50');
  near(s1.compartments.plasma.cl, s0.compartments.plasma.cl + 50, 1e-9, '氯显式 +50');
  near(s1.compartments.plasma.k, kStock, 1e-9, '钾库存不被隐式写入');
  near(el.concentration(s1, 'plasma', 'k'), kConc, 1e-9, '钾浓度不被隐式改写');
  el.validate(s1);
});

test('缺分项不能用盐点补：缺字段/只给 salt/未知离子一律拒绝或 null', () => {
  const s0 = fixture();
  assert.throws(() => el.applyEvent(s0, {
    id: 'bad-salt', kind: 'inflow', to: 'plasma', ml: 0, salt: 100,
  }), '只给盐总克数不能出分项');
  assert.throws(() => el.applyEvent(s0, {
    id: 'bad-missing', kind: 'inflow', to: 'plasma', ml: 0, na: 50, k: 0,
  }), '缺氯分项必须拒绝');
  assert.equal(el.concentration(s0, 'plasma', 'ca'), null, '账外离子未知');
  assert.equal(el.concentration(s0, 'plasma', 'salt'), null, '盐总量不是离子');
  // 没有任何从盐/电中性/渗透压/跨膜/肾/汗液比例倒推分项的入口。
  const keys = Object.keys(el).sort();
  assert.equal(keys.some((k) => /salt|osmolal|electroneut|transmem|kidney|sweat|absorpt/i.test(k)), false);
});

// ========================= 事务：幂等、冲突、原子、透支 =========================

test('事件 ID 幂等与冲突拒绝：同 id 同载荷无二次记账，同 id 异载荷拒绝', () => {
  const e = {
    id: 'inflow-1', kind: 'inflow', to: 'plasma', ml: 100, na: 14, k: 0.4, cl: 10.4, at: 't=3',
  };
  const s1 = el.applyEvent(fixture(), e);
  const s2 = el.applyEvent(s1, e);
  assert.equal(s2, s1, '同 id 同载荷应幂等返回同一状态对象');
  near(total(s2, 'ml'), 10100, 1e-9, '重投不得二次记账');
  const before = JSON.parse(JSON.stringify(s1));
  assert.throws(() => el.applyEvent(s1, { ...e, na: 999 }), /内容冲突/);
  assert.deepEqual(s1, before, '冲突拒绝后状态逐字不变');
});

test('外排/转移不得透支体积与离子库存，失败不留半笔', () => {
  const s0 = fixture();
  const before = JSON.parse(JSON.stringify(s0));
  assert.throws(() => el.applyEvent(s0, {
    id: 'out-bad', kind: 'outflow', from: 'plasma', ml: 0, na: 100000, k: 0, cl: 0,
  }), /不得超过/);
  assert.deepEqual(s0, before, '离子透支失败后原状态未变');
  assert.throws(() => el.applyEvent(s0, {
    id: 'tr-bad', kind: 'transfer', from: 'intracellular', to: 'plasma',
    ml: 0, na: 0, k: 1e9, cl: 0,
  }), /不得超过/);
  assert.deepEqual(s0, before, '转移透支失败后原状态未变');

  const s1 = el.applyEvent(s0, {
    id: 'out-1', kind: 'outflow', from: 'plasma', ml: 100, na: 14, k: 0.4, cl: 10.4,
  });
  near(s0.compartments.plasma.ml, 3000, 1e-9, '原状态不被修改');
  near(s1.external.outflow.na, 14, 1e-9, '外排分项正确累加');
  near(total(s1, 'na'), total(s0, 'na') - 14, 1e-9, '钠总量按外排减少');
  el.validate(s1);
});

// ========================= 重启与读数边界 =========================

test('JSON 重启守恒：序列化后继续投递、重投旧事件仍幂等', () => {
  const e1 = { id: 'w-1', kind: 'inflow', to: 'plasma', ml: 200, na: 0, k: 0, cl: 0 };
  const e2 = {
    id: 'k-1', kind: 'transfer', from: 'intracellular', to: 'interstitial',
    ml: 0, na: 0, k: 10, cl: 0,
  };
  const s1 = el.applyEvent(el.applyEvent(fixture(), e1), e2);
  const restarted = JSON.parse(JSON.stringify(s1));
  assert.deepEqual(restarted, s1, 'JSON 往返逐字一致');
  el.validate(restarted);
  assert.equal(el.applyEvent(restarted, e1), restarted, '重启后旧事件仍幂等');
  const e3 = { id: 'out-2', kind: 'outflow', from: 'interstitial', ml: 50, na: 7, k: 0.2, cl: 5.4 };
  const s3 = el.applyEvent(restarted, e3);
  el.validate(s3);
  near(total(s3, 'ml'), 10000 + 200 - 50, 1e-9, '重启后水守恒');
  near(total(s3, 'k'), total(s1, 'k') - 0.2, 1e-9, '重启后钾守恒');
});

test('缺室或零容量读数未知：null 而不是 0 或估算', () => {
  const s = fixture();
  assert.equal(el.concentration(s, 'brain', 'na'), null, '未知室');
  assert.equal(el.concentration(s, 'plasma', 'ca'), null, '账外离子');
  const drained = el.applyEvent(s, {
    id: 'drain', kind: 'outflow', from: 'plasma', ml: 3000, na: 420, k: 12, cl: 312,
  });
  near(drained.compartments.plasma.ml, 0, 1e-9);
  assert.equal(el.concentration(drained, 'plasma', 'na'), null, '零容量读数未知');
  assert.deepEqual(el.concentrations(drained, 'plasma'), { na: null, k: null, cl: null });
  assert.deepEqual(el.concentrations(drained, 'brain'), { na: null, k: null, cl: null });
});

// ========================= 导出面收敛 =========================

test('导出面只有守恒账与读数，无盐换算/电中性/渗透压/跨膜/调节入口', () => {
  const expected = [
    'COMPARTMENTS', 'IONS', 'applyEvent', 'concentration', 'concentrations',
    'initial', 'run', 'syntheticInitial', 'validate',
  ].sort();
  assert.deepEqual(Object.keys(el).sort(), expected);
});

test('without a selected fixture, fresh runs and missing ion measurements stay unknown', () => {
  assert.deepEqual(el.concentrations(el.run(), 'plasma'), { na: null, k: null, cl: null });
  const partial = { compartments: { plasma: { ml: 1000, na: 140, k: 0 } } };
  assert.deepEqual(el.concentrations(partial, 'plasma'), { na: 140, k: 0, cl: null });
});
