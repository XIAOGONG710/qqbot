import test from 'node:test';
import assert from 'node:assert/strict';
import { publishChecked, route } from '../demo/round20/gate.mjs';
import { laboratory } from './round20-fixture.mjs';

const base = '40'.repeat(20);
const commit = '41'.repeat(20);
function project() {
  const data = { round: 20, revision: 1, samples: [], instruction: 'unchanged' };
  const suite = ['tests 11', 'pass 11', 'fail 0', 'cancelled 0', 'todo 0', 'skipped 0'];
  const source = {
    load: () => JSON.stringify(data),
    run: () => suite.map(s => 'ℹ ' + s).join('\n'),
    tip: () => ({ branch: 'stage7-g3-review-fixes', head: commit, remote: commit, parents: [base],
      dirty: false, origin: 'git@github.com:XIAOGONG710/qqbot.git',
      changed: ['docs/design/stage7/g3/demo/round20/checkpoint.json'] }),
  };
  return source;
}

test('R20 同一次调用从验收结果自动生成进度、发布、回读、登记，适配器不能自行制造候选', async t => {
  const { file, bind, io, sends, blocks, state } = laboratory(t);
  io.claim = () => assert.fail('不要使用页面提供的候选');
  io.finish = () => assert.fail('不要使用页面提供的回执判定');
  const result = await publishChecked({ file, commit, bind }, io, project());
  assert.equal(result.action, 'verified');
  assert.equal(state().head, commit);
  assert.equal(sends.length, 1);
  assert.match(blocks.at(-1).markdown, /11 项/);
  assert.match(blocks.at(-1).markdown, /41414141/);
  const again = await publishChecked({ file, commit, bind }, io, project());
  assert.equal(again.action, 'unchanged');
  assert.equal(sends.length, 1);
});

test('R20 只读核对失败不进入派发，不允许未核验的正文或只带成功信号的请求', async t => {
  const { file, bind, io, sends, state, keyOf } = laboratory(t);
  const repo = project();
  repo.run = () => 'test pass';
  await assert.rejects(publishChecked({ file, commit, bind }, io, repo), /suite/);
  for (const input of [{ action: 'send', text: '直接发布' }, { action: 'finish', ok: true },
    { action: 'claim', commit, key: keyOf(), text: '外部文本' }]) {
    assert.throws(() => route(file, input, project()));
  }
  assert.equal(sends.length, 0);
  assert.equal(state().revision, 0);
  assert.equal(state().pending, null);
});

test('R20 两个宿主同时验收同一版本，派发只发生一次，结果不明不自动补写', async t => {
  const { file, bind, io, sends, state } = laboratory(t);
  const send = io.send;
  io.send = async (...args) => {
    await send(...args);
    throw new Error('offline');
  };
  const publish = () => publishChecked({ file, commit, bind }, io, project());
  const done = await Promise.allSettled([publish(), publish()]);
  assert.ok(done.every(x => x.status === 'rejected'));
  assert.equal(sends.length, 1);
  assert.ok(state().pending);
  await assert.rejects(publish(), /pending/);
  assert.equal(sends.length, 1);
});
