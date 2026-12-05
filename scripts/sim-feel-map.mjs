// 感觉层映射原型（readouts → 她自己的感觉）。
// 只读复用 scripts/sim-body-day.mjs 真跑出的快照：在内存里加载它并追加几条导出，
// 磁盘上的既有文件一个字都不改；不接 packages/，不碰她说话。
// 跑法：node scripts/sim-feel-map.mjs [--json]
// 自测：QQBOT_FEEL_GLUCOSE_MMOL=3.0 node scripts/sim-feel-map.mjs（把血糖临时改成 3.0）
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 在内存里给身体模拟追加导出：它的样例行没带体温和血糖，直接从真跑快照取。 */
async function loadBodyDay() {
  let src = readFileSync(join(HERE, 'sim-body-day.mjs'), 'utf8');
  src = src.replace(/(from\s+')(\.\/sim-body-[^']+)(')/g,
    (_all, prefix, rel, suffix) => prefix + pathToFileURL(join(HERE, rel.slice(2))).href + suffix);
  src += '\nexport { initialSnapshot, ingest, FACTS, settleTo, END };\n';
  return import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
}

// 全部数值阈值集中在这一处。标【设计假设】的是本原型新定的，其余有出处。
export const TH = Object.freeze({
  // sim-body-glucose.mjs 的 P.B0=5 g 注明「量纲：浓度×血容量」，模拟里只有克，没有 mmol/L。
  bloodVolumeL: 5,     // 【设计假设】把 toy 血池克数换算成 mmol/L 时用的血容量
  gramPerMmol: 0.18,   // 葡萄糖摩尔质量 180 g/mol（物理常量，不是设计假设）
  // 37.2 是 sim-body-day.mjs 热感输入 clamp((coreTemp-37.2)*50,0,100) 的起点。
  tempFaintC: 37.2,    // 出处：sim-body-day.mjs:453
  tempClearC: 37.5,    // 【设计假设】
  tempStrongC: 38,     // 任务给定：体温≥38 → 难受
  // 血糖 mmol/L：3.9 由任务给定；3.0、4.4 为【设计假设】。
  glucoseFaint: 4.4,   // 【设计假设】
  glucoseClear: 3.9,   // 任务给定：血糖<3.9 → 乏力/心慌
  glucoseStrong: 3.0,  // 【设计假设】
  // 疲劳 0..1：真跑最大 0.408、走路末 0.366、不活动 0.096（sim-body-day 输出）。
  fatigueFaint: 0.10,  // 【设计假设】
  fatigueClear: 0.20,  // 【设计假设】
  fatigueStrong: 0.35, // 【设计假设】
  // 心率：静息取当天真跑最低值 70；高出多少算明显为【设计假设】。
  hrFaint: 8,          // 【设计假设】
  hrClear: 15,         // 【设计假设】
  hrStrong: 30,        // 【设计假设】
  // 睡眠债越低越睡够：真跑入睡后 0.604~0.619，白天 0.83~0.97。
  debtClear: 0.65,     // 【设计假设】对齐真跑一整夜后的债
  debtFaint: 0.75,     // 【设计假设】
});

// 维度、档位和门槛沿用 packages/bot/src/emotion/feelings.ts 与 dsh-plugins/.../feeling-params.mjs 的默认值。
export const FEEL = Object.freeze({
  faintAt: 0.6,
  clearAt: 1.2,
  strongAt: 2.2,
  cap: 3.4,
  amplitude: Object.freeze({ 1: 0.8, 2: 1.5, 3: 2.6 }),
  kinds: Object.freeze(['joy', 'relief', 'worry', 'sad', 'annoyed', 'tired']),
  name: Object.freeze({ joy: '开心', relief: '松了口气', worry: '担心', sad: '难过', annoyed: '烦', tired: '累' }),
});

export const glucoseToMmol = (grams) => grams / (TH.bloodVolumeL * TH.gramPerMmol);

