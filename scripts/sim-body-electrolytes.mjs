// 独立电解质：血浆 / 组织液 / 细胞内 三室 Na/K/Cl 分项守恒账。
// 离线合成夹具、纯函数式不可变事务、不接运行时、不读真实角色资料，
// 不改全天/水盐/QQ/packages/旧模型/默认参数，不加重复的全天账。
//
// 边界（很重要，勿越）：
//  · 既有「盐」是混合代理点，没有 Na/K/Cl 分量；体液分区只有水 mL，没有同区离子库存，
//    因此这里另立一本独立小账，复用「室别 + 浓度量纲」的概念，不复用任何总盐数字。
//  · 流入/外排都只认调用者显式给出的【已完成的分项量】（ml/na/k/cl 四项都要给），
//    不拟合肾调节、吸收或汗液比例，不拿一个盐点拆出三个离子。
//  · 只有 Na/K/Cl 在账内，不声称模拟电中性、总渗透压或跨膜调控；其它离子（Ca/Mg/磷等）不在账。
//  · 这是合成夹具的守恒验算，不是角色化验；初始化不携带任何默认角色数值。
//
// 跑法：node scripts/sim-body-electrolytes.mjs
// 回归：node --test scripts/sim-body-electrolytes.test.mjs
//
// 公开依据（仅室别与量纲，不代表本模型有真实人体参数）：
//   https://www.ncbi.nlm.nih.gov/sites/books/NBK482447/
//   https://www.ncbi.nlm.nih.gov/sites/books/NBK531504/
import assert from 'node:assert/strict';

const TOL = 1e-9;
export const IONS = Object.freeze(['na', 'k', 'cl']);
export const COMPARTMENTS = Object.freeze(['plasma', 'interstitial', 'intracellular']);
const FIELDS = Object.freeze(['ml', ...IONS]);

const near = (a, b, msg) =>
  assert.ok(Math.abs(a - b) < TOL, `${msg}：预期 ${b}，实际 ${a}，差 ${(a - b).toExponential(3)}`);
