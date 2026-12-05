// 林梦瑶拟人化研究：一个完整的合成日片段，无 QQ、LLM、真实数据或持久化。
// 运行：node scripts/sim-one-day-sleep-to-action.mjs
import assert from 'node:assert/strict';
import { INITIAL, advanceS, night, runDays } from './sim-body-sleep-phase.mjs';
import { senseBody } from './sim-body-sensation.mjs';
import { chooseAction, recordOutcome } from './sim-body-choice.mjs';

const SOURCE = 'synthetic-life-observer';
const START = 23;
const AFTERNOON = 38;
const EVENING = 43;
const OPTIONS = Object.freeze([
  Object.freeze({ id: 'park', label: '去公园拍照', requested: 0.90 }),
  Object.freeze({ id: 'nearby', label: '在楼下拍照', requested: 0.45 }),
]);
const event = (kind, at, extra = {}) => ({ kind, at, confirmed: true, source: SOURCE, ...extra });

function observed(events, kind, through) {
  return events.filter(e => e.kind === kind && e.source === SOURCE && e.confirmed === true
    && Number.isFinite(e.at) && e.at <= through);
}

function runDay(events) {
  const sleep = observed(events, 'sleep.started', AFTERNOON);
  const wake = observed(events, 'sleep.ended', AFTERNOON);
  // 本演示只接一段连续睡眠。缺端点或出现多段时不自行猜历史。
  const asleepAt = sleep[0]?.at;
  const awakeAt = wake[0]?.at;
  if (sleep.length !== 1 || wake.length !== 1 || asleepAt < START || awakeAt <= asleepAt) {
    return { body: null, plan: null, record: [], status: 'missing_input' };
  }
  // 时间用同一个本地日序，跨午夜不把两端倒置。
  const episode = night(Math.floor(asleepAt / 24), asleepAt % 24, awakeAt % 24);
  if (episode.wakeAt !== awakeAt) return { body: null, plan: null, record: [], status: 'unsupported_span' };
  const { state } = runDays([episode], { ...INITIAL, at: START });
  const body = {
    hours: awakeAt - asleepAt,
    sleepDebt: advanceS(state.S, [{ from: awakeAt, to: AFTERNOON, state: 'awake' }]),
  };
  // 原模型的 fatigue 是恢复余额。只在本次合成对照用它的补量作疲劳输入。
  const f = senseBody(null, { fatigue: (1 - state.fatigue) * 100 }, 60).sensations.fatigue;
  const sensations = f.unknown ? {} : { fatigue: f };
  const proposals = OPTIONS.map(option => ({
    option, decision: chooseAction({ request: option, sensations }),
  }));
  const chosen = proposals.find(x => x.decision.decision === 'accept');
  if (!chosen) return { body, plan: null, record: [], status: 'deferred' };

  // 计划和耗能都不是“做完了”的证据。只收同一行动的明确完成回执。
  let completed = chosen.decision;
  for (const result of observed(events, 'photo.completed', EVENING)) {
    if (result.at < AFTERNOON || result.id !== chosen.option.id
        || !Number.isFinite(result.intensity) || result.intensity <= 0
        || result.intensity > chosen.decision.allowedIntensity) continue;
    completed = recordOutcome(completed, {
      id: result.id, completed: true, actualIntensity: result.intensity,
    });
  }
  const record = (completed.ledger?.log ?? []).map(row => ({
    id: row.id, label: chosen.option.label, intensity: row.actualIntensity,
  }));
  return { body, plan: chosen.option.label, record, status: record.length ? 'done' : 'not_confirmed' };
}

const sleepFull = [event('sleep.started', 23), event('sleep.ended', 31)];
const sleepShort = [event('sleep.started', 27), event('sleep.ended', 31)];
const nearDone = event('photo.completed', 38.5, { id: 'nearby', intensity: 0.45 });
const parkDone = event('photo.completed', 39, { id: 'park', intensity: 0.90 });
const chat = event('chat.received', 31, { text: '早' });