export const levelOf = (weight) =>
  weight >= FEEL.strongAt ? 'strong' : weight >= FEEL.clearAt ? 'clear' : weight >= FEEL.faintAt ? 'faint' : 'none';

function felt(kind, label, strength, cause) {
  const weight = FEEL.amplitude[strength];
  return { kind, label, strength, weight, level: levelOf(weight), cause };
}
const strengthOf = (value, low, mid, high) => value >= high ? 3 : value >= mid ? 2 : value >= low ? 1 : 0;

// 每一条映射都是纯函数：同样的读数永远算出同样的感觉，不存状态。
export function feverFeel(coreTempC) {
  const s = strengthOf(coreTempC, TH.tempFaintC, TH.tempClearC, TH.tempStrongC);
  return s ? [felt('sad', '难受', s, `核心温 ${coreTempC.toFixed(2)}°C`)] : [];
}
export function lowGlucoseFeels(glucoseMmol) {
  if (glucoseMmol >= TH.glucoseFaint) return [];
  const s = glucoseMmol <= TH.glucoseStrong ? 3 : glucoseMmol < TH.glucoseClear ? 2 : 1;
  const out = [felt('tired', '乏力', s, `血糖 ${glucoseMmol.toFixed(2)} mmol/L`)];
  if (s >= 2) out.push(felt('worry', '心慌', s - 1, `血糖 ${glucoseMmol.toFixed(2)} mmol/L`)); // 乏力/心慌并列【设计假设】
  return out;
}
export function fatigueFeel(fatigue) {
  const s = strengthOf(fatigue, TH.fatigueFaint, TH.fatigueClear, TH.fatigueStrong);
  return s ? [felt('tired', '困', s, `疲劳 ${fatigue.toFixed(3)}`)] : [];
}
export function tenseFeel(hr, restingHr, active = false) {
  // 活动中的高心率是运动生理反应，不是她心里的紧张（2026-12-05 修：09:00 心率 130 是走路抬起来的）。
  if (active) return [];
  const s = strengthOf(hr - restingHr, TH.hrFaint, TH.hrClear, TH.hrStrong);
  return s ? [felt('worry', '紧张', s, `心率 ${hr.toFixed(1)} bpm（静息 ${restingHr.toFixed(1)}）`)] : [];
}
export function restedFeel(sleepDebt) {
  const s = sleepDebt <= TH.debtClear ? 2 : sleepDebt <= TH.debtFaint ? 1 : 0;
  return s ? [felt('relief', '平静', s, `睡眠债 ${sleepDebt.toFixed(4)}`)] : [];
}

/** 一段 readouts → 这一刻的感觉档位。这里是映射原型，不做半衰期累积。 */
export function mapReadouts(r, restingHr) {
  const glucoseMmol = Number.isFinite(r.glucoseMmol) ? r.glucoseMmol : glucoseToMmol(r.glucoseG);
  const feels = [
    ...feverFeel(r.coreTempC),
    ...lowGlucoseFeels(glucoseMmol),
    ...fatigueFeel(r.fatigue),
    ...tenseFeel(r.hr, restingHr, r.active === true),
    ...restedFeel(r.sleepDebt),
  ].sort((a, b) => b.weight - a.weight || a.kind.localeCompare(b.kind));
  return { glucoseMmol, feels, primary: feels[0] ?? null };
}

