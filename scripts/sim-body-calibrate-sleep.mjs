// 睡眠基准的经验对照：只读本地公开的 Sleep-EDF Expanded v1.0.0 sleep-cassette Hypnogram EDF。
// 仅新增本脚本；不接线上、不联网、不提交、不改 sim-body-sleep-phase.mjs 的默认拟人参数与既有断言。
//
// 出处（原始研究 + 数据）：
//   Kemp B, Zwinderman AH, Tuk B, Kamphuisen HAC, Oberyé JJL. Analysis of a sleep-dependent
//     neuronal feedback loop: the slow-wave microcontinuity of the EEG. IEEE Trans Biomed Eng
//     47(9):1185-1194, 2000. DOI 10.1109/10.867928.
//   PhysioNet Sleep-EDF Database Expanded v1.0.0, sleep-cassette 子集（SC* 文件，1987-1991，
//     健康受试者、无睡眠相关药物；同一受试者连续两夜，约 20 h/夜）。
//     https://physionet.org/content/sleep-edfx/1.0.0/
//   Hypnogram 按 Rechtschaffen & Kales (1968) 人工分期：W/R/1/2/3/4/M/?，30 s 为一帧。
//   EDF+ 注释编码：https://www.edfplus.info/specs/edfplus.html
//   刻意不使用 sleep-telemetry（ST*）子集：它是 temazepam 干预研究，会混入药物效应。
//
// 跑法：
//   node scripts/sim-body-calibrate-sleep.mjs                 # 自检：合成 EDF，零网络
//   node scripts/sim-body-calibrate-sleep.mjs .tmp/sleep-edf  # 读本地 hypnogram 目录做对照
//
// 重要界限（输出中也会重申）：
//   - 分期只能给出各期时长/比例：S（睡眠债）、恢复量、昼夜相位都无法由分期反推；
//     本脚本只报告模型自身的 S，不宣称它被经验数据验证。
//   - 模型只分「睡/醒」，不产 N1/N2/N3/N4/R；故只比较双方都定义的「睡眠/清醒占比」，
//     轻/深/REM 仅作为经验描述单列，不硬凑成模型参数。
//   - 观测窗口取「首帧睡眠 → 末帧睡眠结束」的睡眠期（SPT），窗口内的短醒计入、
//     首睡前的长醒与末睡后的长醒/未分期帧排除；理由见 observationWindow()。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { INITIAL, night, runDays, simulateMeta } from './sim-body-sleep-phase.mjs';
import { stagesOfNight, summarizeStages, thirdsOf } from './sim-body-sleep-stages.mjs';

export const SOURCES = Object.freeze({
  dataset: 'PhysioNet Sleep-EDF Database Expanded v1.0.0 / sleep-cassette (SC*)',
  datasetUrl: 'https://physionet.org/content/sleep-edfx/1.0.0/',
  paper: 'Kemp et al., IEEE-BME 47(9):1185-1194 (2000), DOI 10.1109/10.867928',
  edfPlus: 'https://www.edfplus.info/specs/edfplus.html',
  excluded: 'sleep-telemetry (ST*): temazepam 干预研究，未纳入',
});

const STAGE = Object.freeze({
  'Sleep stage W': 'W',
  'Sleep stage 1': 'N1',
  'Sleep stage 2': 'N2',
  'Sleep stage 3': 'N3',
  'Sleep stage 4': 'N4',
  'Sleep stage R': 'R',
  'Sleep stage M': 'M',
  'Movement time': 'M',
  'Sleep stage ?': '?',
});
const SLEEP_STAGES = new Set(['N1', 'N2', 'N3', 'N4', 'R']); // 锚定窗口的「已分期睡眠」帧
const field = (buf, at, len) => buf.toString('ascii', at, at + len).trim();
const round = (v, n = 1) => Math.round(v * 10 ** n) / 10 ** n;