const finiteNonNeg = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const empty = () => ({ ml: 0, na: 0, k: 0, cl: 0 });
const cloneVec = (v) => ({ ml: v.ml, na: v.na, k: v.k, cl: v.cl });
const stable = (x) => {
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return `[${x.map(stable).join(',')}]`;
  return `{${Object.keys(x)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(x[k])}`)
    .join(',')}}`;
};

const totals = (compartments) => {
  const t = empty();
  for (const c of COMPARTMENTS) for (const f of FIELDS) t[f] += compartments[c][f];
  return t;
};

// 统一建账：期初总量记入 origin，累计流入/外排从零开始；转移只在三室间挪、不改总量。
function makeState(compartments) {
  return {
    compartments: Object.fromEntries(COMPARTMENTS.map((c) => [c, cloneVec(compartments[c])])),
    origin: totals(compartments),
    external: { inflow: empty(), outflow: empty() },
    seen: {}, // 事件 id -> 规范化载荷串；JSON 可往返，重启后仍去重
    applied: [],
  };
}

// 空白账：没有任何默认角色数值，三室体积与离子库存全为零，浓度读数未知。
export function initial() {
  return makeState(Object.fromEntries(COMPARTMENTS.map((c) => [c, empty()])));
}

// 显式合成夹具：每室给 mL 与三项 mmol/L，按 mmol = 浓度 × mL / 1000 建库。
// 例：血浆 Na=140 K=4 Cl=104 mmol/L 只是明确标注的合成输入，不是角色资料。
const SYNTHETIC_SPEC = Object.freeze({
  plasma: Object.freeze({ ml: 3000, na: 140, k: 4, cl: 104 }),
  interstitial: Object.freeze({ ml: 2100, na: 140, k: 4, cl: 108 }),
  intracellular: Object.freeze({ ml: 4900, na: 12, k: 140, cl: 4 }),
});

export function syntheticInitial(spec = SYNTHETIC_SPEC) {
  const compartments = {};
  for (const c of COMPARTMENTS) {
    const { ml, na, k, cl } = spec[c];
    assert.ok(finiteNonNeg(ml) && ml > 0, `${c} 合成体积须为正`);
    for (const ion of IONS) assert.ok(finiteNonNeg(spec[c][ion]), `${c}.${ion} 合成浓度须非负`);
    compartments[c] = {
      ml,
      na: na * ml / 1000,
      k: k * ml / 1000,
      cl: cl * ml / 1000,
    };
  }
  return makeState(compartments);
}

// 全量守恒校验：每室非负且有限；Σ室 = 期初 + 累计流入 − 累计外排（转移不影响总量）。
export function validate(state) {
  assert.ok(state && state.compartments && state.external && state.origin, '账本结构不完整');
  for (const c of COMPARTMENTS) {
    const v = state.compartments[c];
    assert.ok(v, `缺室 ${c}`);
    for (const f of FIELDS) assert.ok(finiteNonNeg(v[f]), `${c}.${f} 须为有限非负数`);
  }
  for (const dir of ['inflow', 'outflow']) {
    const v = state.external[dir];
    assert.ok(v, `缺 external.${dir}`);
    for (const f of FIELDS) assert.ok(finiteNonNeg(v[f]), `external.${dir}.${f} 须为有限非负数`);
  }
  const sum = totals(state.compartments);
  for (const f of FIELDS) {
    const expected = state.origin[f] + state.external.inflow[f] - state.external.outflow[f];
    near(sum[f], expected, `守恒 ${f}`);
  }
}

// 不可变事务：先校验事件形状与去重，再改副本，全量守恒通过才提交；失败不留半笔。
//  · 同 id 同载荷 → 幂等返回同一状态（无二次记账）；同 id 异载荷 → 内容冲突拒绝。
//  · inflow 给 to；outflow 给 from；transfer 给 from+to 且两室不同。
//  · ml/na/k/cl 四项必须显式为有限非负数；外排/转移不得透支源室库存。
export function applyEvent(state, event) {
  assert.ok(event && typeof event.id === 'string' && event.id.length > 0, '事件必须有稳定 id');
  assert.ok(event.kind === 'inflow' || event.kind === 'outflow' || event.kind === 'transfer',
    '未知事件类型');
  for (const f of FIELDS) {
    assert.ok(finiteNonNeg(event[f]), `事件 ${f} 必须是显式给出的有限非负数`);
  }
  const isRoom = (x) => COMPARTMENTS.includes(x);
  if (event.kind === 'inflow') assert.ok(isRoom(event.to), 'inflow 必须给合法 to');
  if (event.kind === 'outflow') assert.ok(isRoom(event.from), 'outflow 必须给合法 from');
  if (event.kind === 'transfer') {
    assert.ok(isRoom(event.from) && isRoom(event.to), 'transfer 必须给合法 from/to');
    assert.notEqual(event.from, event.to, 'transfer 同室无意义');
  }

  const canon = stable(event);
  if (Object.hasOwn(state.seen, event.id)) {
    if (state.seen[event.id] !== canon) {
      throw new Error(`内容冲突：事件 ${event.id} 用同一 id 投递了不同内容`);
    }
    return state;
  }

  const next = {
    ...state,
    compartments: Object.fromEntries(COMPARTMENTS.map((c) => [c, cloneVec(state.compartments[c])])),
    external: {
      inflow: cloneVec(state.external.inflow),
      outflow: cloneVec(state.external.outflow),
    },
    seen: { ...state.seen, [event.id]: canon },
    applied: [...state.applied, event.id],
  };
  const amt = Object.fromEntries(FIELDS.map((f) => [f, event[f]]));
  if (event.kind === 'inflow') {
    for (const f of FIELDS) {
      next.compartments[event.to][f] += amt[f];
      next.external.inflow[f] += amt[f];
    }
  } else {
    for (const f of FIELDS) {
      assert.ok(amt[f] <= next.compartments[event.from][f], `外排/转移 ${f} 不得超过源室现存 ${f}`);
    }
    if (event.kind === 'outflow') {
      for (const f of FIELDS) {
        next.compartments[event.from][f] -= amt[f];
        next.external.outflow[f] += amt[f];
      }
    } else {
      for (const f of FIELDS) {
        next.compartments[event.from][f] -= amt[f];
        next.compartments[event.to][f] += amt[f];
      }
    }
  }

  validate(next); // 全量先检查，全过才提交
  return next;
}

export const run = (events = [], start = initial()) => events.reduce(applyEvent, start);

// 浓度：mmol/L = 1000 × 同室 mmol / 同室 mL。缺室、零容量、账外离子一律 null（明确未知）。
export function concentration(state, compartment, ion) {
  if (!COMPARTMENTS.includes(compartment) || !IONS.includes(ion)) return null;
  const v = state?.compartments?.[compartment];
  if (!v || !(v.ml > 0) || !Number.isFinite(v.ml) || !finiteNonNeg(v[ion])) return null;
  const value = 1000 * v[ion] / v.ml;
  return Number.isFinite(value) ? value : null;
}

export function concentrations(state, compartment) {
  return Object.fromEntries(IONS.map((ion) => [ion, concentration(state, compartment, ion)]));
}

// ===========================================================================
// 直接运行：输出可复跑的合成夹具与四项守恒对照（全是显式合成输入，不是角色化验）
// ===========================================================================
if (import.meta.main) {
  const total = (s, f) => COMPARTMENTS.reduce((acc, c) => acc + s.compartments[c][f], 0);
  console.log('=== 独立电解质守恒账（三室合成夹具，非角色化验、非临床）===');
  console.log('\n[夹具] 每室 mL 与显式 mmol/L 浓度');
  console.log('  室           mL    Na(mmol/L)  K(mmol/L)  Cl(mmol/L)');
  const s0 = syntheticInitial();
  for (const c of COMPARTMENTS) {
    const v = s0.compartments[c];
    console.log(`  ${c.padEnd(12)} ${String(v.ml).padStart(5)}  ${concentration(s0, c, 'na').toFixed(1).padStart(11)}  ${concentration(s0, c, 'k').toFixed(1).padStart(10)}  ${concentration(s0, c, 'cl').toFixed(1).padStart(11)}`);
  }
  console.log(`  合计水 ${total(s0, 'ml').toFixed(0)} mL；期初 Na ${total(s0, 'na').toFixed(1)} / K ${total(s0, 'k').toFixed(1)} / Cl ${total(s0, 'cl').toFixed(1)} mmol`);

  console.log('\n[对照1] 水而无离子：血浆 +1000 mL、Na/K/Cl 均为 0');
  const dilute = applyEvent(s0, {
    id: 'demo-water', kind: 'inflow', to: 'plasma', ml: 1000, na: 0, k: 0, cl: 0,
  });
  for (const ion of IONS) {
    console.log(`  ${ion.toUpperCase()}：${concentration(s0, 'plasma', ion).toFixed(2)} → ${concentration(dilute, 'plasma', ion).toFixed(2)} mmol/L（库存不变）`);
  }

  console.log('\n[对照2] 细胞内→血浆 K 转移 70 mmol（ml/Na/Cl 均为 0）');
  const shift = applyEvent(s0, {
    id: 'demo-k', kind: 'transfer', from: 'intracellular', to: 'plasma', ml: 0, na: 0, k: 70, cl: 0,
  });
  console.log(`  细胞内 K ${s0.compartments.intracellular.k.toFixed(1)} → ${shift.compartments.intracellular.k.toFixed(1)} mmol`);
  console.log(`  血浆   K ${s0.compartments.plasma.k.toFixed(1)} → ${shift.compartments.plasma.k.toFixed(1)} mmol`);
  console.log(`  血浆 K 浓度 ${concentration(s0, 'plasma', 'k').toFixed(2)} → ${concentration(shift, 'plasma', 'k').toFixed(2)} mmol/L`);

  console.log('\n[对照3] NaCl 摄入：血浆 +50 Na / +50 Cl，k 显式为 0');
  const nacl = applyEvent(s0, {
    id: 'demo-nacl', kind: 'inflow', to: 'plasma', ml: 0, na: 50, k: 0, cl: 50,
  });
  console.log(`  Na ${concentration(s0, 'plasma', 'na').toFixed(2)} → ${concentration(nacl, 'plasma', 'na').toFixed(2)} mmol/L`);
  console.log(`  Cl ${concentration(s0, 'plasma', 'cl').toFixed(2)} → ${concentration(nacl, 'plasma', 'cl').toFixed(2)} mmol/L`);
  console.log(`  K  ${concentration(s0, 'plasma', 'k').toFixed(2)} → ${concentration(nacl, 'plasma', 'k').toFixed(2)} mmol/L（不隐式写钾）`);

  console.log('\n[对照4] 重投与 JSON 重启守恒');
  const replay = applyEvent(dilute, {
    id: 'demo-water', kind: 'inflow', to: 'plasma', ml: 1000, na: 0, k: 0, cl: 0,
  });
  assert.equal(replay, dilute, '同 id 重投幂等');
  const restarted = JSON.parse(JSON.stringify(dilute));
  const after = applyEvent(restarted, {
    id: 'demo-out', kind: 'outflow', from: 'plasma', ml: 100, na: 14, k: 0.4, cl: 10.4,
  });
  console.log(`  重投水总量 ${total(replay, 'ml').toFixed(0)} mL（未二次记账）`);
  console.log(`  重启后外排水 100 mL：Σ室水 ${total(after, 'ml').toFixed(0)} = 期初 ${after.origin.ml.toFixed(0)} + 流入 ${after.external.inflow.ml.toFixed(0)} − 外排 ${after.external.outflow.ml.toFixed(0)}`);
  validate(after);
  console.log('\n只核分项库存与守恒，不反推电中性/总渗透压/跨膜调控/肾调节/角色化验。');
}
