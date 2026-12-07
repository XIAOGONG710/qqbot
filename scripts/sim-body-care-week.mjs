// 按护理规程给植物人身体喂输入，连跑一周，看它会不会自己出事。
// 输入全按成人植物人的护理来：鼻饲四点、每次冲管、每两小时翻身、被动关节活动、夜间维持液。
// 这不是她在过日子，是「这具身体能不能不出事地维持下去」的验收。
// 跑法：node scripts/sim-body-care-week.mjs [--days 7]
import assert from 'node:assert/strict';
import { careWeekProbe } from './sim-body-day.mjs';

const DAY1 = '2026-12-02';
const T0 = Date.parse(`${DAY1}T00:00:00+08:00`);
const MINUTES_PER_DAY = 1440;
const days = (() => {
  const flag = process.argv.indexOf('--days');
  if (flag < 0) return 7;
  const value = Number(process.argv[flag + 1]);
  assert.ok(Number.isInteger(value) && value >= 1 && value <= 30, '--days 要 1..30 的整数');
  return value;
})();

const K = { MEAL: '进餐', DRINK: '饮水', ACT: '活动', POSE: '姿势', SLEEP: '确认入睡', WAKE: '确认醒来', VOID: '排尿' };
const F = (id, kind, at, extra = {}) => ({ id, kind, at, ...extra });

