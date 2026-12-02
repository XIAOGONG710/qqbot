// 独立设计验算。只模拟睡眠债与事实日志。运行 node scripts/sim-body-overnight.mjs。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const minuteMs = 60_000;
const at = (time) => Date.parse(`2026-12-02T${time}:00+08:00`);
const sleep = { kind: '入睡', at: at('00:40'), source: '合成生活模块确认' };
const wake = { kind: '醒来', at: at('07:32'), source: '合成生活模块确认' };
const initial = { settledAt: sleep.at, debt: 0.8, facts: [sleep] };
const restore = (checkpoint) => JSON.parse(JSON.stringify(checkpoint));
const near = (actual, expected) => assert.ok(
  Math.abs(actual - expected) < 1e-12, `预期 ${expected}，实际 ${actual}`,
);

// 独立进程模式：只从系统临时目录读回状态并执行重启后的恢复，不跑主流程（避免递归）。
// 下述函数均为声明式（会提升），这里复用的正是主流程用的 queueOutOfOrder / applyPending。
const [restartFlag, childStatePath, childHistoryPath, childResultPath] = process.argv.slice(2);
if (restartFlag === '--overnight-restart') {
  const persisted = JSON.parse(readFileSync(childStatePath, 'utf8'));
  // 进程重启后从文件恢复；把同一批事实再投递一遍也不会增加队列。
  let restored = persisted;
  for (const fact of persisted.pendingQueue) {
    restored = queueOutOfOrder(restored, fact);
  }
  assert.deepEqual(restored, persisted);
  assert.deepEqual(applyPending(restored, []), restored);
  // 补回 03:10 检查点，一次按时间重算到 07:30。
  const history = JSON.parse(readFileSync(childHistoryPath, 'utf8'));
  const applied = applyPending(restored, history);
  writeFileSync(childResultPath, JSON.stringify({ restored, applied }));
  console.log(`独立子进程 PID=${process.pid} | 恢复待校正 ${restored.pendingQueue.length} 条`
    + ` | 结算 S=${restored.checkpoint.debt.toFixed(6)} | 已入账事实 ${restored.checkpoint.facts.length} 条`);
  process.exit(0);
}

const morning = settle(initial, at('07:30'));
near(morning.checkpoint.debt, 0.547291790500507);
assert.deepEqual(morning.checkpoint.facts, [sleep]);
assert.equal(morning.checkpoint.settledAt, at('07:30'));
assert.equal(morning.estimatedSleep, true);
report('正常过夜', morning);

for (const restartCheckpoint of [initial, settle(initial, at('03:10')).checkpoint]) {
  const resumed = settle(restore(restartCheckpoint), at('07:30'));
  near(resumed.checkpoint.debt, morning.checkpoint.debt);
  assert.equal(resumed.checkpoint.settledAt, morning.checkpoint.settledAt);
  assert.deepEqual(resumed.checkpoint.facts, morning.checkpoint.facts);
  report(`半夜重启（${restartCheckpoint.settledAt === initial.settledAt ? '早上补算' : '03:10 已结算'}）`, resumed);
}

const delivered = receive(initial, { kind: '收到消息', at: at('07:30') });
const requested = receive(delivered.checkpoint, { kind: '请求唤醒', at: at('07:32') });
near(delivered.checkpoint.debt, morning.checkpoint.debt);
assert.deepEqual(delivered.checkpoint.facts, [sleep]);
assert.deepEqual(requested.checkpoint.facts, [sleep]);
assert.equal(requested.estimatedSleep, true);
assert.deepEqual(delivered.unknown, ['实际醒来时间', '夜间是否醒过', '连续睡眠时长', '睡眠质量']);
report('只收到消息', delivered);

const awakened = receive(delivered.checkpoint, wake);
// 00:40 至 07:32 共 412 分钟，0.8 × exp(−412/1080)。
near(awakened.checkpoint.debt, 0.5462792250347522);
assert.equal(awakened.estimatedSleep, false);
assert.deepEqual(awakened.checkpoint.facts, [sleep, wake]);
const later = settle(awakened.checkpoint, at('07:33'));
near(later.checkpoint.debt, awakened.checkpoint.debt + (1 - awakened.checkpoint.debt) / 720);
assert.deepEqual(receive(later.checkpoint, wake).checkpoint, later.checkpoint);
report('确认唤醒后一分钟', later);