const clock = (minute) => {
  const day = minute < 1440 ? '2026-12-02' : '2026-12-03';
  const m = minute % 1440;
  return `${day} ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** 真跑一整天，按小时取 32 个时刻（t=60..1920）。 */
export async function collectReadouts() {
  const mod = await loadBodyDay();
  const snap = mod.initialSnapshot();
  for (const fact of mod.FACTS) mod.ingest(snap, fact);
  const byMinute = new Map();
  mod.settleTo(snap, mod.END, { onMinute(s, t) {
    byMinute.set(t, {
      coreTempC: s.body.readouts.coreTemp,
      glucoseG: s.energy.circulation.glucosePool,
      hr: s.body.readouts.hr,
      fatigue: s.fatigue,
      sleepDebt: s.sleep.debt,
      activityMinutes: s.activity.minutes,
    });
  } });
  const restingHr = Math.min(...[...byMinute.values()].map((r) => r.hr));
  const flag = process.env.QQBOT_FEEL_GLUCOSE_MMOL;
  const injected = flag !== undefined && flag !== '' && Number.isFinite(Number(flag)) ? Number(flag) : null;
  const minutes = [...byMinute.keys()].filter((m) => m % 60 === 0).sort((a, b) => a - b);
  // 本分钟是否在活动：活动剂量累计值比上一分钟增加即为在活动（s.activity.minutes，sim-body-day.mjs:893）。
  const activeMinutes = new Set();
  let prevAct = null;
  for (const t of [...byMinute.keys()].sort((a, b) => a - b)) {
    const act = byMinute.get(t).activityMinutes;
    if (prevAct !== null && act > prevAct) activeMinutes.add(t);
    prevAct = act;
  }
  return {
    restingHr,
    injected,
    rows: minutes.map((minute) => ({
      minute, time: clock(minute), active: activeMinutes.has(minute), raw: byMinute.get(minute),
    })),
  };
}

async function main() {
  const isJson = process.argv.includes('--json');
  const { restingHr, injected, rows } = await collectReadouts();
  const hrFlag = process.env.QQBOT_FEEL_HR;
  const hrInjected = hrFlag !== undefined && hrFlag !== '' && Number.isFinite(Number(hrFlag)) && Number(hrFlag) > 0
    ? Number(hrFlag) : null;
  const out = rows.map(({ minute, time, active, raw }) => {
    const glucoseMmol = injected ?? glucoseToMmol(raw.glucoseG);
    // 自测注入只作用在「不在活动」的时刻：用来证明真紧张不会被门控吃掉。
    const hr = hrInjected !== null && !active ? hrInjected : raw.hr;
    const mapped = mapReadouts({ ...raw, glucoseMmol, hr, active }, restingHr);
    return {
      minute,
      time,
      coreTempC: +raw.coreTempC.toFixed(2),
      glucoseMmol: +mapped.glucoseMmol.toFixed(2),
      glucoseG: +raw.glucoseG.toFixed(3),
      hr: +hr.toFixed(1),
      active,
      fatigue: +raw.fatigue.toFixed(3),
      sleepDebt: +raw.sleepDebt.toFixed(4),
      feels: mapped.feels.map((f) => ({ kind: f.kind, label: f.label, strength: f.strength, weight: f.weight, level: f.level })),
      primary: mapped.primary ? `${mapped.primary.label}/${mapped.primary.kind}/${mapped.primary.level}` : '无',
    };
  });

  if (isJson) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else {
    console.log(`# 感觉层映射原型 | 真跑 sim-body-day.mjs | 静息心率(全天最低)=${restingHr.toFixed(1)} bpm`
      + (injected !== null ? ` | 血糖自测注入=${injected} mmol/L` : '')
      + (hrInjected !== null ? ` | 心率自测注入=${hrInjected} bpm（只作用在非活动时刻）` : ''));
    console.log('时刻\t体温(°C)\t血糖(mmol/L)\t疲劳\t心率(bpm)\t睡眠债\t活动\tfeel');
    for (const r of out) {
      console.log(`${r.time}\t${r.coreTempC.toFixed(2)}\t${r.glucoseMmol.toFixed(2)}\t${r.fatigue.toFixed(3)}\t`
        + `${r.hr.toFixed(1)}\t${r.sleepDebt.toFixed(4)}\t${r.active ? '是' : '否'}\t`
        + (r.feels.length ? r.feels.map((f) => `${f.label}(${f.kind}/${f.level})`).join(' + ') : '无'));
    }
  }
}

if (import.meta.main) await main();
