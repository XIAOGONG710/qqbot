// 混合流水账本：水 / 盐 / 尿素氮 / 净排酸 的独立事件驱动验算。
// 一份最小固定事件流；事件语义与时间由脚本写死，不做生理校准、不接运行时、不读真实资料、不实现通用持久化。
// 用途：证明「产尿只是体液→膀胱的内部转移、确认排尿才出全身、净排酸补碱只记一次」四本账不串。
// 跑法：node scripts/sim-body-renal-ledger.mjs
//
// 对照锚点：可用体液 10000 mL / 1000 点盐起步，经汗 −400/−20、饮 +500、餐 +100/+50、
// 胃肠分两批吸收 +600/+50、肾净产尿 −150/−20，收尾 10050 mL / 1010 点盐。
// 数字全是【设计推演】，不是实测；不宣称已验证肾调参、体液分区或动态渗透压。
import assert from 'node:assert/strict';

const TOL = 1e-9;
const BLADDER_CAP = 500; // 【设计】成人膀胱最大容量 400–600 mL，取中值；与尿意投影 180+320=500 同口径
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const START = { water: 10000, salt: 1000, nitrogen: 1, ureaNitrogen: 0.5, acid: 0.5, buffer: 20 };
const KEYS = ['water', 'salt', 'nitrogen', 'acid'];
const ABSORBABLE = ['water', 'salt', 'nitrogen'];

