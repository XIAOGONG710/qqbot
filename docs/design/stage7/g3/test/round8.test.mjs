// 第八轮独立验收。只走真实工作进程的公开实验接口，使用合成经历。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startPair, restartReplica } from './helpers.mjs';

async function ok(worker, command) {
  const r = await worker.send(command);
  assert.equal(r.ok, true, command.cmd + ': ' + (r.code ?? r.error ?? 'no response'));
  return r;
}

async function pair(t) {
  const p = await startPair('g3-r8-', { owner, disposable: true });
  t.after(() => p.cleanup());
  assert.notEqual(p.a.pid, p.b.pid);
  assert.notEqual(p.aDir, p.bDir);
  return p;
}

const owner = 'idn_owner_A';
const project = { cmd: 'memory', owner, topic: 'delivery', requester: owner };
const create = (kind, id, payload) => ({ cmd: 'commit', op: {
  op: 'create', op_id: 'new-' + kind + '-' + id, kind, id, payload,
} });
const event = (id, text, topic = 'delivery') => create('raw_event', id, {
  content: { text }, actor: { kind: 'user', id: 'p_test' }, topic, channel: 'chat',
  event_time: '2026-12-15T07:00:00Z',
});
const withdraw = id => ({ cmd: 'commit', op: {
  op: 'retract', op_id: 'retract-' + id, kind: 'retraction', id: 'r-' + id,
  mode: 'soft', target: { kind: 'raw_event', id },
} });
const state = (kind, id, rev, value) => ({ cmd: 'commit', op: {
  op: 'state', op_id: id + '-' + value, kind, id, expected_rev: rev, state: value,
} });

test('只撤回正文且未撤销任何授权，落后副本重连后在追平前不能读旧文', async t => {
  const p = await pair(t);
  await ok(p.a, event('E', '原始代号'));
  await ok(p.a, event('F', '仍可用'));
  await ok(p.b, { cmd: 'pull' });
  const read = { cmd: 'read', kind: 'raw_event', id: 'E' };
  assert.equal((await ok(p.b, read)).record.payload.content.text, '原始代号');
  await p.b.stop();
  await ok(p.a, withdraw('E'));
  assert.equal((await ok(p.a, { cmd: 'status' })).status.authEpoch, 0);
  p.b = await restartReplica(p.bDir, p.port, { owner });
  const stale = await p.b.send(read);
  assert.equal(stale.code, 'sync_blocked');
  assert.equal(stale.ok, false);
  assert.equal(stale.record, undefined);
  assert.equal((await p.b.send({ cmd: 'list' })).code, 'sync_blocked');
  assert.equal((await ok(p.b, { cmd: 'pull' })).caughtUp, true);
  assert.equal((await p.b.send(read)).code, 'retracted');
  assert.equal((await ok(p.b, { ...read, id: 'F' })).record.payload.content.text, '仍可用');
});

test('工作入口主动追平，过滤无关话题，撤回单一来源后关联的判断、摘要和任务一起失效', async t => {
  const p = await pair(t);
  await ok(p.a, event('E', '交接码 OAK-709'));
  await ok(p.a, event('F', '独立记录'));
  await ok(p.a, event('X', '不相干的隐私', 'elsewhere'));
  await ok(p.a, create('claim', 'decision', {
    subject: 'user', predicate: 'chose', object: 'code', status: 'active', topic: 'delivery',
    statement: '本次使用 OAK-709', epistemic: 'user_confirmed', evidence: ['E'],
  }));
  await ok(p.a, create('episode', 'summary', {
    topic: 'delivery', summary: '已定 OAK-709', events: ['E'],
  }));
  await ok(p.a, create('task', 'todo', {
    topic: 'delivery', goal: '标注 OAK-709', source_refs: [{ kind: 'claim', id: 'decision' }],
  }));
  const r = await ok(p.b, project);
  assert.equal(r.caughtUp, true);
  assert.deepEqual(r.view.items.map(i => i.id).sort(), ['E','F','decision','summary','todo']);
  assert.doesNotMatch(JSON.stringify(r), /不相干|private_key|grant_sig/);
  await ok(p.a, withdraw('E'));
  const next = await ok(p.b, project);
  assert.deepEqual(next.view.items.map(i => i.id), ['F']);
  assert.doesNotMatch(JSON.stringify(next), /OAK-709/);
  await p.b.stop();
  p.b = await restartReplica(p.bDir, p.port, { owner });
  assert.deepEqual((await ok(p.b, project)).view, next.view);
});