// ---------------------------------------------------------------------------
// EDF+ Hypnogram 解析（纯 Node，无依赖、无网络）。
// TAL 结构：Onset [0x15 Duration] 0x14 注释1 0x14 ... 0x00；
// 注释信号按字节流存字符，2 字节为一「样本」槽位；TAL 不跨数据记录。
// ---------------------------------------------------------------------------
function parseTal(bytes) {
  const sep = bytes.indexOf(0x14);
  if (sep < 0) return null;
  const head = bytes.subarray(0, sep).toString('latin1');
  const match = /^([+-][0-9.]+)(?:\x15([0-9.]+))?$/.exec(head);
  if (!match) return null; // 例如空注释的时间keeping TAL
  const tail = bytes.subarray(sep + 1);
  const end = tail.indexOf(0x00);
  const body = tail.subarray(0, end < 0 ? tail.length : end).toString('utf8');
  return {
    onsetSec: Number(match[1]),
    durationSec: match[2] ? Number(match[2]) : 0,
    labels: body.split('\x14').filter(Boolean),
  };
}

export function readHypnogram(buffer) {
  assert.equal(field(buffer, 0, 8), '0', '不是 EDF 文件');
  const headerBytes = Number(field(buffer, 184, 8));
  const recordCount = Number(field(buffer, 236, 8));
  const signalCount = Number(field(buffer, 252, 4));
  assert.ok(headerBytes > 256 && headerBytes <= buffer.length, 'EDF 头长度异常');
  assert.ok(recordCount >= 1 && signalCount >= 1, 'EDF 记录/信号数异常');

  const samples = [], labels = [];
  for (let i = 0; i < signalCount; i++) {
    const at = 256 + 256 * i;
    labels.push(field(buffer, at, 16));
    samples.push(Number(field(buffer, at + 216, 8)));
  }
  const annIndex = labels.indexOf('EDF Annotations');
  assert.ok(annIndex >= 0, '缺少 EDF Annotations 信号');
  const recordBytes = samples.reduce((sum, n) => sum + n * 2, 0);
  assert.ok(recordBytes > 0, '空数据记录');

  const annotations = [];
  let cursor = headerBytes;
  for (let r = 0; r < recordCount; r++) {
    const annStart = cursor + samples.slice(0, annIndex).reduce((sum, n) => sum + n * 2, 0);
    const bytes = buffer.subarray(annStart, annStart + samples[annIndex] * 2);
    let talStart = 0;
    for (let i = 0; i <= bytes.length; i++) {
      if (i === bytes.length || bytes[i] === 0x00) {
        if (i > talStart) {
          const tal = parseTal(bytes.subarray(talStart, i));
          if (tal) {
            for (const label of tal.labels) {
              const stage = STAGE[label];
              if (stage) annotations.push({
                onsetSec: tal.onsetSec, durationSec: tal.durationSec, stage, label,
              });
            }
          }
        }
        talStart = i + 1;
      }
    }
    cursor += recordBytes;
  }
  assert.ok(annotations.length > 0, '没有识别到分期注释');
  return {
    patient: field(buffer, 8, 80),
    startDate: field(buffer, 168, 8),
    startTime: field(buffer, 176, 8),
    annotations,
  };
}

// 观测窗口：首帧「已分期睡眠」(N1/N2/N3/N4/R) 起点 → 末帧这类睡眠终点。
// 窗口内所有帧（含穿插的 W、M、未分期 ?）按重叠部分计入；首睡前的长醒、
// 末睡后的长醒/未分期帧排除。理由：整段记录约 24 h，前后有大段清醒与未分期帧，
// 直接拿全长做分母会把「在床时间」混成「睡眠期」；锚在首末睡眠帧是保守且可复算的。
export function observationWindow(annotations) {
  const sleepEpochs = annotations.filter((a) => SLEEP_STAGES.has(a.stage));
  assert.ok(sleepEpochs.length > 0, '没有已分期睡眠帧');
  const startSec = Math.min(...sleepEpochs.map((a) => a.onsetSec));
  const endSec = Math.max(...sleepEpochs.map((a) => a.onsetSec + a.durationSec));
  assert.ok(endSec > startSec, '零长度窗口');
  const epochs = annotations
    .filter((a) => a.onsetSec < endSec && a.onsetSec + a.durationSec > startSec)
    .map((a) => {
      const from = Math.max(a.onsetSec, startSec) - startSec;
      const to = Math.min(a.onsetSec + a.durationSec, endSec) - startSec;
      return { stage: a.stage, from, to, sec: to - from };
    });
  const covered = epochs.reduce((sum, e) => sum + e.sec, 0);
  assert.ok(Math.abs(covered - (endSec - startSec)) < 1, '窗口未被分期连续覆盖');
  return { startSec, endSec, epochs };
}

