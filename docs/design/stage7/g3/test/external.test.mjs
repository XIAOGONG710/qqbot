// C10 多进程外部动作：假工具幂等；失败重试；超时/授权撤销 → irreversible；重启后不重复调用
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPair, restartAuthority, sleep } from './helpers.mjs';

async function toolEffects(a, key) {
  const ts = await a.send({ cmd: 'tool_state' });
  assert.equal(ts.ok, true, JSON.stringify(ts));
  const st = ts.tool;
  return {
    effects: st.effects,
    perKeyEffects: st.byKey[key]?.status === 'ok' ? 1 : 0, // st.effects 是假工具全局累计
    calls: st.calls.filter((c) => c.key === key).length,
    byKey: st.byKey[key],
  };
}

test('C10 外部动作幂等与重启：成功只执行一次；重复调用返回缓存；重启后仍不重复', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  const c = await p.a.send({ cmd: 'commit_external', id: 'xa-1', idempotency_key: 'key-1' });
  assert.equal(c.ok, true, JSON.stringify(c));
  const e1 = await p.a.send({ cmd: 'execute_external', id: 'xa-1' });
  assert.equal(e1.ok, true, JSON.stringify(e1));
  assert.equal(e1.final_state, 'succeeded');
  let st = await toolEffects(p.a, 'key-1');
  assert.equal(st.perKeyEffects, 1);
  assert.equal(st.calls, 1);

  const e2 = await p.a.send({ cmd: 'execute_external', id: 'xa-1' });
  assert.equal(e2.cached, true, JSON.stringify(e2));
  assert.equal(e2.state, 'succeeded');
  st = await toolEffects(p.a, 'key-1');
  assert.equal(st.perKeyEffects, 1, '重复调用不得再产生副作用');
  assert.equal(st.calls, 1);

  const rec = await p.a.send({ cmd: 'get', kind: 'external_action', id: 'xa-1' });
  assert.equal(rec.record.state, 'succeeded');
  assert.ok(rec.record.payload.completed_at);

  // 真实进程重启后再调用：仍然只读缓存，不再调工具
  await p.a.stop();
  p.a = await restartAuthority(p.aDir, p.port);
  const e3 = await p.a.send({ cmd: 'execute_external', id: 'xa-1' });
  assert.equal(e3.cached, true, JSON.stringify(e3));
  assert.equal(e3.state, 'succeeded');
  st = await toolEffects(p.a, 'key-1');
  assert.equal(st.perKeyEffects, 1);
  assert.equal(st.calls, 1);
});

test('C10 失败重试与超时：失败可重试最终成功；超时记 irreversible，不伪装成已取消', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  // failOnce：第一次失败，第二次成功，副作用只一次
  await p.a.send({ cmd: 'commit_external', id: 'xa-2', idempotency_key: 'key-2' });
  const f1 = await p.a.send({ cmd: 'execute_external', id: 'xa-2', failOnce: true });
  assert.equal(f1.ok, false, JSON.stringify(f1));
  assert.equal(f1.final_state, 'failed');
  let r = await p.a.send({ cmd: 'get', kind: 'external_action', id: 'xa-2' });
  assert.match(r.record.payload.irreversible_reason ?? '', /tool_failed/);
  const f2 = await p.a.send({ cmd: 'execute_external', id: 'xa-2' });
  assert.equal(f2.ok, true, JSON.stringify(f2));
  assert.equal(f2.final_state, 'succeeded');
  let st = await toolEffects(p.a, 'key-2');
  assert.equal(st.perKeyEffects, 1);
  assert.equal(st.calls, 2);

  // 超时：调用可能已执行 → irreversible
  await p.a.send({ cmd: 'commit_external', id: 'xa-3', idempotency_key: 'key-3' });
  const to = await p.a.send({ cmd: 'execute_external', id: 'xa-3', timeoutMs: 50, delayMs: 300 });
  assert.equal(to.ok, false, JSON.stringify(to));
  assert.equal(to.final_state, 'irreversible');
  r = await p.a.send({ cmd: 'get', kind: 'external_action', id: 'xa-3' });
  assert.equal(r.record.state, 'irreversible');
  assert.match(r.record.payload.irreversible_reason ?? '', /timeout/);
  // 工具实际在超时后仍完成了执行（副作用发生了一次）→ 记录不可逆是诚实的
  await sleep(300);
  st = await toolEffects(p.a, 'key-3');
  assert.equal(st.perKeyEffects, 1);
  // 再调不重复执行
  const again = await p.a.send({ cmd: 'execute_external', id: 'xa-3' });
  assert.equal(again.cached, true, JSON.stringify(again));
  st = await toolEffects(p.a, 'key-3');
  assert.equal(st.calls, 1);
});