const saved = restore(settle(initial, at('03:10')).checkpoint);
for (const paused of [settle(saved, at('02:10')), settle(saved, at('07:30'), false)]) {
  assert.equal(paused.pending, true);
  assert.deepEqual(paused.checkpoint, saved);
  report('时钟回拨或时间不可信', paused);
  const recovered = settle(paused.checkpoint, at('07:30'));
  near(recovered.checkpoint.debt, morning.checkpoint.debt);
  assert.equal(recovered.pending, false);
  assert.deepEqual(recovered.checkpoint.facts, [sleep]);
  assert.deepEqual(settle(recovered.checkpoint, at('07:30')), recovered);
  report('时间重新确认可信后补算', recovered);
}

const lateWake = { ...wake, at: at('06:50') };
const timely = settle(receive(saved, lateWake).checkpoint, at('07:30'));
const corrected = receiveLateWake(morning.checkpoint, lateWake, [saved, morning.checkpoint]);
assert.deepEqual(corrected, timely);
assert.deepEqual(corrected.checkpoint.facts, [sleep, lateWake]);
assert.ok(corrected.checkpoint.debt > morning.checkpoint.debt);
assert.deepEqual(receiveLateWake(corrected.checkpoint, lateWake, []), corrected);
report('迟到醒来（从 03:10 回放）', corrected);

const deferred = receiveLateWake(morning.checkpoint, lateWake, [morning.checkpoint]);
assert.deepEqual(deferred.checkpoint, morning.checkpoint);
assert.deepEqual(deferred.pendingCorrection, lateWake);
assert.ok(!deferred.unknown.includes('实际醒来时间'));
assert.deepEqual(receiveLateWake(deferred.checkpoint, lateWake, []), deferred);
assert.deepEqual(receiveLateWake(deferred.checkpoint, deferred.pendingCorrection, [saved]), timely);
report('迟到醒来（缺少可用检查点）', deferred);

console.log('原五类场景及迟到醒来断言全部通过。');

// 乱序投递（新增场景，先加失败断言）。
const w620 = { kind: '醒来', at: at('06:20'), source: '合成生活模块确认' };
const s630 = { kind: '入睡', at: at('06:30'), source: '合成生活模块确认' };
const w650 = { kind: '醒来', at: at('06:50'), source: '合成生活模块确认' };
const replayHistory = [initial, saved, morning.checkpoint];

// 准时顺序投递：06:20 醒 → 06:30 睡 → 06:50 醒 → 结算到 07:30。
let expectedCp = initial;
for (const fact of [w620, s630, w650]) {
  const advanced = settle(expectedCp, fact.at);
  expectedCp = { ...advanced.checkpoint, facts: [...advanced.checkpoint.facts, fact] };
}
const expected = settle(expectedCp, at('07:30'));

// 乱序：先 06:50 醒，再 06:20 醒，最后 06:30 睡。
const step1 = receiveOutOfOrder(morning.checkpoint, w650, replayHistory);
const step2 = receiveOutOfOrder(step1.checkpoint, w620, replayHistory);
const step3 = receiveOutOfOrder(step2.checkpoint, s630, replayHistory);

near(step3.checkpoint.debt, expected.checkpoint.debt);
assert.equal(step3.checkpoint.settledAt, expected.checkpoint.settledAt);
assert.deepEqual(step3.checkpoint.facts, expected.checkpoint.facts);
assert.deepEqual(step3.checkpoint.facts, [sleep, w620, s630, w650]);
assert.ok(hasFact(step2.checkpoint, w650), '此前已入账事件不丢');
for (const fact of [w620, s630, w650]) {
  assert.deepEqual(receiveOutOfOrder(step3.checkpoint, fact, replayHistory).checkpoint, step3.checkpoint);
}
const atFirstWake = settle(saved, w620.at).checkpoint;
assert.deepEqual(receiveOutOfOrder(step1.checkpoint, w620, [atFirstWake]), step2);
const stale = settle(saved, at('06:25')).checkpoint;
assert.deepEqual(
  receiveOutOfOrder(step2.checkpoint, s630, [stale, saved]),
  step3,
);
report('乱序投递（06:50醒→06:20醒→06:30睡）', step3);
console.log('乱序投递断言全部通过。');

// 批量待校正队列（新增场景，先加失败断言）。
let batched = { checkpoint: morning.checkpoint, pendingQueue: [] };
for (const fact of [w650, w620, s630]) {
  batched = queueOutOfOrder(batched, fact);
  batched = applyPending(batched, []);
}
assert.deepEqual(batched.pendingQueue, [w650, w620, s630]);
assert.deepEqual(batched.checkpoint, morning.checkpoint);
// 三个都重复投递也只存三条，07:30 原睡眠债和日志保持。
for (const fact of [w650, w620, s630, w650, s630]) {
  batched = queueOutOfOrder(batched, fact);
}
assert.deepEqual(batched.pendingQueue, [w650, w620, s630]);
assert.deepEqual(batched.checkpoint, morning.checkpoint);
// 检查点只覆盖部分：保留整个队列，不部分应用。
const partial = [settle(saved, at('06:25')).checkpoint];
assert.deepEqual(applyPending(batched, partial), batched);
console.log(`无可用检查点 | 07:30 保留 S=${batched.checkpoint.debt.toFixed(6)}`
  + ` | 待校正 ${batched.pendingQueue.length} 条 | 已入账事实仅 00:40 入睡`);