export function empiricalStageMinutes(window) {
  const bucket = { W: 0, N1: 0, N2: 0, N3: 0, N4: 0, R: 0, M: 0, '?': 0 };
  for (const e of window.epochs) bucket[e.stage] += e.sec;
  const lightSec = bucket.N1 + bucket.N2;
  const deepSec = bucket.N3 + bucket.N4;
  const remSec = bucket.R;
  const sleepSec = lightSec + deepSec + remSec;
  const wakeSec = bucket.W;
  const windowSec = window.endSec - window.startSec;
  assert.ok(Math.abs(sleepSec + wakeSec + bucket.M + bucket['?'] - windowSec) < 1,
    '分期秒数不等于窗口长度');
  return {
    windowSec, lightSec, deepSec, remSec, sleepSec, wakeSec,
    movementSec: bucket.M, unscoredSec: bucket['?'],
    sleepFrac: sleepSec / windowSec,
    wakeFrac: wakeSec / windowSec,
    lightOfSleep: sleepSec ? lightSec / sleepSec : null,
    deepOfSleep: sleepSec ? deepSec / sleepSec : null,
    remOfSleep: sleepSec ? remSec / sleepSec : null,
  };
}

// 从既有模型的 staging 派生「阶段分钟数 + S」：当前脚本导出 staging 段而非 stagesMinutes，
// 这里不修改它，只在其输出上求和；分期不回写 S（既有测试 3 已保证这一点）。
// 经验窗口按时间三等分，算每段里深睡、REM、睡眠的分钟数——用来对照「前半夜深睡、后半夜 REM」。
export function empiricalThirds(window) {
  const windowSec = window.endSec - window.startSec;
  const cuts = [0, windowSec / 3, (2 * windowSec) / 3, windowSec];
  return [0, 1, 2].map((i) => {
    const b = { sleep: 0, deep: 0, rem: 0, wake: 0 };
    for (const e of window.epochs) {
      const overlap = Math.min(e.to, cuts[i + 1]) - Math.max(e.from, cuts[i]);
      if (overlap <= 0) continue;
      const min = overlap / 60;
      if (SLEEP_STAGES.has(e.stage)) {
        b.sleep += min;
        if (e.stage === 'N3' || e.stage === 'N4') b.deep += min;
        if (e.stage === 'R') b.rem += min;
      } else if (e.stage === 'W') b.wake += min;
    }
    return { sleep: round(b.sleep, 1), deep: round(b.deep, 1), rem: round(b.rem, 1), wake: round(b.wake, 1) };
  });
}

// 模型分期：用同一窗口起止构造夜，再把 sleep/awake 段展开成 N1/N2/N3/REM。
// 参数是通用睡眠结构假设，没有用这批数据拟合；S 不被分期改写。
export function modelStagesFromWindow(window, day = 0) {
  const n = runDays([modelNightFromWindow(window, day)], INITIAL).days[0];
  const stages = stagesOfNight(n.staging);
  return { night: n, stages, summary: summarizeStages(stages) };
}
export function modelStageMinutes(day) {
  let sleepMin = 0, awakeMin = 0;
  for (const seg of day.staging) {
    const minutes = (seg.to - seg.from) * 60;
    if (seg.state === 'sleep') sleepMin += minutes;
    else awakeMin += minutes;
  }
  return { sleepMin, awakeMin, S: day.S };
}

// 经验窗口边界 → 模型输入：只用窗口起止，不喂经验短醒（喂了会让睡/醒分钟数变成同义反复）。
// 时间以「距记录开始的小时数」为基准；只比较比例，不比较钟点或相位。
export function modelNightFromWindow(window, day = 0) {
  return night(day, window.startSec / 3600, window.endSec / 3600);
}

