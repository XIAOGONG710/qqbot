// 睡眠分期输出（第 27 项）：把 sleep-phase 的 sleep/awake 段展开成 N1/N2/N3/REM。
//
// 参数是通用睡眠结构假设（AASM 常识：约 90 分钟一个周期、前半夜深睡多、
// 后半夜 REM 变长），**没有**用 Sleep-EDF 那 12 夜拟合任何系数。
// 输出只有分钟数与占比，不生成某晚的短醒事实；未分期（?）模型不产，记 0。
import assert from 'node:assert/strict';

export const P = Object.freeze({
  CYCLE_MIN: 90,        // 一个非快速眼动-快速眼动周期
  N1_ONSET_MIN: 5,      // 入睡头几分钟
  N1_CYCLE_MIN: 2,      // 周期交界处的短暂 N1
  DEEP_FROM: 28,        // 深睡在周期内的起点
  DEEP_MIN: 22,         // 每个前半夜周期的深睡分钟
  DEEP_CYCLES: 3,       // 只有前三个周期有深睡
  REM_BASE: 14,         // 首个周期末尾的 REM 分钟
  REM_GROWTH: 3.5,      // 每周期 REM 变长
  REM_CAP: 30,
});

const stageOf = (cycleIdx, cyclePos, o) => {
  const remLen = Math.min(o.REM_CAP, o.REM_BASE + o.REM_GROWTH * cycleIdx);
  if (cyclePos < o.N1_CYCLE_MIN) return 'N1';
  if (cycleIdx === 0 && cyclePos < o.N1_ONSET_MIN) return 'N1';
  if (cycleIdx < o.DEEP_CYCLES && cyclePos >= o.DEEP_FROM && cyclePos < o.DEEP_FROM + o.DEEP_MIN) return 'N3';
  if (cyclePos >= o.CYCLE_MIN - remLen) return 'R';
  return 'N2';
};

// staging: sleep-phase 夜结算里的 [{from, to, state:'sleep'|'awake'}]，单位小时。
// 返回按分钟展开、连续同阶段合并的段，以及各阶段分钟数。
export function stagesOfNight(staging, opts = {}) {
  const o = { ...P, ...opts };
  assert.ok(Array.isArray(staging) && staging.length > 0, 'staging 不能为空');
  const epoch = [];
  let slept = 0;
  for (const seg of staging) {
    assert.ok(seg.to >= seg.from, '段结束不能早于开始');
    const minutes = Math.round((seg.to - seg.from) * 60);
    if (seg.state !== 'sleep') {
      for (let i = 0; i < minutes; i++) epoch.push('W');
      continue;
    }
    for (let i = 0; i < minutes; i++) {
      const cycleIdx = Math.floor(slept / o.CYCLE_MIN);
      epoch.push(stageOf(cycleIdx, slept - cycleIdx * o.CYCLE_MIN, o));
      slept += 1;
    }
  }
  const rows = [];
  for (const stage of epoch) {
    const last = rows[rows.length - 1];
    if (last && last.stage === stage) last.minute += 1;
    else rows.push({ minute: 1, stage });
  }
  const minutes = { W: 0, N1: 0, N2: 0, N3: 0, R: 0, unscored: 0 };
  for (const stage of epoch) minutes[stage] += 1;
  return { rows, minutes, total: epoch.length };
}

export function summarizeStages(result) {
  const m = result.minutes;
  const light = m.N1 + m.N2;
  const deep = m.N3;
  const rem = m.R;
  const sleep = light + deep + rem;
  assert.ok(Math.abs(sleep + m.W - result.total) < 1e-9, '分期分钟数不等于夜长');
  return {
    totalMin: result.total, sleepMin: sleep, wakeMin: m.W,
    lightMin: light, deepMin: deep, remMin: rem, unscoredMin: m.unscored,
    lightOfSleep: sleep ? light / sleep : null,
    deepOfSleep: sleep ? deep / sleep : null,
    remOfSleep: sleep ? rem / sleep : null,
  };
}