const full = runDay([...sleepFull, parkDone]);
const short = runDay([...sleepShort, nearDone, nearDone]);
const stopped = runDay([...sleepShort, event('photo.cancelled', 38.25), parkDone]);
const unknown = runDay([sleepShort[0], chat, nearDone]);

assert.equal(full.body.hours, 8);
assert.equal(short.body.hours, 4);
assert.ok(short.body.sleepDebt > full.body.sleepDebt);
assert.equal(full.plan, '去公园拍照');
assert.equal(short.plan, '在楼下拍照');
assert.deepEqual(full.record.map(r => r.id), ['park']);
assert.deepEqual(short.record.map(r => r.id), ['nearby'], '同一完成回执重复投递也只记一次');
assert.equal(stopped.plan, short.plan);
assert.deepEqual(stopped.record, []);
assert.equal(unknown.status, 'missing_input');
assert.deepEqual(unknown.record, []);
assert.deepEqual(runDay([...sleepShort, chat, nearDone]), short);
assert.deepEqual(runDay([...sleepShort, { ...nearDone, confirmed: false }]).record, []);
assert.deepEqual(runDay([...sleepShort, { ...nearDone, at: 44 }]).record, [], '晚间读取不采信未来回执');

// 聊天预览只接受 runDay 已确认完成的记录。显示短句由本层掌握，
// 不读计划、身体分数、原始聊天，也不直接把记录里的自由文本交给外层。
function eveningPreview(record) {
  const known = new Map([
    ['park', '下午去公园拍了照。'],
    ['nearby', '下午在楼下拍了照。'],
  ]);
  const ids = new Set(record.map(row => row.id));
  const sentences = [...ids].map(id => known.get(id)).filter(Boolean);
  return sentences.join('') || '拍照这件事，我没有能确认的记录。';
}

assert.equal(eveningPreview(full.record), '下午去公园拍了照。');
assert.equal(eveningPreview(short.record), '下午在楼下拍了照。');
assert.equal(eveningPreview(stopped.record), eveningPreview(unknown.record));
assert.equal(eveningPreview([...short.record, ...short.record]), eveningPreview(short.record));
const privateFields = { id: 'nearby', label: '不应显示的正文', intensity: 0.45123, sleepDebt: 0.825 };
assert.equal(eveningPreview([privateFields]), eveningPreview(short.record));
assert.equal(eveningPreview([{ ...privateFields, id: 'unsupported-private-record' }]), eveningPreview([]));

// 迟到更正的离线演示：重算旧身体估计，但不把事后建议应用到已完成的行动。
const loggedSleep = { ...sleepFull[0], id: 'sleep-original' };
const loggedWake = { ...sleepFull[1], id: 'wake-original' };
const checkpoint = {
  version: 1, activeSleep: loggedSleep, originalSleep: loggedSleep,
  body: full.body, committedPlan: full.plan, record: full.record, revision: null,
};
const correction = event('sleep.start.corrected', 27, {
  id: 'sleep-correction-1', supersedes: loggedSleep.id, receivedAt: EVENING,
});

function applySleepCorrection(previous, patch, asOf) {
  const keep = status => ({ status, snapshot: previous });
  if (patch.kind !== 'sleep.start.corrected' || patch.source !== SOURCE || patch.confirmed !== true
      || typeof patch.id !== 'string' || !patch.id.trim() || patch.id === previous.originalSleep.id
      || !Number.isFinite(asOf) || !Number.isFinite(patch.receivedAt) || !Number.isFinite(patch.at)
      || patch.receivedAt < patch.at || patch.at < START || patch.at >= loggedWake.at) return keep('unverified');
  if (patch.receivedAt > asOf) return keep('not_yet_received');
  const entry = { id: patch.id, supersedes: patch.supersedes, at: patch.at, receivedAt: patch.receivedAt };
  if (previous.revision?.id === patch.id) {
    return keep(JSON.stringify(previous.revision) === JSON.stringify(entry) ? 'duplicate' : 'conflict');
  }
  if (patch.id === previous.activeSleep.id || patch.supersedes !== previous.activeSleep.id) return keep('conflict');

  const correctedSleep = { ...previous.activeSleep, id: patch.id, at: patch.at };
  // 不传旧活动的完成回执：这次计算只回答“若当时知道，建议是什么”。
  const hypothetical = runDay([correctedSleep, loggedWake]);
  if (!hypothetical.body) return keep('unverified');
  return {
    status: 'corrected',
    snapshot: {
      ...previous, version: previous.version + 1, revision: entry, activeSleep: correctedSleep,
      body: hypothetical.body, hypotheticalPlan: hypothetical.plan,
    },
  };
}