const dayOf = (index) => {
  const d = new Date(T0 + index * MINUTES_PER_DAY * 60000 + 8 * 3_600_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};
const at = (day, hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return Math.floor((Date.parse(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`) - T0) / 60000);
};

// 每份 400 ml：碳水压到 17.5 g（全天 70 g），脂肪 25 g、蛋白 15 g。
// 碳水不按「五成供能」给：这具身体的静息利用只有 0.05 g/min（约 72 g/天，规格里的设计值，只算葡萄糖），
// 多出来的碳水没有去处（没有糖转脂、也没有尿糖），只能堆在血池里。先按它吃得下的量喂。
// 水量按实测补：入 1800 ml/天时细胞外液每天掉 1.4 升（平均压三天降 4、心率升 3.4），
// 3200 ml/天仍掉 0.67 升，4200 ml/天又反过来涨（平均压七天升 3.3），所以配到 3900 ml/天。
const FEED = { water: 400, carb: 31.25, protein: 15, fat: 35, res: 8, salt: 2, temp: 37, spiciness: 0, greasiness: 0.5 };
const FEED_TIMES = ['07:00', '11:00', '15:00', '19:00'];
const FLUSH_ML = 50;
const MAINTAIN_TIMES = ['01:00', '05:00', '09:00', '13:00', '17:00', '21:00']; // 维持液，每次 350 ml
const MAINTAIN_ML = 350;
// 一天的水：鼻饲 4×400 + 冲管 4×50 + 维持 6×350 = 3900 ml。这个数是实测出来的——
// 1800 ml 时细胞外液每天掉 1.4 升、平均压一周降 4；3200 ml 仍掉 0.67 升；4200 ml 反过来涨。
const SLEEP_AT = '22:30';
const WAKE_AT = '06:30';
const PASSIVE_TIMES = ['09:00', '16:00'];
const PASSIVE_MINUTES = 20;
const POSTURES = ['仰卧', '左侧卧', '右侧卧'];

// 每天两次推出去转：上午一次、下午一次，各半小时。这不是她自己想出门——
// 她不会想。是照护规程里"避免长期卧床、给点日光和新鲜空气"那一条。
// 推出去时皮肤面对的是室外气温，不是屋里那二十几度。
const OUTINGS = [['10:10', '10:40'], ['15:20', '15:50']];

function carePlan(dayIndex) {
  const day = dayOf(dayIndex);
  const facts = [];
  const tag = `d${dayIndex}`;
  facts.push(F(`${tag}-sleep`, K.SLEEP, at(day, SLEEP_AT)));
  facts.push(F(`${tag}-wake`, K.WAKE, at(day, WAKE_AT)));
  FEED_TIMES.forEach((hhmm, i) => {
    facts.push(F(`${tag}-feed-${i}`, K.MEAL, at(day, hhmm), { hhmm, ...FEED }));
    const [h, m] = hhmm.split(':').map(Number);
    const flushAt = `${String(h).padStart(2, '0')}:${String(m + 5).padStart(2, '0')}`;
    facts.push(F(`${tag}-flush-${i}`, K.DRINK, at(day, flushAt), { hhmm: flushAt, water: FLUSH_ML }));
  });
  MAINTAIN_TIMES.forEach((hhmm, i) => {
    facts.push(F(`${tag}-maintain-${i}`, K.DRINK, at(day, hhmm), { hhmm, water: MAINTAIN_ML }));
  });
  // 每两小时翻身，姿势轮着来。植物人不会自己动，全靠这一手防压疮。
  for (let hour = 0; hour < 24; hour += 2) {
    const hhmm = `${String(hour).padStart(2, '0')}:00`;
    facts.push(F(`${tag}-turn-${hour}`, K.POSE, at(day, hhmm), {
      phase: '翻身', posture: '躺', side: POSTURES[(hour / 2) % POSTURES.length],
    }));
  }
  // 留置尿管：每两小时放空一次（fraction 1 = 这一袋全排）。没有这条膀胱只会一直涨。
  // 为什么要两小时：这具身体产尿约 2.5–3 ml/min（每天四升上下），四小时能攒到六百多毫升，两小时才是一袋正常容量。
  for (let hour = 0; hour < 24; hour += 2) {
    const hhmm = `${String(hour).padStart(2, '0')}:30`;
    facts.push(F(`${tag}-void-${hour}`, K.VOID, at(day, hhmm), { fraction: 1 }));
  }
  // 轮椅外出：换成坐姿出门，回来再躺下。
  OUTINGS.forEach(([from, to], i) => {
    facts.push(F(`${tag}-outing-on-${i}`, K.POSE, at(day, from), {
      phase: '外出', posture: '坐', side: '轮椅',
    }));
    facts.push(F(`${tag}-outing-off-${i}`, K.POSE, at(day, to), {
      phase: '回屋', posture: '躺', side: POSTURES[0],
    }));
  });
  PASSIVE_TIMES.forEach((hhmm, i) => {
    const start = at(day, hhmm);
    facts.push(F(`${tag}-passive-on-${i}`, K.ACT, start, { phase: '开始', action: '被动活动', intensity: 1 }));
    facts.push(F(`${tag}-passive-off-${i}`, K.ACT, start + PASSIVE_MINUTES, { phase: '停止', action: '被动活动', intensity: 0 }));
  });
  return facts;
}

const facts = Array.from({ length: days }, (_, i) => carePlan(i)).flat();
const until = days * MINUTES_PER_DAY;
const sampleMinutes = [];
for (let m = 0; m < until; m += 10) sampleMinutes.push(m);

// 哪一分钟人在外面。用同一套护理事实推，不另存一份时间表。
const outdoorMinutes = (() => {
  const set = new Set();
  for (let d = 0; d < days; d += 1) {
    const day = dayOf(d);
    for (const [from, to] of OUTINGS) {
      for (let m = at(day, from); m < at(day, to); m += 1) set.add(m);
    }
  }
  return set;
})();
const outdoorAtMinute = (minute) => outdoorMinutes.has(minute);

const started = Date.now();
const rows = careWeekProbe(facts, until, sampleMinutes, { outdoorAtMinute });
const elapsed = Date.now() - started;

const f = (v, digits = 1) => (typeof v === 'number' ? v.toFixed(digits) : String(v));
console.log(`--- 护理周（${days} 天，${facts.length} 条事实，模拟 ${until} 分钟，用时 ${elapsed} ms）---`);
console.log('天  时刻   睡  心率  平均压  血氧 核心温 皮肤温 血糖  肝糖原 膀胱  睡债  觉醒度  肌酐   BUN');
for (const row of rows) {
  // 采样是每十分钟一点，表格只按原来的四小时一刻钟打，免得满屏。
  const minuteOfDay = row.minute % MINUTES_PER_DAY;
  if (!(minuteOfDay % 60 === 40 && [0, 6, 12, 18].includes(Math.floor(minuteOfDay / 60)) || row.minute === until - 1)) continue;
  const day = Math.floor(row.minute / MINUTES_PER_DAY) + 1;
  const clock = String(Math.floor(minuteOfDay / 60)).padStart(2, '0') + ':' + String(minuteOfDay % 60).padStart(2, '0');
  console.log([
    String(day).padStart(2), clock.padStart(6), row.asleep ? ' 睡 ' : ' 醒 ',
    f(row.hr).padStart(5), f(row.map).padStart(7), f(row.spo2).padStart(5),
    f(row.coreTemp, 2).padStart(6), f(row.skinTemp, 2).padStart(6),
    f(row.glucose, 2).padStart(5), f(row.liverGlycogen, 1).padStart(6),
    f(row.bladder, 0).padStart(5),
    f(row.sleepDebt, 2).padStart(5), f(row.arousal, 3).padStart(6),
    f(row.creatinineUmolPerL).padStart(5), f(row.bunMmolPerL, 2).padStart(5),
  ].join('  '));
}
const span = (key) => {
  const values = rows.map((r) => r[key]).filter((v) => typeof v === 'number');
  return values.length === 0 ? '—' : `${Math.min(...values).toFixed(2)}~${Math.max(...values).toFixed(2)}`;
};
// 按周看趋势。一个月跑下来最怕的是「每周都在往下走」——单点都在安全带里，方向却在坏。
const weeks = [];
for (let w = 0; w * 7 * MINUTES_PER_DAY < until; w += 1) {
  const from = w * 7 * MINUTES_PER_DAY;
  const slice = rows.filter((r) => r.minute >= from && r.minute < from + 7 * MINUTES_PER_DAY);
  if (!slice.length) continue;
  const mean = (key) => slice.reduce((sum, r) => sum + r[key], 0) / slice.length;
  weeks.push(`第 ${w + 1} 周 平均压 ${mean('map').toFixed(2)}、心率 ${mean('hr').toFixed(2)}、血糖 ${mean('glucose').toFixed(2)}、核心温 ${mean('coreTemp').toFixed(2)}、睡债 ${mean('sleepDebt').toFixed(2)}`);
}
for (const line of weeks) console.log(line);
// 出去那半小时身体有没有反应。分开统计室内/室外两组，看皮肤温、核心温、心率差多少。
const outdoorRows = rows.filter((r) => outdoorAtMinute(r.minute));
const indoorRows = rows.filter((r) => !outdoorAtMinute(r.minute));
const avg = (list, key) => (list.length ? list.reduce((sum, r) => sum + r[key], 0) / list.length : NaN);
if (outdoorRows.length) {
  console.log(`外出采样 ${outdoorRows.length} 点：皮肤温 ${avg(outdoorRows, 'skinTemp').toFixed(2)} °C、核心温 ${avg(outdoorRows, 'coreTemp').toFixed(2)} °C、心率 ${avg(outdoorRows, 'hr').toFixed(1)} bpm`);
  console.log(`室内采样 ${indoorRows.length} 点：皮肤温 ${avg(indoorRows, 'skinTemp').toFixed(2)} °C、核心温 ${avg(indoorRows, 'coreTemp').toFixed(2)} °C、心率 ${avg(indoorRows, 'hr').toFixed(1)} bpm`);
  console.log(`皮肤温最低 ${Math.min(...rows.map((r) => r.skinTemp)).toFixed(2)} °C（室内最低 ${Math.min(...indoorRows.map((r) => r.skinTemp)).toFixed(2)}）`);
}

console.log(`全程实测：血糖 ${span('glucose')} g、肝糖原 ${span('liverGlycogen')} g、心率 ${span('hr')} bpm、平均压 ${span('map')} mmHg、核心温 ${span('coreTemp')} °C`);
console.log(`化验实测：肌酐 ${span('creatinineUmolPerL')} µmol/L、BUN ${span('bunMmolPerL')} mmol/L、`
  + `TG ${span('tgMmolPerL')}、TC ${span('tcMmolPerL')}、LDL ${span('ldlMmolPerL')}、HDL ${span('hdlMmolPerL')} mmol/L、`
  + `ALT ${span('altUL')}、AST ${span('astUL')} U/L`);

// 出没出事的判据。这些区间是宽的安全带，不是生理校准值：
// 越过就说明这具身体在护理规程下撑不住，得回头看是哪条账漏了。
const problems = [];
const check = (name, ok, detail) => { if (!ok) problems.push(`${name}：${detail}`); };
for (const row of rows) {
  const where = `第 ${Math.floor(row.minute / MINUTES_PER_DAY) + 1} 天第 ${row.minute % MINUTES_PER_DAY} 分钟`;
  for (const [key, value] of Object.entries(row)) {
    check('读数不是有限数', typeof value !== 'number' || Number.isFinite(value), `${where} ${key}=${value}`);
  }
  check('核心温', row.coreTemp >= 35.5 && row.coreTemp <= 38.5, `${where} ${f(row.coreTemp, 2)} °C`);
  check('心率', row.hr >= 40 && row.hr <= 110, `${where} ${f(row.hr)} bpm`);
  check('平均动脉压', row.map >= 60 && row.map <= 120, `${where} ${f(row.map)} mmHg`);
  check('血氧', row.spo2 >= 88, `${where} ${f(row.spo2)} %`);
  check('血糖', row.glucose >= 3.5, `${where} ${f(row.glucose, 2)} g（按 1 g ↔ 1 mmol/L）`);
  check('肝糖原不为负', row.liverGlycogen >= 0, `${where} ${f(row.liverGlycogen)} g`);
  check('膀胱', row.bladder >= 0 && row.bladder <= 700, `${where} ${f(row.bladder, 0)} ml`);
  check('睡眠债', row.sleepDebt >= 0 && row.sleepDebt <= 5, `${where} ${f(row.sleepDebt, 2)}`);
  // 化验项：按成人参考区间给宽安全带。缺数（null）算问题——这个阶段要的就是「每一项都算得出来、都不越界」。
  check('肌酐缺失', typeof row.creatinineUmolPerL === 'number', `${where} null`);
  check('肌酐', row.creatinineUmolPerL >= 40 && row.creatinineUmolPerL <= 110, `${where} ${f(row.creatinineUmolPerL)} µmol/L`);
  check('BUN缺失', typeof row.bunMmolPerL === 'number', `${where} null`);
  check('BUN', row.bunMmolPerL >= 2.0 && row.bunMmolPerL <= 10, `${where} ${f(row.bunMmolPerL, 2)} mmol/L`);
  check('甘油三酯', row.tgMmolPerL >= 0.3 && row.tgMmolPerL <= 5, `${where} ${f(row.tgMmolPerL, 2)} mmol/L`);
  check('总胆固醇', row.tcMmolPerL >= 3.0 && row.tcMmolPerL <= 6.5, `${where} ${f(row.tcMmolPerL, 2)} mmol/L`);
  check('低密度脂蛋白', row.ldlMmolPerL >= 1.0 && row.ldlMmolPerL <= 4.5, `${where} ${f(row.ldlMmolPerL, 2)} mmol/L`);
  check('高密度脂蛋白', row.hdlMmolPerL >= 0.7 && row.hdlMmolPerL <= 2.5, `${where} ${f(row.hdlMmolPerL, 2)} mmol/L`);
  check('ALT', row.altUL >= 5 && row.altUL <= 50, `${where} ${f(row.altUL)} U/L`);
  check('AST', row.astUL >= 5 && row.astUL <= 50, `${where} ${f(row.astUL)} U/L`);
}

if (problems.length > 0) {
  console.error(`\n出了问题 ${problems.length} 条：`);
  for (const line of problems.slice(0, 20)) console.error(`  - ${line}`);
  if (problems.length > 20) console.error(`  …还有 ${problems.length - 20} 条`);
  process.exitCode = 1;
} else {
  console.log(`\n${days} 天没出事：核心温、心率、血压、血氧、血糖、膀胱、睡眠债、肌酐、BUN、血脂、肝酶都在安全带里。`);
}