// 把整夜三等分，算每一段里深睡与 REM——验证「前半夜深睡、后半夜 REM」的结构。
export function thirdsOf(result) {
  const epoch = [];
  for (const seg of result.rows) for (let i = 0; i < seg.minute; i++) epoch.push(seg.stage);
  const third = Math.floor(epoch.length / 3);
  const cut = (list) => {
    const b = { N1: 0, N2: 0, N3: 0, R: 0, W: 0 };
    for (const s of list) b[s] += 1;
    return { sleep: b.N1 + b.N2 + b.N3 + b.R, deep: b.N3, rem: b.R, wake: b.W };
  };
  return [0, 1, 2].map((i) => cut(epoch.slice(i * third, i === 2 ? epoch.length : (i + 1) * third)));
}

const ok = (cond, msg) => assert.ok(cond, msg);

// —— 自检（无外部数据）——
{
  const staging = [{ from: 0, to: 7, state: 'sleep' }];
  const r = stagesOfNight(staging);
  const s = summarizeStages(r);
  const th = thirdsOf(r);
  ok(r.total === 420, '夜长 420 分钟');
  ok(s.sleepMin === 420, '全睡夜没有觉醒');
  ok(s.lightOfSleep > 0.5 && s.lightOfSleep < 0.75, `轻睡占比 ${s.lightOfSleep}`);
  ok(s.deepOfSleep > 0.1 && s.deepOfSleep < 0.25, `深睡占比 ${s.deepOfSleep}`);
  ok(s.remOfSleep > 0.12 && s.remOfSleep < 0.3, `REM 占比 ${s.remOfSleep}`);
  ok(th[0].deep > th[2].deep, '前半夜深睡多于后半夜');
  ok(th[2].rem > th[0].rem, '后半夜 REM 多于前半夜');
  ok(th[0].deep > 40, `前三分之一深睡 ${th[0].deep} 分钟`);
  ok(th[2].rem > th[0].rem * 1.5, `后三分之一 REM ${th[2].rem} 分钟 vs 前 ${th[0].rem}`);

  // 短夜：REM 变短是生理事实，不是 bug
  const short = summarizeStages(stagesOfNight([{ from: 0, to: 3, state: 'sleep' }]));
  ok(short.remMin < s.remMin * 0.6, '短夜 REM 更少');
  ok(short.remOfSleep > 0.08, `短夜 REM 占比 ${short.remOfSleep}`);

  // 中段觉醒：计入 W，不改变分期
  const broken = stagesOfNight([
    { from: 0, to: 2, state: 'sleep' },
    { from: 2, to: 2.1, state: 'awake' },
    { from: 2.1, to: 5, state: 'sleep' },
  ]);
  const sb = summarizeStages(broken);
  ok(sb.wakeMin === 6, `中段觉醒 ${sb.wakeMin} 分钟`);
  ok(sb.sleepMin === 294, `睡眠 ${sb.sleepMin} 分钟`);

  // 只有五类阶段，未分期为 0
  const set = new Set(broken.rows.map((x) => x.stage));
  ok([...set].every((x) => ['N1', 'N2', 'N3', 'R', 'W'].includes(x)), '只有五类阶段');
  ok(sb.unscoredMin === 0, '模型不产未分期');

  console.log('睡眠分期输出：自检通过（无外部数据）。');
  console.log('  420 分钟全睡夜：轻睡', (s.lightOfSleep * 100).toFixed(1), '% / 深睡',
    (s.deepOfSleep * 100).toFixed(1), '% / REM', (s.remOfSleep * 100).toFixed(1), '%');
  console.log('  前/中/后三分之一：深睡', th.map((t) => t.deep).join('/'), '分钟；REM',
    th.map((t) => t.rem).join('/'), '分钟');
}
