import test from 'node:test';
import assert from 'node:assert/strict';
import { startPair } from './helpers.mjs';
import { openWindow } from '../lib/continuity.mjs';

const q = 'idn_owner_Q';
const m = 'idn_owner_M';
async function setup(t) {
  const a = await startPair('g3-r8-window-', { owner: q, disposable: true });
  t.after(() => a.cleanup());
  const b = await startPair('g3-r8-peer-', { owner: m, disposable: true });
  t.after(() => b.cleanup());
  const write = async (pair, op) => {
    const r = await pair.a.send({ cmd: 'commit', op });
    assert.equal(r.ok, true, r.code);
  };
  for (const [pair, text] of [[a, '我的代号'], [b, '共享代号']]) {
    await write(pair, { op: 'create', op_id: 'init', kind: 'raw_event', id: 'same',
      payload: { topic: 'lab', content: { text }, actor: { kind: 'user' }, event_time: '2026-12-01T00:00:00Z' } });
  }
  await write(b, { op: 'create', op_id: 'grant', id: 'g', kind: 'authorization', payload: {
    grantee: q, purpose: 'memory:read', scope: ['raw_event:same'], grant_epoch: 1, expires_at: '2099-01-01T00:00:00Z',
  } });
  await write(b, { op: 'state', op_id: 'activate', id: 'g', kind: 'authorization', expected_rev: 1, state: 'active' });
  assert.equal((await b.a.send({ cmd: 'sign_grant', grant_id: 'g' })).ok, true);
  const revoke = () => write(b, { op: 'state', op_id: 'revoke', kind: 'authorization',
    id: 'g', expected_rev: 3, state: 'revoked' });
  const win = openWindow({ owner: q, worker: a.b, peers: [{ owner: m, worker: b.b }] });
  return { a, b, win, revoke };
}

test('同编号按来源身份隔离，窗口每轮重取，撤销后无需清缓存', async t => {
  const { win, revoke } = await setup(t);
  const summary = views => views.flatMap(v => v.items.map(i => [v.owner, i.id, i.text]));
  const own = [q, 'same', '我的代号'];
  assert.deepEqual(await win.ask('lab', summary), { ok: true, value: [own, [m, 'same', '共享代号']] });
  await revoke();
  assert.deepEqual(await win.ask('lab', summary), { ok: true, value: [own] });
});

test('生成中发生共享撤销则丢弃旧答案，来源不可用不调用模型', async t => {
  const { b, win, revoke } = await setup(t);
  const result = await win.ask('lab', async views => {
    assert.equal(views[1].items[0].text, '共享代号');
    await revoke();
    return '不应该发布的旧答案';
  });
  assert.deepEqual(result, { ok: false, code: 'context_changed' });
  assert.equal((await b.b.send({ cmd: 'disconnect' })).ok, true);
  let count = 0;
  const unavailable = await win.ask('lab', () => ++count);
  assert.equal(count, 0);
  assert.deepEqual(unavailable, { ok: false, code: 'context_unavailable' });
});

test('拒绝以别人的权威进程提供共享，模型参数不能切换身份', async t => {
  const { a, b, win } = await setup(t);
  assert.throws(() => openWindow({ owner: q, worker: a.b, peers: [{ owner: m, worker: b.a }] }));
  assert.throws(() => openWindow({ owner: q, worker: a.b, peers: [{ owner: q, worker: b.b }] }));
  const r = await win.ask({ requester: m, topic: 'lab' }, () => assert.fail('不可调用模型'));
  assert.equal(r.ok, false);
});

test('1024 轮合成对话后重开任务窗口，只取首尾两条原话和当前进度', async t => {
  const p = await startPair('g3-r8-history-', { owner: q, disposable: true });
  t.after(() => p.cleanup());
  const topic = 'mock-history';
  // 双向 2048 条原始事件与任务在同一个话题，不能靠排除其他话题通过。
  for (let i = 0; i < 2048; i++) {
    const op = { op: 'create', kind: 'raw_event', id: 'e' + i, op_id: 'add-' + i,
      payload: { topic, actor: { kind: i % 2 ? 'assistant' : 'user' },
        event_time: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
        content: { text: i === 0 ? '折页编号橙色' : i === 2046 ? '最后决定周二交' : '无关的合成往来 ' + i } } };
    assert.equal((await p.a.send({ cmd: 'commit', op })).ok, true);
  }
  const op = { op: 'create', kind: 'task', id: 't1', op_id: 'begin', payload: {
    topic, goal: '交折页', completed: ['校对'], pending: ['送印'],
    source_refs: [{ kind: 'raw_event', id: 'e0' }, { kind: 'raw_event', id: 'e2046' }],
  } };
  assert.equal((await p.a.send({ cmd: 'commit', op })).ok, true);
  const focus = { kind: 'task', id: 't1' };
  const win = openWindow({ owner: q, worker: p.b, focus });
  focus.id = 'ignored-after-open';
  const r = await win.ask(topic, views => views[0].items);
  assert.equal(r.ok, true, r.code);
  assert.deepEqual(r.value.map(i => i.id), ['e0', 'e2046', 't1']);
  assert.deepEqual(r.value[2].pending, ['送印']);
  assert.doesNotMatch(JSON.stringify(r), /无关的合成往来/);
});