test('断开后拒绝用上次的上下文回答，重连后按当前来源重新组装', async t => {
  const p = await pair(t);
  await ok(p.a, event('E', '原始代号'));
  const r = await ok(p.b, project);
  assert.equal(r.view.items.length, 1);
  await ok(p.b, { cmd: 'disconnect' });
  await ok(p.a, withdraw('E'));
  const off = await p.b.send(project);
  assert.equal(off.ok, false);
  assert.equal(off.view, undefined);
  await ok(p.b, { cmd: 'reconnect' });
  assert.deepEqual((await ok(p.b, project)).view.items, []);
});

test('同身份两端得到相同的最小上下文，跨话题、无来源、循环依赖与密文不进入模型', async t => {
  const p = await pair(t);
  await ok(p.a, event('a', '有效原话'));
  await ok(p.a, event('b', '别的话题', 'private'));
  await ok(p.a, create('episode', 'bad', { summary: '跨话题', topic: 'delivery', events: ['a', 'b'] }));
  await ok(p.a, create('episode', 'empty', { summary: '无证据', topic: 'delivery', events: [] }));
  await ok(p.a, create('task', 'loop', {
    topic: 'delivery', goal: '环', source_refs: [{ kind: 'task', id: 'loop' }],
  }));
  await ok(p.a, create('task', 'orphan', {
    topic: 'delivery', goal: '缺来源', source_refs: [{ kind: 'raw_event', id: 'not-found' }],
  }));
  await ok(p.a, event('sealed', '旧明文'));
  await ok(p.a, { cmd: 'seal_record', kind: 'raw_event', id: 'sealed', text: '密文' });
  const local = (await ok(p.a, project)).view;
  assert.deepEqual(local.items.map(i => [i.id, i.text]), [['a', '有效原话']]);
  const responses = await Promise.all(Array.from({ length: 4 }, () => ok(p.b, project)));
  for (const r of responses) assert.deepEqual(r.view, local);
  for (const cmd of [{ ...project, topic: '' }, { ...project, owner: 'idn_owner_other' },
    { ...project, requester: null }]) {
    const r = await p.b.send(cmd);
    assert.equal(r.ok, false);
    assert.equal(r.view, undefined);
  }
});

const foreign = { ...project, requester: 'idn_owner_Q' };
async function share(a, id, extra = {}, sign = true) {
  await ok(a, create('authorization', id, {
    grantee: foreign.requester, purpose: 'memory:read', scope: ['raw_event:share'],
    grant_epoch: 1, expires_at: '2099-01-01T00:00:00Z', ...extra,
  }));
  await ok(a, state('authorization', id, 1, 'active'));
  if (sign) await ok(a, { cmd: 'sign_grant', grant_id: id });
}

test('只由来源方的副本返回授权原文，授权到期、用途不同、未签、撤销或撤回时不可见', async t => {
  const p = await pair(t);
  await ok(p.a, event('share', '可分享内容'));
  await ok(p.a, event('secret', '私密内容'));
  await ok(p.a, create('episode', 'notes', { topic: 'delivery', summary: '内部摘要', events: ['share'] }));
  const ids = async (cmd = foreign) => {
    const r = await ok(p.b, cmd);
    assert.doesNotMatch(JSON.stringify(r.view), /私密内容|内部摘要|grant_sig|grant_key|private_key|devices/);
    return r.view.items.map(i => i.id);
  };
  assert.deepEqual(await ids(), []);
  assert.equal((await p.a.send(foreign)).ok, false);
  await share(p.a, 'past', { expires_at: '2000-01-01T00:00:00Z' });
  await share(p.a, 'write', { purpose: 'task:write' });
  await share(p.a, 'unsigned', {}, false);
  await share(p.a, 'wild', { scope: ['*'] });
  assert.deepEqual(await ids(), []);
  await share(p.a, 'g1');
  assert.deepEqual(await ids(), ['share']);
  assert.deepEqual(await ids({ ...foreign, requester: 'idn_owner_L' }), []);
  await ok(p.a, state('authorization', 'g1', 3, 'revoked'));
  assert.deepEqual(await ids(), []);
  assert.ok((await ok(p.b, project)).view.items.some(i => i.id === 'share'));
  await share(p.a, 'g2');
  assert.deepEqual(await ids(), ['share']);
  await ok(p.a, withdraw('share'));
  assert.deepEqual(await ids(), []);
});