// 检查点补回后一次按时间重算到 07:30。
const batchApplied = applyPending(batched, replayHistory);
assert.equal(batchApplied.checkpoint.debt.toFixed(6), '0.601636');
near(batchApplied.checkpoint.debt, expected.checkpoint.debt);
assert.equal(batchApplied.checkpoint.settledAt, at('07:30'));
assert.deepEqual(batchApplied.checkpoint.facts, [sleep, w620, s630, w650]);
assert.deepEqual(batchApplied.pendingQueue, []);
// 重试不重复。
assert.deepEqual(applyPending(batchApplied, replayHistory), batchApplied);
for (const fact of [w650, w620, s630]) {
  assert.deepEqual(queueOutOfOrder(batchApplied, fact), batchApplied);
}
report('批量待校正（补回检查点后一次重算）', settle(batchApplied.checkpoint, batchApplied.checkpoint.settledAt));
console.log('批量待校正断言全部通过。');

// 三条待校正后的真实独立进程重启（新增场景，先加失败断言）。
const restartFacts = [w650, w620, s630];
let restartState = { checkpoint: morning.checkpoint, pendingQueue: [] };
for (const fact of restartFacts) {
  restartState = queueOutOfOrder(restartState, fact);
}
assert.deepEqual(restartState, batched, '重启前状态与批量场景一致');
const restartDir = mkdtempSync(join(tmpdir(), 'overnight-pending-'));
const statePath = join(restartDir, 'state.json');
const historyPath = join(restartDir, 'history.json');
const resultPath = join(restartDir, 'result.json');
try {
  writeFileSync(statePath, JSON.stringify(restartState));
  writeFileSync(historyPath, JSON.stringify([saved]));
  const child = restartFromStateFile(statePath, historyPath, resultPath);
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  const { restored, applied } = JSON.parse(readFileSync(resultPath, 'utf8'));
  assert.deepEqual(restored.pendingQueue, restartFacts, '三条待校正经重启未丢');
  assert.deepEqual(restored.checkpoint.facts, [sleep], '重启后仅旧事实');
  assert.equal(restored.checkpoint.settledAt, at('07:30'));
  near(restored.checkpoint.debt, morning.checkpoint.debt);
  assert.equal(applied.checkpoint.debt.toFixed(6), '0.601636');
  near(applied.checkpoint.debt, expected.checkpoint.debt);
  assert.deepEqual(applied, batchApplied, '补回 03:10 回放与现有对照一致');
  assert.deepEqual(applied.checkpoint.facts, [sleep, w620, s630, w650], '事实四条');
  assert.deepEqual(applied.pendingQueue, [], '队列清空');
  report('独立进程重启（三条待校正）', settle(applied.checkpoint, applied.checkpoint.settledAt));
  console.log('独立进程重启断言全部通过。');
} finally {
  for (const file of [statePath, historyPath, resultPath]) rmSync(file, { force: true });
  rmdirSync(restartDir);
}

function receiveOutOfOrder(checkpoint, event, history) {
  assert.ok(event.source && event.at < checkpoint.settledAt, '迟到事实必须带来源与发生时间');
  const current = settle(checkpoint, checkpoint.settledAt);
  if (hasFact(checkpoint, event)) return current;

  const facts = [...checkpoint.facts, event].sort((left, right) => left.at - right.at);
  const previous = findReplayBase(facts, history, event.at);
  if (!previous) {
    return {
      ...current,
      unknown: event.kind === '醒来'
        ? current.unknown.filter((field) => field !== '实际醒来时间')
        : current.unknown,
      pendingCorrection: event,
    };
  }

  return settle(replayFacts(previous, facts), checkpoint.settledAt);
}

// 检查点必须包含它之前的完整事实前缀，且早于全部待回放事实。同一时刻尚未入账的事件仍可回放。
function findReplayBase(facts, history, eventAt) {
  return history
    .filter((entry) => entry.settledAt <= eventAt
      && entry.facts.every((fact, index) => fact.at <= entry.settledAt
        && facts[index] && sameFact(fact, facts[index]))
      && facts.slice(entry.facts.length).every((fact) => fact.at >= entry.settledAt))
    .sort((left, right) => right.settledAt - left.settledAt)[0];
}