export function compareNight(emp, model) {
  const windowMin = emp.windowSec / 60;
  const modelWindowMin = model.sleepMin + model.awakeMin;
  return {
    windowMin, modelWindowMin,
    empSleepMin: emp.sleepSec / 60,
    empWakeMin: emp.wakeSec / 60,
    modelSleepMin: model.sleepMin,
    modelWakeMin: model.awakeMin,
    empSleepFrac: emp.sleepFrac,
    modelSleepFrac: modelWindowMin ? model.sleepMin / modelWindowMin : null,
    // 只有双方都定义的「睡眠占比」可比较；钟点、S、恢复、相位不在此列。
    sleepFracGap: emp.sleepFrac - (modelWindowMin ? model.sleepMin / modelWindowMin : 0),
    S: model.S,
  };
}

// 按人留出：被留出的整人（两夜）不参与「人群典型比例」的平均，仅作描述性验证。
// 这里没有任何模型参数被拟合或改动；只量化人与人之间的差异有多大。
export function leaveOnePersonOut(people) {
  const features = ['sleepFrac', 'wakeFrac', 'lightOfSleep', 'deepOfSleep', 'remOfSleep'];
  const perPerson = [];
  for (const person of people) {
    const train = people.filter((p) => p.id !== person.id);
    assert.ok(train.length >= 1, '留出后没有训练对象');
    const errors = {};
    for (const key of features) {
      const observed = person.summary[key];
      const values = train.map((p) => p.summary[key]).filter((v) => v != null);
      if (observed == null || values.length === 0) { errors[key] = null; continue; }
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      errors[key] = Math.abs(mean - observed);
    }
    perPerson.push({ id: person.id, errors });
  }
  const mae = {};
  for (const key of features) {
    const values = perPerson.map((p) => p.errors[key]).filter((v) => v != null);
    mae[key] = values.reduce((a, b) => a + b, 0) / values.length;
  }
  const observedSleep = people.map((person) => person.summary.sleepFrac).filter(Number.isFinite);
  const meanSleep = observedSleep.reduce((sum, value) => sum + value, 0) / observedSleep.length;
  const allSleepMae = observedSleep.reduce((sum, value) => sum + Math.abs(1 - value), 0) / observedSleep.length;
  return { perPerson, mae, meanSleep, allSleepMae };
}

// 目录扫描：只认 SC4ssNE<scorer>-Hypnogram.edf，按 ss 分组、必须两夜齐全；
// ST7*（telemetry/干预）与其它文件直接跳过。
export function loadCohort(dir) {
  const pattern = /^SC4(\d{2})(\d)E[A-Z]-Hypnogram\.edf$/;
  const files = readdirSync(dir).filter((f) => pattern.test(f)).sort();
  const byPerson = new Map();
  for (const file of files) {
    const [, subject, nightNo] = pattern.exec(file);
    const data = readHypnogram(readFileSync(join(dir, file)));
    const window = observationWindow(data.annotations);
    const emp = empiricalStageMinutes(window);
    assert.ok(emp.sleepFrac > 0 && emp.sleepFrac <= 1, `${file}: 睡眠占比越界`);
    if (!byPerson.has(subject)) byPerson.set(subject, { id: subject, nights: [], files: [] });
    byPerson.get(subject).nights.push({ file, nightNo: Number(nightNo), data, window, emp });
    byPerson.get(subject).files.push(file);
  }
  const people = [];
  for (const [id, person] of byPerson) {
    const nightNos = new Set(person.nights.map((n) => n.nightNo));
    if (!nightNos.has(1) || !nightNos.has(2)) continue; // 丢夜的受试者不纳入
    const patients = new Set(person.nights.map((n) => n.data.patient));
    assert.equal(patients.size, 1, `受试者 ${id} 两夜的 patient 字段不一致`);
    const totals = { windowSec: 0, sleepSec: 0, wakeSec: 0, lightSec: 0, deepSec: 0, remSec: 0 };
    for (const n of person.nights) {
      totals.windowSec += n.emp.windowSec;
      totals.sleepSec += n.emp.sleepSec;
      totals.wakeSec += n.emp.wakeSec;
      totals.lightSec += n.emp.lightSec;
      totals.deepSec += n.emp.deepSec;
      totals.remSec += n.emp.remSec;
    }
    person.summary = {
      sleepFrac: totals.sleepSec / totals.windowSec,
      wakeFrac: totals.wakeSec / totals.windowSec,
      lightOfSleep: totals.lightSec / totals.sleepSec,
      deepOfSleep: totals.deepSec / totals.sleepSec,
      remOfSleep: totals.remSec / totals.sleepSec,
    };
    people.push(person);
  }
  return { people, scannedFiles: files.length };
}