test('两份有效许可独立，已签授权的范围变更后需要重新签署', async t => {
  const p = await pair(t);
  await ok(p.a, event('share', '共享原话'));
  await ok(p.a, event('other', '另一条原话'));
  await share(p.a, 'g1');
  await share(p.a, 'g2');
  await ok(p.a, state('authorization', 'g1', 3, 'revoked'));
  assert.deepEqual((await ok(p.b, foreign)).view.items.map(i => i.id), ['share']);
  await ok(p.a, { cmd: 'commit', op: {
    op: 'update', kind: 'authorization', id: 'g2', op_id: 'scope-edit', expected_rev: 3,
    payload: { scope: ['raw_event:other'] },
  } });
  assert.deepEqual((await ok(p.b, foreign)).view.items, []);
  await ok(p.a, { cmd: 'sign_grant', grant_id: 'g2', op_id: 'resign' });
  assert.deepEqual((await ok(p.b, foreign)).view.items.map(i => i.id), ['other']);
});

test('用户纠正后一律不把旧决定当成当前值，单独撤回纠正也不自动恢复旧值', async t => {
  const p = await pair(t);
  await ok(p.a, event('before', '周六'));
  const correction = event('after', '仅本次改到周日');
  correction.op.payload.supersedes_event = 'before';
  await ok(p.a, correction);
  const view = (await ok(p.b, project)).view;
  assert.deepEqual(view.items.map(x => x.id), ['after']);
  assert.doesNotMatch(JSON.stringify(view), /周六/);
  await ok(p.a, withdraw('after'));
  assert.deepEqual((await ok(p.b, project)).view.items, []);
  assert.equal((await ok(p.a, { cmd: 'get', kind: 'raw_event', id: 'before' })).record.payload.content.text, '周六');
});

test('无身份绑定的诊断副本不能作为模型入口，绑定其他身份时也不能读取', async t => {
  const p = await startPair('g3-r8-diagnostic-', { disposable: true });
  t.after(() => p.cleanup());
  await ok(p.a, event('E', '这段不可交给错误实例'));
  await ok(p.b, { cmd: 'pull' });
  const unbound = await p.b.send(project);
  assert.equal(unbound.code, 'memory_owner_required');
  assert.equal(unbound.view, undefined);
  await p.b.stop();
  p.b = await restartReplica(p.bDir, p.port, { owner: 'idn_owner_wrong' });
  const wrong = await p.b.send({ ...project, owner: 'idn_owner_wrong', requester: 'idn_owner_wrong' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.view, undefined);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' })).record, undefined);
});

test('正常重连也先阻止旧视图，检索入口主动追平后才开放读取', async t => {
  const p = await pair(t);
  await ok(p.a, event('E', '公开测试'));
  await ok(p.b, project);
  await ok(p.b, { cmd: 'disconnect' });
  await ok(p.b, { cmd: 'reconnect' });
  const old = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' });
  assert.equal(old.ok, false);
  assert.equal(old.code, 'sync_blocked');
  assert.equal(old.record, undefined);
  assert.deepEqual((await ok(p.b, project)).view.items.map(i => i.id), ['E']);
});

test('跨 TCP 分段的多字节正文能完整追平，无关长文不挤掉当前话题', async t => {
  const p = await pair(t);
  const long = '接续🍊测试'.repeat(24000);
  await ok(p.a, event('large', long, 'other'));
  await ok(p.a, event('E', '当前任务'));
  const r = await ok(p.b, project);
  assert.deepEqual(r.view.items.map(i => i.text), ['当前任务']);
  assert.equal((await ok(p.b, { cmd: 'read', kind: 'raw_event', id: 'large' })).record.payload.content.text === long, true);
  const tooLarge = await p.b.send({ ...project, topic: 'other' });
  assert.equal(tooLarge.code, 'memory_budget');
  assert.equal(tooLarge.view, undefined);
});

test('旧副本恢复遇到两次归档截断，追平时进程中断，重启后只剩未撤回且仍有权限的记录', async t => {
  const p = await pair(t);
  await ok(p.a, event('share', '许可已失效'));
  await ok(p.a, event('drop', '原话已撤回'));
  await share(p.a, 'g');
  assert.equal((await ok(p.b, foreign)).view.items.length, 1);
  await p.b.stop();
  const old = path.join(p.base, 'old-copy');
  fs.cpSync(p.bDir, old, { recursive: true, errorOnExist: true, force: false });
  p.b = await restartReplica(p.bDir, p.port, { owner });
  await ok(p.a, withdraw('drop'));
  await ok(p.b, project);
  await ok(p.a, { cmd: 'trim_archive', keep: 0 });
  await ok(p.a, state('authorization', 'g', 3, 'revoked'));
  await ok(p.a, event('keep', '仍然有效'));
  assert.deepEqual((await ok(p.b, foreign)).view.items, []);
  await ok(p.a, { cmd: 'trim_archive', keep: 0 });
  await p.b.stop();
  p.b = await restartReplica(old, p.port, { owner });
  assert.equal((await p.b.send({ cmd: 'list' })).code, 'sync_blocked');
  await ok(p.b, { cmd: 'arm_fault', point: 'after_receive' });
  const interrupted = await p.b.send(foreign);
  assert.equal(interrupted.exited, true);
  assert.equal(interrupted.view, undefined);
  p.b = await restartReplica(old, p.port, { owner });
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'drop' })).code, 'sync_blocked');
  assert.deepEqual((await ok(p.b, foreign)).view.items, []);
  const own = await ok(p.b, project);
  assert.deepEqual(own.view.items.map(i => i.id).sort(), ['keep', 'share']);
  assert.doesNotMatch(JSON.stringify(own), /原话已撤回/);
});