test('C10 并发重复提交与执行期间撤权：并发调用只生效一次；撤权后结果记 irreversible', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  // 并发两次 execute
  await p.a.send({ cmd: 'commit_external', id: 'xa-4', idempotency_key: 'key-4' });
  const [x1, x2] = await Promise.all([
    p.a.send({ cmd: 'execute_external', id: 'xa-4', delayMs: 150 }),
    p.a.send({ cmd: 'execute_external', id: 'xa-4', delayMs: 150 }),
  ]);
  assert.equal(x1.ok, true, JSON.stringify(x1));
  assert.equal(x2.cached, true, JSON.stringify(x2));
  const st = await toolEffects(p.a, 'key-4');
  assert.equal(st.perKeyEffects, 1);
  assert.equal(st.calls, 1);

  // 授权有效 → 执行中撤权 → 结果必须记 irreversible
  const payload = {
    grantee: 'ins_B', scope: ['external_action'], purpose: '外发', grant_epoch: 1,
    state: 'pending', expires_at: '2030-01-01T00:00:00Z',
  };
  const gxCreate = await p.a.send({ cmd: 'commit', op: { op_id: 'grant-GX', kind: 'authorization', id: 'GX', op: 'create', payload } });
  assert.equal(gxCreate.ok, true, JSON.stringify(gxCreate));
  const gxPending = await p.a.send({ cmd: 'get', kind: 'authorization', id: 'GX' });
  const gxActivate = await p.a.send({ cmd: 'commit', op: { op_id: 'activate-GX', kind: 'authorization', id: 'GX', op: 'state', expected_rev: gxPending.record.rev, state: 'active' } });
  assert.equal(gxActivate.ok, true, JSON.stringify(gxActivate));
  await p.a.send({ cmd: 'sign_grant', grant_id: 'GX', op_id: 'sign-GX' });
  const g = await p.a.send({ cmd: 'get', kind: 'authorization', id: 'GX' });
  const gxEpoch = g.record.payload.grant_epoch;
  await p.a.send({ cmd: 'commit_external', id: 'xa-5', idempotency_key: 'key-5', action: 'send_message' });

  const execPromise = p.a.send({
    cmd: 'execute_external', id: 'xa-5', delayMs: 400, timeoutMs: 3000,
    auth: { grant_id: 'GX', grant_epoch: gxEpoch, auth_epoch: 0 },
  });
  await sleep(80);
  const rev = await p.a.send({
    cmd: 'commit',
    op: { op_id: 'revoke-GX', kind: 'authorization', id: 'GX', op: 'state', expected_rev: g.record.rev, state: 'revoked' },
  });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  const res = await execPromise;
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'irreversible-auth-revoked');
  assert.equal(res.final_state, 'irreversible');
  const rec = await p.a.send({ cmd: 'get', kind: 'external_action', id: 'xa-5' });
  assert.equal(rec.record.state, 'irreversible');
  assert.match(rec.record.payload.irreversible_reason ?? '', /auth revoked/);
  // 动作确实已发出（副作用发生），所以不可逆是事实陈述
  const ts = await toolEffects(p.a, 'key-5');
  assert.equal(ts.perKeyEffects, 1);
});
