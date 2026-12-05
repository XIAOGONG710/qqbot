// 离线联验：真正保存的生活执行记录 -> 身体读数。不接 QQ、DSH，不读取实际运行数据。
// node --test scripts/sim-sleep-body-recovery.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { writeJsonAtomic } from '../packages/bot/src/memory/json-file.ts';
import { createSleepTransitionWriter, freshSleepState } from './sim-sleep-transition-writer.mjs';
import { advanceS } from './sim-body-sleep-phase.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const SOURCE = 'local-simulated-life-executor';
const time = hhmm => Date.parse('2026-12-02T' + hhmm + ':00+08:00');
const anchorAt = time('00:40');
const morning = time('07:30');
const bed = { id: 'night/start', kind: 'sleep.started', at: anchorAt, source: SOURCE, status: 'executed' };
const wake = { id: 'night/wake', kind: 'sleep.ended', at: time('06:40'), source: SOURCE, status: 'executed' };
const clock = at => ({ at, trusted: true });
const read = file => JSON.parse(readFileSync(file, 'utf8'));

// 短时离线原型：从固定身体锚点重算已提交的事实，不从旧读数继续扣。
// 这样即使通知丢失或多次拉取也得同一结果，不需要另写一个游标。
// 后续生产如做增量，才需要把游标和身体余额存成同一事务。
function projectFromCommitted(snapshot, observation) {
  const ledger = createSleepTransitionWriter(snapshot, () => { throw new Error('身体不能写生活账'); }).view();
  if (observation.trusted !== true || !Number.isSafeInteger(observation.at) || observation.at < ledger.anchorAt) {
    return { status: 'pending_time', reading: null };
  }
  const included = ledger.facts.filter(fact => fact.at <= observation.at);
  const boundaries = [ledger.anchorAt, ...included.map(f => f.at), observation.at];
  if (boundaries.some(at => at % MIN !== 0)) return { status: 'unsupported_precision', reading: null };

  let phase = ledger.anchorPhase;
  let cursor = ledger.anchorAt;
  let sleepStart = null;
  let lastConfirmedDurationMinutes = null;
  let S = 0.8; // 和既有过夜合成样本相同的身体起点；不是临床读数。
  function advance(to) {
    S = advanceS(S, [{ from: 0, to: (to - cursor) / HOUR, state: phase === 'asleep' ? 'sleep' : 'awake' }]);
    cursor = to;
  }
  for (const fact of included) {
    advance(fact.at);
    if (fact.kind === 'sleep.started') {
      phase = 'asleep';
      sleepStart = fact.at;
    } else {
      phase = 'awake';
      if (sleepStart !== null) lastConfirmedDurationMinutes = (fact.at - sleepStart) / MIN;
      sleepStart = null;
    }
  }
  advance(observation.at);
  return {
    status: 'ready',
    reading: {
      at: observation.at,
      S,
      assumption: phase === 'asleep' ? 'assuming_continued_sleep' : 'assuming_continued_wake',
      lastConfirmedId: included.at(-1)?.id ?? null,
      factsUsed: included.map(f => f.id),
      lastConfirmedDurationMinutes,
    },
  };
}

if (process.argv[2] === '--fixture-crash') {
  const file = resolve(process.argv[3]);
  assert.equal(dirname(dirname(file)).toLowerCase(), resolve(tmpdir()).toLowerCase());
  assert.match(basename(dirname(file)), /^qqbot-sleep-projection-[a-zA-Z0-9]+$/);
  assert.equal(basename(file), 'state.json');
  const writer = createSleepTransitionWriter(freshSleepState('awake', anchorAt), state => writeJsonAtomic(file, state));
  assert.equal(writer.commitExecution(bed, clock(anchorAt)).status, 'committed');
  assert.equal(writer.commitExecution(wake, clock(wake.at)).status, 'committed');
  // 故意在保存后、读取或转发事实前退出，不运行身体代码。
  process.exit(73);
} else {
  test('独立进程保存后早退：下一进程只读账本就能恢复，结果与不停机一致', (t) => {
    let live;
    const uninterrupted = createSleepTransitionWriter(freshSleepState('awake', anchorAt), s => { live = s; });
    uninterrupted.commitExecution(bed, clock(anchorAt));
    uninterrupted.commitExecution(wake, clock(wake.at));
    const expected = projectFromCommitted(live, clock(morning));
    assert.equal(expected.reading.lastConfirmedDurationMinutes, 360);

    const dir = mkdtempSync(join(tmpdir(), 'qqbot-sleep-projection-'));
    const file = join(dir, 'state.json');
    try {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--fixture-crash', file], {
        encoding: 'utf8', timeout: 10_000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, 73, child.stderr);
      const bytes = readFileSync(file);
      const recovered = projectFromCommitted(read(file), clock(morning));
      assert.deepEqual(recovered, expected);
      assert.deepEqual(projectFromCommitted(read(file), clock(morning)), recovered);
      assert.deepEqual(readFileSync(file), bytes, '身体投影不回写生活账');
      assert.deepEqual(recovered.reading.factsUsed, [bed.id, wake.id]);
      t.diagnostic('独立进程落盘后早退；重新读取＝连续运行，只算 360 分钟，重复读取不变。');
    } finally {
      rmSync(file, { force: true });
      rmdirSync(dir);
    }
  });

  test('醒来事实没到观察时刻时，不拿未来事实或估算冒充已确认时长', () => {
    const writer = createSleepTransitionWriter(freshSleepState('awake', anchorAt), () => {});
    writer.commitExecution(bed, clock(anchorAt));
    writer.commitExecution(wake, clock(wake.at));
    const early = projectFromCommitted(writer.view(), clock(time('06:30'))).reading;
    assert.equal(early.assumption, 'assuming_continued_sleep');
    assert.equal(early.lastConfirmedDurationMinutes, null);
    assert.deepEqual(early.factsUsed, [bed.id]);
    assert.deepEqual(projectFromCommitted(writer.view(), { at: morning, trusted: false }),
      { status: 'pending_time', reading: null });
  });

  test('保存失败的醒来不会进入身体：状态仍按最后一条确认推算', () => {
    let saved;
    let fail = false;
    const writer = createSleepTransitionWriter(freshSleepState('awake', anchorAt), state => {
      if (fail) throw new Error('fixture write failed');
      saved = state;
    });
    writer.commitExecution(bed, clock(anchorAt));
    fail = true;
    assert.throws(() => writer.commitExecution(wake, clock(wake.at)), /fixture write failed/);
    const outcome = projectFromCommitted(saved, clock(morning)).reading;
    assert.equal(outcome.lastConfirmedDurationMinutes, null);
    assert.deepEqual(outcome.factsUsed, [bed.id]);
  });
}