test('工作窗口提案的多字节长文向 A 传输也不损坏', async t => {
  const p = await pair(t);
  await share(p.a, 'write', { grantee: 'ins_B', purpose: 'event:write', scope: ['raw_event'] });
  await ok(p.b, { cmd: 'pull' });
  const text = '记忆🍐联通'.repeat(24000);
  const r = await p.b.send({ cmd: 'propose', op: event('long', text).op,
    grant_id: 'write', grant_epoch: 2, auth_epoch: 0 });
  assert.equal(r.propose?.ok, true, r.propose?.code ?? r.error);
  const record = (await ok(p.a, { cmd: 'get', kind: 'raw_event', id: 'long' })).record;
  assert.equal(record.payload.content.text === text, true);
});

test('长话题不能静默截去来源，按已知任务恢复只取该任务和递归证据', async t => {
  const p = await pair(t);
  for (let i = 0; i < 68; i++) await ok(p.a, event('background-' + i, '未选择的记录'));
  await ok(p.a, event('E', '用户交代的细节'));
  await ok(p.a, create('claim', 'C', {
    topic: 'delivery', subject: '样册', predicate: '决定', object: '交付',
    statement: '交付决定', epistemic: 'user_confirmed', evidence: ['E'],
  }));
  await ok(p.a, create('task', 'T', {
    topic: 'delivery', goal: '交付样册', source_refs: [{ kind: 'claim', id: 'C' }],
  }));
  assert.equal((await p.b.send(project)).code, 'memory_budget');
  const focused = { ...project, focus: { kind: 'task', id: 'T' } };
  for (const worker of [p.a, p.b]) {
    const v = (await ok(worker, focused)).view;
    assert.deepEqual(v.items.map(i => i.id), ['E', 'C', 'T']);
    assert.doesNotMatch(JSON.stringify(v), /未选择/);
  }
  assert.equal((await p.b.send({ ...focused, requester: 'idn_owner_Q' })).ok, false);
  assert.equal((await p.b.send({ ...focused, focus: { kind: 'identity', id: owner } })).ok, false);
  await ok(p.a, withdraw('E'));
  assert.deepEqual((await ok(p.b, focused)).view.items, []);
});

test('聚焦目标有一项来源缺失时，也不单独泄出其余来源', async t => {
  const p = await pair(t);
  await ok(p.a, event('E', '仅作证据'));
  await ok(p.a, create('task', 'T', {
    topic: 'delivery', goal: '不可展示',
    source_refs: [{ kind: 'raw_event', id: 'E' }, { kind: 'raw_event', id: 'missing' }],
  }));
  const r = await ok(p.b, { ...project, focus: { kind: 'task', id: 'T' } });
  assert.deepEqual(r.view.items, []);
});