const vec = (o = {}) => ({
  water: o.water ?? 0,
  salt: o.salt ?? 0,
  nitrogen: o.nitrogen ?? 0,
  acid: o.acid ?? 0,
});
const cloneVec = (v) => ({ ...v });
const SEEN_CHUNK = 64;
const seenFind = (s, id) => {
  if (s instanceof Map) {
    return s.has(id) ? { found: true, canon: s.get(id) } : { found: false };
  }
  // 从旧 checkpoint 恢复、或 Map 被 JSON 反序列化成 {}：都当空表，不抛错。
  if (!s || !Array.isArray(s.chunks)) return { found: false };
  for (const c of s.chunks) {
    // Numeric _n is bookkeeping in earlier checkpoints, never an event receipt.
    if (Object.hasOwn(c, id) && typeof c[id] === 'string') return { found: true, canon: c[id] };
  }
  return { found: false };
};
const seenAdd = (s, id, canon) => {
  if (s instanceof Map) {
    s.set(id, canon); // 原地写：clone 共享引用，validate 通过后才走到这里
    return s;
  }
  // 旧 checkpoint 恢复出的分块表、或 JSON 反序列化出的 {}：前者沿用，后者当空表重开。
  if (!Array.isArray(s?.chunks)) return new Map([[id, canon]]);
  const chunks = s.chunks.slice();
  const last = chunks[chunks.length - 1];
  const hasLegacyCount = typeof last?._n === 'number';
  const count = last ? Object.keys(last).length - Number(hasLegacyCount) : 0;
  if (last && count < SEEN_CHUNK) {
    const copy = { ...last };
    if (hasLegacyCount) delete copy._n;
    chunks[chunks.length - 1] = { ...copy, [id]: canon };
  } else {
    chunks.push({ [id]: canon });
  }
  return { chunks };
};
// 逐层拷贝可变数值子账；去重分块和事件回执在成功提交时替换。
const clone = (s) => ({
  ...s,
  gi: cloneVec(s.gi), tissue: cloneVec(s.tissue), available: cloneVec(s.available),
  bladder: cloneVec(s.bladder), toBladder: cloneVec(s.toBladder),
  external: {
    drink: cloneVec(s.external.drink), meal: cloneVec(s.external.meal),
    sweat: cloneVec(s.external.sweat), void: cloneVec(s.external.void),
    defecate: cloneVec(s.external.defecate), insensible: cloneVec(s.external.insensible),
    overflow: cloneVec(s.external.overflow),
  },
  sources: { ...s.sources },
  cells: { ...s.cells },
  seen: s.seen,
  applied: s.applied,
});
const stable = (x) => {
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return `[${x.map(stable).join(',')}]`;
  return `{${Object.keys(x)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(x[k])}`)
    .join(',')}}`;
};
export const near = (a, b, msg) => {
  // 容差按量级走：池子只有几百时 1e-9 够，跑三十天把盐池养到两千多之后，几千步浮点舍入
  // 就能攒出 1e-9 的差。绝对下限留着，防止小量级时被相对项放宽到看不见。
  const tol = Math.max(TOL, Math.abs(b) * 1e-9);
  return assert.ok(
    Math.abs(a - b) < tol,
    `${msg}：预期 ${b}，实际 ${a}，差 ${(a - b).toExponential(3)}`
  );
};

// 细胞内外水分布：真池，不是读数。两格合计恒为 PERIPHERAL_ML，交换只在格间挪水。
// 细胞内有固定溶质（蛋白、钾、磷等不可透），浓度随水变；细胞外按血浆盐浓度算。
// 每分钟按浓度差推一次交换量，与 sim-body-watersalt.mjs 的两室实现同量级（系数 0.02 / 分钟）。
// 【设计】系数与两室容积是设计初值，不宣称临床标定；只验方向与守恒。
export const PERIPHERAL_ML = 7000;
export const INTERSTITIAL_ML = 2100;
export const INTRACELL_ML = 4900;
const OSM_BASE = 290; // mOsm/kg：基准血浆渗透压
const INTRACELL_SOLUTE = OSM_BASE * INTRACELL_ML; // 细胞内不可透溶质，以基准渗透压折算
const K_CELL_EXCHANGE = 0.3;
export const cellVolumeRatio = (s) => s.cells.intracellular / INTRACELL_ML;

// 结算一分钟的细胞内外交换。总水不变，只改两格。
export function exchange(s, minutes = 1) {
  const dt = Number.isFinite(minutes) ? Math.max(0, minutes) : 0;
  if (dt === 0) return s;
  const { interstitial, intracellular } = s.cells;
  if (intracellular <= 0 || interstitial <= 0) return s;
  const osmIn = INTRACELL_SOLUTE / intracellular;
  const concentration = s.available.water > 0 ? s.available.salt / s.available.water : 1;
  // 用未钳制的真值：day 里的 osmolality 读数钳在 280–320 是给下游看的，
  // 细胞交换要按真浓度算，否则血盐再高细胞也不继续皱，跟水盐守恒对不上。
  const osmOut = 290 * concentration / (START.salt / START.water);
  const delta = clamp(K_CELL_EXCHANGE * (osmOut - osmIn) * dt, -0.05 * interstitial, 0.05 * intracellular);
  if (Math.abs(delta) < 1e-12) return s;
  const next = clone(s);
  next.cells.intracellular = intracellular - delta;
  next.cells.interstitial = interstitial + delta;
  return next;
}

// ---- 状态与校验 ----

export function initial() {
  return {
    seen: new Map(), // id → 规范化串；clone 共享、提交时原地写（不复制整表） // 分块 id -> 规范化串，clone 共享引用、写入只复制最后一块
    gi: { water: 0, salt: 0, nitrogen: 0 },
    tissue: vec(), // 组织保留氮：氮的新出口，只由 tissueRetain 事件移入
    available: {
      water: START.water,
      salt: START.salt,
      nitrogen: START.nitrogen,
      ureaNitrogen: START.ureaNitrogen,
      acid: START.acid,
      buffer: START.buffer,
    },
    bladder: vec(),
    external: {
      drink: vec(),
      meal: vec(),
      sweat: vec(),
      void: vec(),
      defecate: vec(),
      insensible: vec(),
      overflow: vec(), // 膀胱满后不自主漏出的尿（离开身体）
    },
    sources: { buffer: 0 }, // 净排酸对应的新增缓冲
    // 细胞内外水分两格：合计恒为 PERIPHERAL_ML（7000），交换只在两格之间挪水，
    // 不改 available.water（总水）也不改任何守恒式。中心血浆 3000 不进这里。
    cells: { interstitial: 2100, intracellular: 4900 },
    compensationPh: 7.4, // 动脉血 pH 读数（循环→泌尿），慢变量，只供下游读
    toBladder: vec(), // 累计进膀胱（肾产尿 + 净排酸新增酸）
    applied: [],
  };
}

export function validate(s) {
  for (const p of ['gi', 'tissue', 'available', 'bladder']) {
    for (const k of KEYS) {
      assert.ok((s[p][k] ?? 0) >= -TOL, `${p}.${k} 不得为负`);
    }
  }
  for (const k of KEYS) {
    assert.ok(s.external.void[k] >= -TOL, `外部排尿累计 ${k} 不得为负`);
    assert.ok(s.external.defecate[k] >= -TOL, `外部排便累计 ${k} 不得为负`);
    assert.ok(s.external.insensible[k] >= -TOL, `外部不显性失水累计 ${k} 不得为负`);
    assert.ok(s.external.overflow[k] >= -TOL, `外部不自主漏尿累计 ${k} 不得为负`);
    assert.ok(s.toBladder[k] >= -TOL, `累计进膀胱 ${k} 不得为负`);
  }
  assert.ok(s.available.buffer >= -TOL, '可用缓冲不得为负');
  assert.ok(s.available.ureaNitrogen >= -TOL && s.available.ureaNitrogen <= s.available.nitrogen + TOL,
    '尿素氮必须是可用氮的子集');

  // 四本主守恒 + 碱守恒
  near(
    START.water + s.external.drink.water + s.external.meal.water,
    s.gi.water + s.available.water + s.bladder.water + s.external.sweat.water + s.external.void.water
    + s.external.defecate.water + s.external.insensible.water + s.external.overflow.water,
    '水守恒'
  );
  near(
    START.salt + s.external.meal.salt,
    s.gi.salt + s.available.salt + s.bladder.salt + s.external.sweat.salt + s.external.void.salt
    + s.external.defecate.salt + s.external.overflow.salt,
    '盐守恒'
  );
  near(
    START.nitrogen + s.external.meal.nitrogen,
    s.gi.nitrogen + s.tissue.nitrogen + s.available.nitrogen + s.bladder.nitrogen + s.external.void.nitrogen + s.external.defecate.nitrogen + s.external.overflow.nitrogen,
    '氮守恒'
  );
  near(START.acid, s.available.acid + s.bladder.acid + s.external.void.acid + s.external.overflow.acid, '酸守恒');
  near(START.buffer + s.sources.buffer, s.available.buffer, '缓冲守恒');

  // 局部等式：膀胱子账（各物质同式）
  for (const k of KEYS) {
    near(s.toBladder[k], s.bladder[k] + s.external.void[k], `膀胱子账 ${k}`);
  }
}

// ---- 不可变事务：先改副本并校验，全过才提交；失败不留半笔 ----

export function applyEvent(state, event) {
  assert.ok(event && typeof event.id === 'string' && event.id.length > 0, '事件必须有稳定 id');
  const canon = stable(event);
  const hit = seenFind(state.seen, event.id);
  if (hit.found) {
    if (hit.canon !== canon) {
      throw new Error(`内容冲突：事件 ${event.id} 用同一 id 投递了不同内容`);
    }
    return state; // 幂等：同一笔事件重投，无操作
  }

  const next = clone(state);
  switch (event.kind) {
    case 'drink': {
      assert.ok(event.water > 0, '饮水量须为正');
      next.gi.water += event.water;
      next.external.drink.water += event.water;
      break;
    }
    case 'meal': {
      for (const k of ABSORBABLE) assert.ok((event[k] ?? 0) >= 0, `餐 ${k} 不得为负`);
      for (const k of ABSORBABLE) {
        next.gi[k] += event[k] ?? 0;
        next.external.meal[k] += event[k] ?? 0;
      }
      break;
    }
    case 'defecate': {
      const w = Math.min(event.water ?? 0, next.gi.water);
      const sa = Math.min(event.salt ?? 0, next.gi.salt);
      const n = Math.min(event.nitrogen ?? 0, next.gi.nitrogen);
      next.gi.water -= w;
      next.gi.salt -= sa;
      next.gi.nitrogen -= n;
      next.external.defecate.nitrogen += n;
      next.external.defecate.water += w;
      next.external.defecate.salt += sa;
      break;
    }

    case 'insensible': {
      const w = Math.min(event.water ?? 0, next.available.water);
      next.available.water -= w;
      next.external.insensible.water += w;
      break;
    }

    case 'sweat': {
      assert.ok(event.water >= 0 && event.salt >= 0, '汗水汗盐不得为负');
      assert.ok(event.water <= next.available.water, '汗水不得超过可用水');
      assert.ok(event.salt <= next.available.salt, '汗盐不得超过可用盐');
      next.available.water -= event.water;
      next.available.salt -= event.salt;
      next.external.sweat.water += event.water;
      next.external.sweat.salt += event.salt;
      break;
    }
    case 'absorb': {
      for (const k of ABSORBABLE) {
        assert.ok((event[k] ?? 0) >= 0, `吸收 ${k} 不得为负`);
        assert.ok((event[k] ?? 0) <= next.gi[k], `吸收 ${k} 不得超过胃肠现存 ${k}`);
      }
      for (const k of ABSORBABLE) {
        next.gi[k] -= event[k] ?? 0;
        next.available[k] += event[k] ?? 0;
      }
      break;
    }
    case 'tissueRetain': {
      // 明确 transfer：非尿素氮从可用体液移到组织保留，不是外部摄入、不复制全身模型。
      assert.ok(event.nitrogen >= 0, '组织保留氮不得为负');
      assert.ok(event.nitrogen <= next.available.nitrogen - next.available.ureaNitrogen,
        '组织保留氮不得超过可用非尿素氮');
      next.available.nitrogen -= event.nitrogen;
      next.tissue.nitrogen += event.nitrogen;
      break;
    }
    case 'liver': {
      assert.ok(event.nitrogen >= 0, '肝尿素氮不得为负');
      assert.ok(event.nitrogen <= next.available.nitrogen - next.available.ureaNitrogen,
        '尿素生成不得超过现有前体氮');
      next.available.ureaNitrogen += event.nitrogen;
      break;
    }
    case 'kidney': {
      const f = event.filter;
      const r = event.reabsorb;
      for (const k of ABSORBABLE) {
        assert.ok(f[k] >= 0 && r[k] >= 0, `肾 ${k} 滤过/回吸不得为负`);
        assert.ok(r[k] <= f[k], `肾 ${k} 回吸不得超过滤过`);
        assert.ok(f[k] <= next.available[k], `肾 ${k} 滤过不得超过可用 ${k}`);
      }
      const af = event.alkali?.filtered ?? 0;
      const ar = event.alkali?.reabsorbed ?? 0;
      assert.ok(af >= 0 && ar >= 0 && ar <= af, '旧碱回吸不得超过滤过');
      assert.ok(af <= next.available.buffer, '旧碱滤过不得超过现有缓冲');
      assert.equal(af, ar, '本场景假设旧碱全回收');
      assert.ok(f.nitrogen <= next.available.ureaNitrogen, '滤过尿素氮不得超过现存');
      // 膀胱容量上限：存不下的部分按同一比例漏出身体；toBladder 只记实际存进膀胱的量，
      // 这样子账等式 toBladder[k] = bladder[k] + external.void[k] 保持不变。
      const room = Math.max(0, BLADDER_CAP - next.bladder.water);
      const netWater = f.water - r.water;
      const storedWater = Math.min(netWater, room);
      const overflowRatio = netWater > 0 ? (netWater - storedWater) / netWater : 0;
      for (const k of ABSORBABLE) {
        const net = f[k] - r[k];
        const overflow = k === 'water' ? netWater - storedWater : net * overflowRatio;
        const stored = net - overflow;
        next.available[k] -= net;
        next.bladder[k] += stored;
        next.toBladder[k] += stored;
        next.external.overflow[k] += overflow;
      }
      next.available.ureaNitrogen -= f.nitrogen - r.nitrogen;
      // 旧碱滤过又回吸：净零；buffer 保有，不新增。
      break;
    }
    case 'netAcid': {
      assert.ok(event.acid >= 0 && event.newBuffer >= 0, '净排酸与新增缓冲不得为负');
      assert.equal(event.acid, event.newBuffer, '酸碱当量须一致');
      assert.ok(event.acid <= next.available.acid, '净排酸不得超过模型内待处理酸当量');
      next.available.acid -= event.acid;
      next.sources.buffer += event.newBuffer;
      next.bladder.acid += event.acid;
      next.available.buffer += event.newBuffer;
      next.toBladder.acid += event.acid;
      break;
    }
    case 'bloodPh': {
      assert.ok(Number.isFinite(event.ph), '血 pH 必须是数');
      next.compensationPh = Math.max(7.0, Math.min(7.8, next.compensationPh + 0.2 * (event.ph - next.compensationPh)));
      break;
    }
    case 'void': {
      assert.ok(event.fraction > 0 && event.fraction <= 1, '排尿比例须在 (0,1]');
      for (const k of KEYS) {
        const amt = next.bladder[k] * event.fraction;
        next.bladder[k] -= amt;
        next.external.void[k] += amt;
      }
      // 不动 available.buffer：补碱不随实际排尿重算。
      break;
    }
    default:
      throw new Error(`未知事件类型：${event.kind}`);
  }

  validate(next); // 全过才提交
  next.seen = seenAdd(state.seen, event.id, canon);
  next.applied = [event.id]; // 只留最后一笔：读数端只用 .at(-1)，全量复制随事件数线性变慢
  return next;
}

export const run = (events) => events.reduce(applyEvent, initial());

// ---- 纯驱动接口：循环肾灌注 → 肾素（滞后）→ 内分泌醛固酮 ----
// 与账本分离：只返回 0–1 的滞后驱动数，不收发事件、不碰任何水盐氮酸碱盆。
// 日整合把 circulation 每行的 renalPerfusion 依次喂进来，再把结果作为 renin 交给内分泌。
const RENIN_TAU_UP = 12;   // min：低灌注抬升滞后
const RENIN_TAU_DOWN = 24; // min：恢复回落更慢，与 91 的 30 min 量级同档
const RENIN_DROP_FULL = 0.3; // 灌注掉到基线 70% 时驱动封顶 1（泌尿 02 第九节 F 的落点）
export function advanceRenin(previous = 0, renalPerfusion = 1, minutes = 1) {
  const p0 = Number.isFinite(previous) ? clamp(previous, 0, 1) : 0; // 启始 0
  const perf = Number.isFinite(renalPerfusion) ? clamp(renalPerfusion, 0, 1.2) : 1;
  const target = clamp((1 - perf) / RENIN_DROP_FULL, 0, 1); // 低灌注升、正常/偏高回 0
  const tau = target > p0 ? RENIN_TAU_UP : RENIN_TAU_DOWN;
  const dt = Number.isFinite(minutes) ? Math.max(0, minutes) : 0;
  return clamp(p0 + (target - p0) * (1 - Math.exp(-dt / tau)), 0, 1);
}

// ---- 最小固定事件流 ----

const EV = {
  drink1: { id: 'drink-1', kind: 'drink', at: 't=0', water: 500 },
  meal1: { id: 'meal-1', kind: 'meal', at: 't=0', water: 100, salt: 50, nitrogen: 2 },
  sweat1: { id: 'sweat-1', kind: 'sweat', at: 't=1', water: 400, salt: 20 },
  absorb1: { id: 'absorb-1', kind: 'absorb', at: 't=2', water: 400, salt: 30, nitrogen: 1.5 },
  absorb2: { id: 'absorb-2', kind: 'absorb', at: 't=3', water: 200, salt: 20, nitrogen: 0.5 },
  liver1: { id: 'liver-1', kind: 'liver', at: 't=3', nitrogen: 1 },
  kidney1: {
    id: 'kidney-1',
    kind: 'kidney',
    at: 't=4',
    filter: { water: 300, salt: 30, nitrogen: 1.5 },
    reabsorb: { water: 150, salt: 10, nitrogen: 0.5 },
    alkali: { filtered: 5, reabsorbed: 5 }, // 旧碱保有，不新增
  },
  netacid1: { id: 'netacid-1', kind: 'netAcid', at: 't=4', acid: 0.5, newBuffer: 0.5 },
  void1: { id: 'void-1', kind: 'void', at: 't=5', fraction: 1 },
};

const MAIN = [
  EV.drink1,
  EV.meal1,
  EV.sweat1,
  EV.absorb1,
  EV.absorb2,
  EV.liver1,
  EV.kidney1,
  EV.netacid1,
  EV.void1,
];

// 被 import 时只暴露账本方法；直接 node 运行时照跑下面的原自检（断言逐字不改）。
if (import.meta.main) {
// ---- 测试 1：四本守恒 + 局部等式（主跑）----

const main = run(MAIN);
near(main.available.water, 10050, '收尾可用水锚点');
near(main.available.salt, 1010, '收尾可用盐锚点');
near(main.available.nitrogen, 2, '收尾可用氮');
near(main.available.ureaNitrogen, 0.5, '尿素氮单独结余');
near(main.available.acid, 0, '期初酸已从体液移出');
near(main.available.buffer, 20.5, '收尾可用缓冲');
near(main.external.void.water, 150, '确认排尿排出水');
near(main.external.void.salt, 20, '确认排尿排出盐');
near(main.bladder.water, 0, '全排后膀胱水为零');
validate(main);
console.log('[测试1] 四本守恒 + 局部等式：通过');

// ---- 测试 2：无排尿对照 ----

const noVoid = run(MAIN.filter((e) => e.id !== 'void-1'));
near(noVoid.external.void.water, 0, '无排尿对照的外部排水');
near(noVoid.bladder.water, 150, '无排尿对照的膀胱水');
near(noVoid.available.water, 10050, '无排尿对照的可用水（产尿不改变全身水）');
near(noVoid.available.buffer, main.available.buffer, '无排尿对照的补碱与主跑一致');
validate(noVoid);
console.log('[测试2] 无排尿对照：通过（膀胱照涨、排尿流出为零、账仍平）');

// ---- 测试 3：重复排尿（同 id 幂等 + 不同 id 排余量，按组成比例）----

const partial = applyEvent(
  run(MAIN.filter((e) => e.id !== 'void-1')),
  { id: 'void-partial', kind: 'void', at: 't=5', fraction: 0.4 }
);
near(partial.bladder.water, 90, '部分排尿后膀胱水');
near(partial.external.void.water, 60, '部分排尿排出水');
near(partial.external.void.salt, 8, '部分排尿排出盐（按组成比例）');
near(partial.external.void.acid, 0.2, '部分排尿排出酸（按组成比例）');
validate(partial);

const replaySame = applyEvent(partial, {
  id: 'void-partial',
  kind: 'void',
  at: 't=5',
  fraction: 0.4,
});
assert.equal(replaySame, partial, '同 id 重投应幂等返回同一状态');

const voidRest = applyEvent(partial, { id: 'void-rest', kind: 'void', at: 't=6', fraction: 1 });
near(voidRest.bladder.water, 0, '第二次不同 id 排空余量');
near(voidRest.external.void.water, 150, '两次排尿合计仍为产尿总量');
validate(voidRest);
console.log('[测试3] 重复排尿：通过（幂等去重 + 按组成比例分次排空）');

// ---- 测试 4：两次饮水 + 咸饭（分批吸收、不得超存）----

const twoDrinks = [
  EV.drink1,
  { id: 'drink-2', kind: 'drink', at: 't=0', water: 300 },
  EV.drink1, // 同 id 重投：幂等
  EV.meal1,
  EV.sweat1,
];
const gd = run(twoDrinks);
near(gd.gi.water, 900, '两次饮水+餐后胃肠水（500+300+餐100，重复那次不生效）');
near(gd.gi.salt, 50, '两次饮水场景的胃肠盐');
const overAbsorb = () =>
  applyEvent(gd, { id: 'absorb-bad', kind: 'absorb', at: 't=2', water: 901, salt: 0, nitrogen: 0 });
assert.throws(overAbsorb, /不得超过胃肠现存/);
assert.deepEqual(gd.gi, { water: 900, salt: 50, nitrogen: 2 }, '超存失败后胃肠状态未被改动');
const gdAbsorbed = applyEvent(gd, {
  id: 'absorb-good',
  kind: 'absorb',
  at: 't=2',
  water: 900,
  salt: 50,
  nitrogen: 2,
});
near(gdAbsorbed.gi.water, 0, '吸收后胃肠水归零');
validate(gdAbsorbed);
console.log('[测试4] 两次饮水+咸饭：通过（去重、分批吸收、超存拒绝且不留半笔）');

// ---- 测试 5：净排酸补碱不随实际排尿重算 ----

const beforeVoid = run(MAIN.filter((e) => e.id !== 'void-1'));
const bufferBefore = beforeVoid.available.buffer;
near(bufferBefore, 20.5, '排尿前缓冲');
near(beforeVoid.sources.buffer, 0.5, '排尿前新增缓冲来源');
const afterPartial = applyEvent(beforeVoid, { id: 'v40', kind: 'void', at: 't=5', fraction: 0.4 });
near(afterPartial.available.buffer, bufferBefore, '部分排尿不改缓冲');
near(afterPartial.sources.buffer, 0.5, '部分排尿不重算新增缓冲来源');
const afterFull = applyEvent(afterPartial, { id: 'v100', kind: 'void', at: 't=6', fraction: 1 });
near(afterFull.available.buffer, bufferBefore, '全排后缓冲仍等于净排酸时记的那一次');
const replayAcid = applyEvent(afterFull, { ...EV.netacid1 });
near(replayAcid.available.buffer, bufferBefore, '净排酸事件重投（同 id）不重复补碱');
validate(afterFull);
console.log('[测试5] 净排酸补碱不随排尿重算：通过（缓冲只由 netAcid 记一次）');

// ---- 测试 6：内容冲突拒绝 + 失败不留半笔 ----

assert.throws(
  () => applyEvent(main, { ...EV.drink1, water: 999 }),
  /内容冲突/,
  '同 id 不同内容必须报错'
);
const conflictState = run(MAIN.slice(0, 3));
const before = clone(conflictState);
const badSweat = { id: 'sweat-bad', kind: 'sweat', at: 't=1', water: 99999, salt: 0 };
assert.throws(() => applyEvent(conflictState, badSweat), /不得超过可用水/);
assert.deepEqual(conflictState, before, '失败事务后状态逐字未变');
console.log('[测试6] 去重冲突 + 原子性：通过（冲突拒绝、失败不留半笔）');
assert.throws(() => applyEvent(main, { ...EV.netacid1, id: 'netacid-extra' }), /不得超过模型内待处理酸/);
assert.throws(() => applyEvent(main, { ...EV.kidney1, id: 'kidney-extra' }), /滤过尿素氮不得超过现存/);

// ---- 测试 7：肾素纯驱动接口（启始0、低灌注升、正常回落、基线、不创造水盐流）----

near(advanceRenin(0, 1, 1), 0, '基线灌注下驱动启始 0');
near(advanceRenin(0, 1.2, 60), 0, '高灌注不凭空升肾素');
const lowR = advanceRenin(0, 0.5, 30);
assert.ok(lowR > 0.3 && lowR <= 1, `低灌注抬升肾素驱动：${lowR.toFixed(3)}`);
const mildR = advanceRenin(0, 0.85, 30);
assert.ok(mildR > 0 && mildR < lowR, `灌注越低驱动越高：${mildR.toFixed(3)} < ${lowR.toFixed(3)}`);
const backR = advanceRenin(lowR, 1, 120);
assert.ok(backR < lowR && backR < 0.05, `灌注回基线后肾素回落：${lowR.toFixed(3)} → ${backR.toFixed(3)}`);
const ledgerBefore = run(MAIN);
advanceRenin(0, 0.2, 60); // 只算驱动，不投递事件
assert.deepEqual(run(MAIN), ledgerBefore, '推进肾素驱动不改水盐账');
near(ledgerBefore.available.water, 10050, '驱动推进后可用水锚点未变');
near(ledgerBefore.available.salt, 1010, '驱动推进后可用盐锚点未变');
validate(ledgerBefore);
console.log('[测试7] 肾素纯驱动接口：通过（启始0、低灌注升、超时回落、不动水盐）');

// ---- 测试 8：膀胱不超容量（连续产尿远超容量，存不下的走 overflow 漏出）----

let capped = initial();
for (let i = 1; i <= 8; i++) {
  capped = applyEvent(capped, {
    id: `kidney-cap-${i}`, kind: 'kidney', at: `t=${i}`,
    filter: { water: 200, salt: 20, nitrogen: 0 },
    reabsorb: { water: 0, salt: 0, nitrogen: 0 },
  });
}
assert.ok(capped.bladder.water <= BLADDER_CAP + 1e-9,
  `膀胱不得超容量：${capped.bladder.water} mL > ${BLADDER_CAP} mL`);
assert.ok(capped.external.overflow.water > 0, '产尿远超容量时应有不自主漏尿');
validate(capped);
console.log('[测试8] 膀胱不超容量：通过（超出进 overflow，validate 全过）');

// ---- 测试 9：正常节奏不漏尿（既有对账场景 overflow 全为零）----

for (const [name, s] of [
  ['主场', main], ['无排尿', noVoid], ['部分排尿', partial],
  ['两次饮水+咸饭', gdAbsorbed], ['净排酸补碱', afterFull],
]) {
  assert.equal(s.external.overflow.water, 0, `${name} 正常节奏不应有不自主漏尿`);
}
console.log('[测试9] 正常节奏不漏尿：通过（既有对账场景 overflow.water === 0）');

// ---- 输出：事件流、盆余额、四本账 ----

console.log('\n--- 事件流（最小固定，逐笔提交） ---');
for (const e of MAIN) {
  console.log(`  ${e.id.padEnd(10)} ${e.kind.padEnd(8)} ${e.at}`);
}

console.log('\n--- 收尾各盆 ---');
console.log(`  胃肠       水 ${main.gi.water.toFixed(0)}  盐 ${main.gi.salt.toFixed(0)}  氮 ${main.gi.nitrogen.toFixed(1)}`);
console.log(
  `  可用体液   水 ${main.available.water.toFixed(0)}  盐 ${main.available.salt.toFixed(0)}  氮 ${main.available.nitrogen.toFixed(1)}  缓冲 ${main.available.buffer.toFixed(1)}`
);
console.log(
  `  膀胱       水 ${main.bladder.water.toFixed(0)}  盐 ${main.bladder.salt.toFixed(0)}  氮 ${main.bladder.nitrogen.toFixed(1)}  酸 ${main.bladder.acid.toFixed(1)}`
);
console.log(
  `  实际排尿   水 ${main.external.void.water.toFixed(0)}  盐 ${main.external.void.salt.toFixed(0)}  氮 ${main.external.void.nitrogen.toFixed(1)}  酸 ${main.external.void.acid.toFixed(1)}`
);
console.log(`  实际出汗   水 ${main.external.sweat.water.toFixed(0)}  盐 ${main.external.sweat.salt.toFixed(0)}`);

console.log('\n--- 四本守恒（左 = 右，残差 < 1e-9） ---');
const lhs = {
  水: START.water + main.external.drink.water + main.external.meal.water,
  盐: START.salt + main.external.meal.salt,
  氮: START.nitrogen + main.external.meal.nitrogen,
  酸: START.acid,
  碱: START.buffer + main.sources.buffer,
};
const rhs = {
  水: main.gi.water + main.available.water + main.bladder.water + main.external.sweat.water + main.external.void.water,
  盐: main.gi.salt + main.available.salt + main.bladder.salt + main.external.sweat.salt + main.external.void.salt,
  氮: main.gi.nitrogen + main.available.nitrogen + main.bladder.nitrogen + main.external.void.nitrogen,
  酸: main.available.acid + main.bladder.acid + main.external.void.acid,
  碱: main.available.buffer,
};
for (const k of Object.keys(lhs)) {
  console.log(`  ${k}：${lhs[k].toFixed(3)} = ${rhs[k].toFixed(3)}  残差 ${(lhs[k] - rhs[k]).toExponential(2)}`);
}

// ---- 测试 4：细胞内外水交换 ----
const cellsBalanced = initial();
assert.equal(exchange(cellsBalanced, 1), cellsBalanced, '基线交换应恒等返回，不产生新状态');
near(cellVolumeRatio(cellsBalanced), 1, '基线细胞体积比须为 1');

const salty = clone(initial());
salty.available.salt *= 1.2;
const afterSalty = exchange(salty, 30);
near(afterSalty.cells.interstitial + afterSalty.cells.intracellular, PERIPHERAL_ML, '高盐后两格合计仍为 7000');
assert.ok(cellVolumeRatio(afterSalty) < 0.99,
  `高盐应让细胞皱缩，实际 ${cellVolumeRatio(afterSalty).toFixed(6)}`);

const diluted = clone(initial());
diluted.available.water += 1000;
const afterDilute = exchange(diluted, 30);
near(afterDilute.cells.interstitial + afterDilute.cells.intracellular, PERIPHERAL_ML, '稀释后两格合计仍为 7000');
assert.ok(cellVolumeRatio(afterDilute) > 1.01,
  `稀释应让细胞肿胀，实际 ${cellVolumeRatio(afterDilute).toFixed(6)}`);
console.log('[测试4] 细胞内外水交换：通过（平衡恒等、高盐皱缩、稀释肿胀、两格和守恒）');

console.log('\n--- 说明 ---');
console.log('  尿液进膀胱不是体外排出：kidney/netAcid 只把物质从可用体液移到膀胱，全身总量未变；');
console.log('  只有 void 确认后才计入排尿流出。无排尿对照里膀胱照涨，四本账仍平。');
console.log('  本验算只核账本守恒，不宣称已验证肾调参、体液分区或动态渗透压。');
}