// ---------------------------------------------------------------------------
// 自检：合成 EDF 字节，不联网、不读任何真实数据。
// ---------------------------------------------------------------------------
function edfField(value, length) {
  return String(value).padEnd(length, ' ').slice(0, length);
}

function syntheticHypnogram(tals, startTime = '16.00.00') {
  const parts = [Buffer.from('+0\x14\x14\x00', 'utf8')]; // 时间keeping TAL
  for (const t of tals) parts.push(Buffer.from(`+${t.onset}\x15${t.duration}\x14${t.label}\x14\x00`, 'utf8'));
  const data = Buffer.concat(parts);
  const header = Buffer.alloc(512, 0x20);
  header.write(edfField(0, 8), 0, 'ascii');
  header.write(edfField('X F X Synthetic', 80), 8, 'ascii');
  header.write(edfField('Startdate 01-JAN-2026 X X X', 80), 88, 'ascii');
  header.write(edfField('01.01.26', 8), 168, 'ascii');
  header.write(edfField(startTime, 8), 176, 'ascii');
  header.write(edfField(512, 8), 184, 'ascii');
  header.write(edfField(1, 8), 236, 'ascii');
  header.write(edfField(0, 8), 244, 'ascii');
  header.write(edfField(1, 4), 252, 'ascii');
  const sig = 256;
  header.write(edfField('EDF Annotations', 16), sig, 'ascii');
  header.write(edfField('-32768', 8), sig + 120, 'ascii');
  header.write(edfField('32767', 8), sig + 128, 'ascii');
  header.write(edfField(Math.ceil(data.length / 2), 8), sig + 216, 'ascii');
  return Buffer.concat([header, data.length % 2 ? Buffer.concat([data, Buffer.from([0])]) : data]);
}

const SYNTHETIC_TALS = [
  { onset: 0, duration: 600, label: 'Sleep stage W' },    // 睡前长醒：窗口外
  { onset: 600, duration: 60, label: 'Sleep stage 1' },
  { onset: 660, duration: 120, label: 'Sleep stage 2' },
  { onset: 780, duration: 30, label: 'Sleep stage 3' },
  { onset: 810, duration: 30, label: 'Sleep stage 4' },
  { onset: 840, duration: 60, label: 'Sleep stage R' },
  { onset: 900, duration: 30, label: 'Sleep stage W' },   // 窗口内短醒
  { onset: 930, duration: 60, label: 'Sleep stage 2' },
  { onset: 990, duration: 60, label: 'Sleep stage W' },   // 终末长醒：窗口外
  { onset: 1050, duration: 30, label: 'Sleep stage ?' },  // 未分期：窗口外
];