const revised = applySleepCorrection(JSON.parse(JSON.stringify(checkpoint)), correction, EVENING);
assert.equal(revised.status, 'corrected');
assert.equal(revised.snapshot.version, 2);
assert.equal(revised.snapshot.originalSleep.at, 23);
assert.equal(checkpoint.body.hours, 8, '旧版本仍可读');
assert.equal(revised.snapshot.body.hours, 4);
assert.equal(revised.snapshot.body.sleepDebt, short.body.sleepDebt);
assert.equal(revised.snapshot.hypotheticalPlan, '在楼下拍照');
assert.equal(revised.snapshot.committedPlan, checkpoint.committedPlan);
assert.deepEqual(revised.snapshot.record, checkpoint.record);
assert.equal(eveningPreview(revised.snapshot.record), '下午去公园拍了照。');
assert.deepEqual(applySleepCorrection(checkpoint, correction, EVENING - 1), {
  status: 'not_yet_received', snapshot: checkpoint,
});
assert.deepEqual(applySleepCorrection(checkpoint, { ...correction, confirmed: false }, EVENING), {
  status: 'unverified', snapshot: checkpoint,
});
assert.deepEqual(applySleepCorrection(checkpoint, { ...correction, supersedes: 'wrong-id' }, EVENING), {
  status: 'conflict', snapshot: checkpoint,
});
assert.deepEqual(applySleepCorrection(JSON.parse(JSON.stringify(revised.snapshot)), correction, EVENING), {
  status: 'duplicate', snapshot: revised.snapshot,
});
assert.deepEqual(applySleepCorrection(revised.snapshot, { ...correction, at: 26 }, EVENING), {
  status: 'conflict', snapshot: revised.snapshot,
});

if (process.argv.includes('--late')) {
  console.log('迟到更正 · 合成数据 · 不发送消息');
  console.log('19:00 收到更正：23:00 → 次日 03:00 入睡（只更正这一条记录）。');
  console.log('14:00 的睡眠估算：' + checkpoint.body.hours + ' 小时 → ' + revised.snapshot.body.hours + ' 小时。');
  console.log('如果早知道，建议：' + revised.snapshot.hypotheticalPlan + '。');
  console.log('下午实际发生的事：' + eveningPreview(revised.snapshot.record));
} else if (process.argv.includes('--evening')) {
  console.log('对话预览 · 合成数据 · 不发送消息');
  console.log('你问：今天去拍照了吗？');
  for (const [label, day] of [
    ['公园拍照已确认', full], ['楼下拍照已确认', short],
    ['选过路线，没有完成记录', stopped], ['没有醒来确认', unknown],
  ]) {
    console.log(label + '：' + eveningPreview(day.record));
  }
} else {
  console.log('离线演示 · 合成数据 · 不改变林梦瑶的线上行为');
  for (const [label, day] of [
    ['确认睡了 8 小时', full], ['确认睡了 4 小时', short],
    ['选好路线但没完成', stopped], ['只收到早安，没有醒来确认', unknown],
  ]) {
    const body = day.body ? '14:00 睡眠债估算 ' + day.body.sleepDebt.toFixed(3) : '睡眠信息不足';
    const record = day.record.map(row => row.label).join('、') || '没有已确认的拍照记录';
    console.log(label + ' → ' + body + ' → 计划：' + (day.plan ?? '不替她猜') + ' → 晚上：' + record);
  }
}
