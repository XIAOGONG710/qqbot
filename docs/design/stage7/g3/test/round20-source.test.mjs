import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { collect, tally, checkTip, repository } from '../demo/round20/source.mjs';

const id = 'd46a12aa'.repeat(5), parent = 'a9'.repeat(20);
const marker = 'docs/design/stage7/g3/demo/round20/checkpoint.json';
const checkpoint = { round: 20, revision: 1, samples: [], instruction: 'unchanged' };
const suite = 'ℹ tests 9\nℹ suites 0\nℹ pass 9\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 172.1\n';
const state = { branch: 'stage7-g3-review-fixes', head: id, remote: id, parents: [parent],
  origin: 'git@github.com:XIAOGONG710/qqbot.git', dirty: false, changed: [marker] };

test('R20 从模块位置查找仓库根目录，嵌套目录启动时也不漏掉本轮文件', () => {
  const here = pathToFileURL(repository().cwd);
  assert.equal(new URL(marker, here).href, new URL('../demo/round20/checkpoint.json', import.meta.url).href);
});

function fixture() {
  const calls = [];
  const io = { tip() { calls.push('tip'); return structuredClone(state); },
    load(commit) { calls.push('read:' + commit); return JSON.stringify(checkpoint); },
    run() { calls.push('run'); return suite; } };
  return { io, calls };
}

test('R20 同一提交在执行前后均为实验分支远端头，才可由该提交中的结构化记录生成进度', () => {
  const { io, calls } = fixture();
  const entry = collect(id, io);
  assert.deepEqual(calls, ['tip', 'read:' + id, 'run', 'tip']);
  assert.deepEqual(entry.data, checkpoint);
  assert.deepEqual(entry.checks, { passed: 9, failed: 0, skipped: 0, commit: id });
  assert.equal(entry.parent, parent);
  assert.deepEqual(Object.keys(entry).sort(), ['checks', 'data', 'parent']);
});

test('R20 拒绝主线、错仓库、未推送版本、合并提交、夹带其他目录和非发布提交', () => {
  assert.equal(checkTip(id, state), parent);
  assert.equal(checkTip(id, { ...state, origin: 'https://github.com/XIAOGONG710/qqbot.git' }), parent);
  for (const patch of [
    { branch: 'main' }, { head: parent }, { remote: parent }, { remote: '' }, { parents: [id] },
    { parents: [] }, { parents: [parent, id] }, { dirty: true }, { origin: state.origin + '.other' },
    { changed: [] }, { changed: ['docs/design/stage7/report-round20.md'] },
    { changed: [marker, 'packages/bot/runtime.ts'] }, { changed: [marker, 'docs/design/stage7/other.md'] },
  ]) {
    const { calls, io } = fixture();
    io.tip = () => ({ ...state, ...patch });
    assert.throws(() => collect(id, io));
    assert.deepEqual(calls, []);
  }
});

test('R20 测试中分支发生变化或验收过程失败，不会产生更新', () => {
  let n = 0;
  const { io } = fixture();
  assert.throws(() => collect(id, { ...io, tip: () => ++n === 1 ? state : { ...state, remote: parent } }));
  assert.equal(n, 2);
  assert.throws(() => collect(id, { ...io, run() { throw new Error('exit 1'); } }), /exit 1/);
  assert.throws(() => collect(id, { ...io, load: () => JSON.stringify({ ...checkpoint, notes: '私有' }) }));
  assert.throws(() => collect('HEAD', io));
});

test('R20 不接受没有完整统计的输出、空套件、重复汇总、跳过或取消的用例', () => {
  assert.deepEqual(tally(suite), { passed: 9, failed: 0, skipped: 0 });
  for (const output of [suite + suite, suite.replace('pass 9', 'pass 8'), suite.replaceAll(' 9', ' 0'),
    '9 tests', suite.replace('ℹ fail 0', ''), ...['fail', 'cancelled', 'skipped', 'todo'].map(
      key => suite.replace(key + ' 0', key + ' 1'))]) assert.throws(() => tally(output));
});