test('工作副本从最新同步状态取授权版本和撤销水位，不能借用其他实例的许可', async t => {
  const p = await pair(t);
  await ok(p.a, event('E', '测试依据'));
  const payload = { topic: 'delivery', goal: '推进', source_refs: [{ kind: 'raw_event', id: 'E' }] };
  await share(p.a, 'work', { grantee: 'ins_B', purpose: 'task:write', grant_epoch: 7, scope: ['task'] });
  await share(p.a, 'other', { grantee: 'ins_C', purpose: 'task:write', scope: ['task'] });
  await share(p.a, 'share-only');
  await ok(p.b, { cmd: 'pull' });
  await ok(p.a, state('authorization', 'share-only', 3, 'revoked'));
  const task = id => create('task', id, payload).op;
  const submit = { cmd: 'propose', current_task: true, grant_id: 'work', op: task('T') };
  const result = await p.b.send(submit);
  assert.equal(result.propose?.ok, true, result.propose?.code ?? result.error ?? result.code ?? 'no receipt');
  assert.equal((await ok(p.b, { cmd: 'status' })).status.authEpoch, 1);
  const notMine = await p.b.send({ cmd: 'propose', grant_id: 'other',
    grant_epoch: 2, auth_epoch: 1, op: task('wrong-owner') });
  assert.equal(notMine.propose?.ok, false);
  assert.equal(notMine.propose?.code, 'grantee-mismatch');
  await ok(p.a, state('authorization', 'work', 3, 'revoked'));
  const revoked = await p.b.send({ ...submit, op: task('after') });
  assert.equal(revoked.propose?.code, 'grant-not-active');
  for (const id of ['wrong-owner', 'after']) {
    assert.equal((await ok(p.a, { cmd: 'get', kind: 'task', id })).record, null);
  }
});

test('两个窗口并发更新同一任务，回执按各自请求返回，仅一份修改落账', async t => {
  const p = await pair(t);
  await share(p.a, 'work', { grantee: 'ins_B', purpose: 'task:write', scope: ['task'] });
  await ok(p.a, event('E', '任务依据'));
  await ok(p.a, create('task', 'T', {
    topic: 'delivery', goal: '送印', source_refs: [{ kind: 'raw_event', id: 'E' }],
  }));
  await ok(p.b, { cmd: 'pull' });
  const values = ['校对', '排版'];
  const replies = await Promise.all(values.map((v, i) => p.b.send({
    cmd: 'propose', grant_id: 'work', grant_epoch: 2, auth_epoch: 0, op: {
      kind: 'task', id: 'T', op: 'update', expected_rev: 1, op_id: 'update-' + i, payload: { completed: [v] },
    },
  })));
  assert.deepEqual(replies.map(r => r.propose?.op_id), ['update-0', 'update-1']);
  assert.equal(replies.filter(r => r.propose.ok).length, 1);
  assert.equal(replies.find(r => !r.propose.ok).propose.code, 'stale-rev');
  const winner = values[replies.findIndex(r => r.propose.ok)];
  const task = (await ok(p.b, project)).view.items.find(i => i.id === 'T');
  assert.equal(task.rev, 2);
  assert.deepEqual(task.completed, [winner]);
});

test('共享只读许可和已撤回的许可都不能用于任务提交', async t => {
  const p = await pair(t);
  await share(p.a, 'read-only', { grantee: 'ins_B', scope: ['task'] });
  await share(p.a, 'revoked', { grantee: 'ins_B', purpose: 'task:write', scope: ['task'] });
  await ok(p.a, { cmd: 'commit', op: {
    op: 'retract', op_id: 'withdraw-grant', id: 'rg', kind: 'retraction',
    mode: 'soft', target: { kind: 'authorization', id: 'revoked' },
  } });
  await ok(p.b, { cmd: 'pull' });
  for (const grant_id of ['read-only', 'revoked']) {
    const op = create('task', 'invalid-' + grant_id, { goal: '不应提交' }).op;
    const r = await p.b.send({ cmd: 'propose', grant_id, grant_epoch: 2, auth_epoch: 0, op });
    assert.equal(r.propose?.ok, false);
    assert.equal((await ok(p.a, { cmd: 'get', kind: 'task', id: op.id })).record, null);
  }
});