export function selfCheck() {
  const parsed = readHypnogram(syntheticHypnogram(SYNTHETIC_TALS));
  assert.equal(parsed.annotations.length, 10, '时间keeping TAL 应被忽略');
  assert.equal(parsed.startTime, '16.00.00');

  const window = observationWindow(parsed.annotations);
  assert.deepEqual([window.startSec, window.endSec], [600, 990], '窗口锚在首末睡眠帧');
  const emp = empiricalStageMinutes(window);
  assert.equal(emp.lightSec, 240, '轻睡 = N1+N2');
  assert.equal(emp.deepSec, 60, '深睡 = N3+N4');
  assert.equal(emp.remSec, 60, 'REM');
  assert.equal(emp.wakeSec, 30, '窗口内穿插清醒计入，窗口外长醒排除');
  assert.equal(emp.unscoredSec, 0, '窗口外未分期帧排除');
  assert.ok(Math.abs(emp.sleepFrac - 360 / 390) < 1e-12, '经验睡眠占比');

  // 默认模型：无夜间短醒 → 整窗睡眠；与经验占比的差就是被模型省略的穿插清醒。
  const model = runDays([modelNightFromWindow(window)], INITIAL).days[0];
  const mm = modelStageMinutes(model);
  assert.ok(Math.abs(mm.sleepMin - 6.5) < 1e-9, '模型阶段分钟数来自 staging');
  assert.equal(mm.awakeMin, 0);
  assert.ok(mm.S < INITIAL.S, '模型 S 自行衰减，未被分期改写');
  const stages0 = modelStagesFromWindow(window);
  assert.equal(stages0.summary.wakeMin, 0, '模型全睡夜没有 W');
  assert.equal(stages0.summary.unscoredMin, 0, '模型不产未分期');
  // 6.5 分钟的合成窗口太短，REM 在 90 分钟周期末尾；用一整夜检查通用区间。
  const fullNight = runDays([night(0, 23, 7)], INITIAL).days[0];
  const fs_ = summarizeStages(stagesOfNight(fullNight.staging));
  assert.ok(fs_.remOfSleep > 0.1 && fs_.remOfSleep < 0.3, '模型 REM 占比在通用区间');
  assert.ok(fs_.deepOfSleep > 0.08 && fs_.deepOfSleep < 0.25, '模型深睡占比在通用区间');
  const et = empiricalThirds(window);
  assert.equal(et.length, 3, '经验三段');
  assert.ok(Math.abs(et.reduce((a, b) => a + b.sleep, 0) - emp.sleepSec / 60) < 0.5, '三段睡眠合计等于整窗睡眠');
  const cmp = compareNight(emp, mm);
  assert.ok(Math.abs(cmp.sleepFracGap + 30 / 390) < 1e-12, '睡眠占比差 = 窗口内清醒占比');

  // 起止窗口不同时：只比较「有定义的比例」，不拿绝对分钟数硬对齐。
  const differentSpan = { ...window, startSec: 0, endSec: 1200 };
  const other = modelStageMinutes(runDays([modelNightFromWindow(differentSpan)], INITIAL).days[0]);
  const otherCmp = compareNight(emp, other);
  assert.notEqual(otherCmp.modelWindowMin, cmp.modelWindowMin, '两窗口长度确实不同');
  assert.equal(otherCmp.modelSleepFrac, 1, '模型侧仍只定义睡/醒占比');
  assert.ok(Number.isFinite(otherCmp.sleepFracGap), '不同窗口下比例仍可比较');

  // 按人留出的描述性验证（合成 4 人，仅检查可复算与误差有限）。
  const fake = ['A', 'B', 'C', 'D'].map((id, i) => ({
    id,
    summary: {
      sleepFrac: 0.88 + i * 0.01, wakeFrac: 0.12 - i * 0.01,
      lightOfSleep: 0.5 + i * 0.01, deepOfSleep: 0.2 - i * 0.005, remOfSleep: 0.2,
    },
  }));
  const loo = leaveOnePersonOut(fake);
  assert.equal(loo.perPerson.length, 4);
  assert.ok(loo.mae.sleepFrac < loo.allSleepMae, '同一批留出个体的聚合比较具有可复算基线');
  assert.ok(Object.values(loo.mae).every((v) => v != null && Number.isFinite(v) && v >= 0));

  assert.deepEqual(INITIAL, { phaseOffset: 0, S: 0.8, fatigue: 0.3, factLog: [] }, '默认拟人参数未改');
  assert.equal(simulateMeta().production, false, '仍标注为非生产');
  return { parsed, window, emp, cmp, loo };
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
const clockOf = (recordingStart, offsetSec) => {
  const [h, m, s] = recordingStart.split('.').map(Number);
  const total = h * 3600 + m * 60 + s + offsetSec;
  return `${String(Math.floor(total / 3600) % 24).padStart(2, '0')}:${String(Math.floor(total / 60) % 60).padStart(2, '0')}`;
};
const pct = (v) => v == null ? 'n/a' : `${(v * 100).toFixed(1)}%`;

function report(dir) {
  const { people, scannedFiles } = loadCohort(dir);
  assert.ok(people.length >= 4, `至少 4 名双夜受试者（当前 ${people.length}）`);
  const loo = leaveOnePersonOut(people);

  console.log('\n--- 逐夜经验分期 vs 模型（SPT = 首帧睡眠→末帧睡眠结束，窗口内短醒计入）---');
  console.log('  受试者 夜  SPT(钟点)     窗长   轻睡   深睡   REM    醒    模型睡  睡占比(经验→模型)');
  let empSleepSum = 0, empWindowSum = 0, modelSleepSum = 0, gapSum = 0, nightCount = 0;
  for (const person of people) {
    person.nights.sort((a, b) => a.nightNo - b.nightNo);
    for (const n of person.nights) {
      const model = modelStageMinutes(runDays([modelNightFromWindow(n.window, 0)], INITIAL).days[0]);
      const cmp = compareNight(n.emp, model);
      empSleepSum += cmp.empSleepMin;
      empWindowSum += cmp.windowMin;
      modelSleepSum += cmp.modelSleepMin;
      gapSum += cmp.sleepFracGap;
      nightCount++;
      console.log(`  ${person.id}     ${n.nightNo}  ${clockOf(n.data.startTime, n.window.startSec)}→${clockOf(n.data.startTime, n.window.endSec)}`
        + `  ${round(cmp.windowMin, 0).toString().padStart(4)}m`
        + `  ${round(n.emp.lightSec / 60, 0).toString().padStart(4)}m`
        + `  ${round(n.emp.deepSec / 60, 0).toString().padStart(4)}m`
        + `  ${round(n.emp.remSec / 60, 0).toString().padStart(4)}m`
        + `  ${round(cmp.empWakeMin, 0).toString().padStart(4)}m`
        + `  ${round(cmp.modelSleepMin, 0).toString().padStart(5)}m`
        + `  ${pct(cmp.empSleepFrac)}→${pct(cmp.modelSleepFrac)}`);
    }
  }

  console.log('\n--- 模型分期 vs 经验分期（模型参数是通用睡眠结构，不用这批数据拟合）---');
  console.log('  受试者  模型轻/深/REM（占已分睡眠）    经验轻/深/REM');
  let modelLightSum = 0, modelDeepSum = 0, modelRemSum = 0, modelSleepSum2 = 0;
  const modelErr = { light: [], deep: [], rem: [] };
  for (const person of people) {
    const agg = { light: 0, deep: 0, rem: 0, sleep: 0 };
    for (const n of person.nights) {
      const s3 = modelStagesFromWindow(n.window).summary;
      agg.light += s3.lightMin; agg.deep += s3.deepMin; agg.rem += s3.remMin; agg.sleep += s3.sleepMin;
    }
    modelLightSum += agg.light; modelDeepSum += agg.deep; modelRemSum += agg.rem; modelSleepSum2 += agg.sleep;
    const p = person.summary;
    modelErr.light.push(Math.abs(agg.light / agg.sleep - p.lightOfSleep));
    modelErr.deep.push(Math.abs(agg.deep / agg.sleep - p.deepOfSleep));
    modelErr.rem.push(Math.abs(agg.rem / agg.sleep - p.remOfSleep));
    console.log(`  ${person.id}       ${pct(agg.light / agg.sleep)} / ${pct(agg.deep / agg.sleep)} / ${pct(agg.rem / agg.sleep)}`
      + `          ${pct(p.lightOfSleep)} / ${pct(p.deepOfSleep)} / ${pct(p.remOfSleep)}`);
  }
  console.log(`  全体模型：轻 ${pct(modelLightSum / modelSleepSum2)} / 深 ${pct(modelDeepSum / modelSleepSum2)} / REM ${pct(modelRemSum / modelSleepSum2)}`);
  const maeOf = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  console.log(`  模型 vs 经验（按人，不拟合）：轻 ${(maeOf(modelErr.light) * 100).toFixed(1)} / 深 ${(maeOf(modelErr.deep) * 100).toFixed(1)} / REM ${(maeOf(modelErr.rem) * 100).toFixed(1)} 个百分点；`
    + `人群均值留出 MAE：${pct(loo.mae.lightOfSleep).replace('%', '')} / ${pct(loo.mae.deepOfSleep).replace('%', '')} / ${pct(loo.mae.remOfSleep).replace('%', '')}（看模型是否比「拿人群均值」更差）`);
  console.log('\n--- 三段分布（窗口按时间三等分，深睡/REM 分钟）---');
  console.log('  受试者  经验深睡 前/中/后    模型深睡 前/中/后    经验REM 前/中/后   模型REM 前/中/后');
  for (const person of people) {
    const e = { deep: [0, 0, 0], rem: [0, 0, 0] };
    const m = { deep: [0, 0, 0], rem: [0, 0, 0] };
    for (const n of person.nights) {
      const et = empiricalThirds(n.window);
      const mt = thirdsOf(modelStagesFromWindow(n.window).stages);
      for (let i = 0; i < 3; i++) {
        e.deep[i] += et[i].deep; e.rem[i] += et[i].rem;
        m.deep[i] += mt[i].deep; m.rem[i] += mt[i].rem;
      }
    }
    const fmt = (arr) => arr.map((v) => Math.round(v)).join('/');
    console.log(`  ${person.id}       ${fmt(e.deep).padEnd(14)} ${fmt(m.deep).padEnd(16)} ${fmt(e.rem).padEnd(15)} ${fmt(m.rem)}`);
  }
  console.log('\n--- 按人聚合（两夜合计，留出验证仅作用于经验描述量）---');
  console.log('  受试者  睡眠占比  轻/深/REM 占已分睡眠');
  for (const person of people) {
    const s = person.summary;
    console.log(`  ${person.id}       ${pct(s.sleepFrac).padStart(6)}`
      + `     ${pct(s.lightOfSleep)} / ${pct(s.deepOfSleep)} / ${pct(s.remOfSleep)}`);
  }

  console.log('\n--- 按人留出的 MAE（人群均值 → 被留出者，未拟合任何模型参数）---');
  for (const [key, value] of Object.entries(loo.mae)) {
    console.log(`  ${key.padEnd(13)} ${(value * 100).toFixed(1)} 个百分点`);
  }
  console.log(`  睡眠窗占比：全窗睡眠基线 ${(loo.allSleepMae * 100).toFixed(1)} → 群体估计 ${(loo.mae.sleepFrac * 100).toFixed(1)} 个百分点（按人留出 MAE）；经验均值 ${pct(loo.meanSleep)}。`);
  console.log(`  合计 ${nightCount} 夜；扫描 ${scannedFiles} 个 SC hypnogram，纳入 ${people.length} 名双夜受试者。`);
  console.log(`  经验睡眠 ${round(empSleepSum, 0)}min / 窗口 ${round(empWindowSum, 0)}min = ${pct(empSleepSum / empWindowSum)}；`
    + `默认模型睡眠 ${round(modelSleepSum, 0)}min = ${pct(modelSleepSum / empWindowSum)}；`
    + `平均睡眠占比差 ${(gapSum / nightCount * 100).toFixed(1)} 个百分点。`);
  console.log('\n--- 界限与缺口 ---');
  console.log('  1. 分期只能读时长/比例：S（睡眠债）、恢复量、昼夜相位无法由分期反推；模型 S 是自身读数，未被经验验证。');
  console.log('  2. 模型现在按通用睡眠结构（90 分钟周期、前半夜深睡、后半夜 REM 变长）展开 N1/N2/N3/REM，参数未用这批数据拟合；模型仍不产未分期（?），也不把分期反写 S。');
  console.log('  3. 经验窗口为 SPT，模型窗口按其起止构造；钟点不同只比双方都有定义的占比，不比绝对起止时刻。');
  console.log('  4. M（体动）与 ?（未分期）单列、不计入「已分睡眠」，窗口外长醒排除；跨研究/跨药物数据未混入。');
  console.log('  5. 未接线上、未改默认拟人参数、未用真实角色资料；原始数据留在 .tmp（不提交）。');
  return { people, loo, totals: { empSleepSum, empWindowSum, modelSleepSum, gapSum, nightCount } };
}

if (import.meta.main) {
  selfCheck();
  console.log('[自检] 合成 EDF 解析 / 窗口 / 分期分钟 / 占比比较 / 按人留出 / 默认参数未变：通过（零网络）。');
  console.log(`出处：${SOURCES.dataset}（${SOURCES.datasetUrl}）`);
  console.log(`       ${SOURCES.paper}；EDF+ ${SOURCES.edfPlus}；${SOURCES.excluded}`);
  const dir = process.argv[2];
  if (dir) report(dir);
  else console.log('未给数据目录：仅自检。用法：node scripts/sim-body-calibrate-sleep.mjs <本地 hypnogram 目录>');
}
