import test from 'node:test';
import assert from 'node:assert/strict';
import { syncProgress } from '../demo/round20/relay.mjs';
import { audit } from '../demo/round20/queue.mjs';
import { summarize } from '../demo/round20/progress.mjs';
import { laboratory } from './round20-fixture.mjs';

const data = { round: 20, revision: 1, instruction: 'unchanged', samples: [] };
const commit = '41'.repeat(20);

test('R20 只读复查核对发布头、派发、回执和当版观察，未发布或错版不能报成功', async t => {
  const { file, bind, io, state } = laboratory(t);
  assert.throws(() => audit(file, commit, data), /mismatch/);
  await syncProgress(bind, io);
  const old = state();
  assert.deepEqual(audit(file, commit, data), [{ revision: 1, commit, passed: 20 }]);
  assert.deepEqual(old, state());
  assert.throws(() => audit(file, commit.slice(0, 8), data));
  assert.throws(() => audit(file, commit, { ...data, instruction: 'trial' }));
  io.version = 2;
  await syncProgress(bind, io);
  assert.throws(() => audit(file, commit, data));
  const second = '42'.repeat(20);
  assert.deepEqual(audit(file, second, { ...data, revision: 2 }),
    [{ revision: 1, commit, passed: 20 }, { revision: 2, commit: second, passed: 20 }]);
});

test('R20 只读复查发现未结派发时不能用上一次成功盖过它', async t => {
  const x = laboratory(t);
  await syncProgress(x.bind, x.io);
  x.io.version = 2;
  x.io.send = () => { throw new Error('断线'); };
  await assert.rejects(syncProgress(x.bind, x.io));
  assert.throws(() => audit(x.file, commit, data), /pending/);
});

test('R20 公开复算分开列出原配置与指令对照，读取迹象和命中单独计数', () => {
  const first = { prompt: 'progress', mode: 'ordinary', seen: 'older', read: true };
  const next = { prompt: 'handoff', mode: 'guided', seen: 'current', read: false };
  assert.deepEqual(summarize({ ...data, revision: 2, instruction: 'restored', samples: [first, next] }), {
    round: 20, revision: 2, instruction: 'restored',
    ordinary: { attempts: 1, current: 0, observedReads: 1, currentWithRead: 0 },
    guided: { attempts: 1, current: 1, observedReads: 0, currentWithRead: 0 },
  });
  assert.throws(() => summarize({ ...data, samples: [first, next] }));
  assert.throws(() => summarize({ ...data, title: '不能公开' }));
});