// 从基检查点按时间重放迟到事实，返回携带完整事实链的新检查点。
function replayFacts(base, facts) {
  let replayed = base;
  for (const fact of facts.slice(base.facts.length)) {
    const advanced = settle(replayed, fact.at);
    replayed = { ...advanced.checkpoint, facts: [...replayed.facts, fact] };
  }
  return replayed;
}

// 检查点不可用时迟到事实逐条入队（按同一事实去重），07:30 的结算状态保持不变。
function queueOutOfOrder(state, event) {
  const { checkpoint, pendingQueue } = state;
  assert.ok(event.source && event.at < checkpoint.settledAt, '迟到事实必须带来源与发生时间');
  if (hasFact(checkpoint, event) || pendingQueue.some((fact) => sameFact(fact, event))) {
    return state;
  }
  return { checkpoint, pendingQueue: [...pendingQueue, event] };
}

// 检查点覆盖全部待校正事实后一次性按时间重算并清空队列；只覆盖部分则整队保留。
function applyPending(state, history) {
  const { checkpoint, pendingQueue } = state;
  if (pendingQueue.length === 0) return state;
  const facts = [...checkpoint.facts, ...pendingQueue].sort((left, right) => left.at - right.at);
  const firstPendingAt = Math.min(...pendingQueue.map((fact) => fact.at));
  const base = findReplayBase(facts, history, firstPendingAt);
  if (!base) return state;
  const replayed = replayFacts(base, facts);
  return { checkpoint: settle(replayed, checkpoint.settledAt).checkpoint, pendingQueue: [] };
}

// 可信度由场景注入。回拨后的恢复观测代表外部已确认整段时间差可信。
function settle(checkpoint, target, trusted = true) {
  const asleep = checkpoint.facts.at(-1).kind === '入睡';
  const nightWaking = checkpoint.facts.filter((fact) => fact.kind === '醒来').length > 1
    ? '是否还有未记录的夜间醒来'
    : '夜间是否醒过';
  const unknown = [nightWaking, '连续睡眠时长', '睡眠质量'];
  if (asleep) unknown.unshift('实际醒来时间');

  if (!trusted || target < checkpoint.settledAt) {
    return { checkpoint, pending: true, estimatedSleep: asleep, unknown };
  }

  const minutes = (target - checkpoint.settledAt) / minuteMs;
  let debt = checkpoint.debt;
  if (asleep) {
    debt *= Math.exp(-minutes / (18 * 60));
  } else {
    // 按神经系统规格的清醒递推式，以分钟为步长演算。
    for (let remaining = minutes; remaining > 0; remaining -= 1) {
      debt += (1 - debt) * Math.min(remaining, 1) / (12 * 60);
    }
  }

  return {
    checkpoint: { ...checkpoint, settledAt: target, debt },
    pending: false,
    estimatedSleep: asleep,
    unknown,
  };
}

function receive(checkpoint, event) {
  if (event.kind !== '醒来') return settle(checkpoint, event.at);
  assert.ok(event.source, '醒来确认必须带来源');
  if (hasFact(checkpoint, event)) return settle(checkpoint, checkpoint.settledAt);

  const current = settle(checkpoint, event.at);
  if (current.pending) return current;
  return settle({
    ...current.checkpoint,
    facts: [...current.checkpoint.facts, event],
  }, event.at);
}

function hasFact(checkpoint, event) {
  return checkpoint.facts.some((fact) => sameFact(fact, event));
}

function sameFact(left, right) {
  return left.kind === right.kind && left.at === right.at && left.source === right.source;
}

// 真正另起一个 Node 进程：子进程带 --overnight-restart 进入上面的分支，不会重跑主流程。
function restartFromStateFile(statePath, historyPath, resultPath) {
  return spawnSync(process.execPath, [
    fileURLToPath(import.meta.url), '--overnight-restart', statePath, historyPath, resultPath,
  ], { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'], timeout: 10_000 });
}

// 本场景只回放一条迟到事件。现有事实须全部包含在用于回放的检查点中。
function receiveLateWake(checkpoint, event, history) {
  assert.equal(event.kind, '醒来');
  return receiveOutOfOrder(checkpoint, event, history);
}

function report(name, result) {
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const { checkpoint, pending, pendingCorrection, unknown } = result;
  const facts = checkpoint.facts.map((fact) => `${time.format(fact.at)} ${fact.kind}`);
  console.log(`${name} | 结算至 ${time.format(checkpoint.settledAt)} | S=${checkpoint.debt.toFixed(6)}`
    + ` | 已入账事实 ${facts.join('、')} | 未知 ${unknown.join('、')}${pending ? ' | 待补算' : ''}`
    + (pendingCorrection ? ` | 待校正：${time.format(pendingCorrection.at)} 已确认醒来，尚未入账` : ''));
}
