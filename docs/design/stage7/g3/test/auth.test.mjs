// C09 多进程授权：真实 ed25519 授权签名；撤销后跨进程拒绝；迟到旧 epoch 被拒；重复撤销幂等；重启不复活
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPair, restartReplica, sleep } from './helpers.mjs';

// 第七轮 P1-3：授权只能从 pending 创建 → 显式激活（grant_epoch 推进一次）→ 签名。
// 这里只改测试前置步骤，不改原有断言。
async function createSignedGrant(a, id, { grant_epoch = 1, scope = ['raw_event', 'claim', 'task'], expires_at = '2030-01-01T00:00:00Z' } = {}) {
  const payload = {
    grantee: 'ins_B', scope, purpose: '实验授权', grant_epoch,
    state: 'pending', expires_at,
  };
  const c = await a.send({
    cmd: 'commit',
    op: { op_id: `grant-${id}`, kind: 'authorization', id, op: 'create', payload },
  });
  assert.equal(c.ok, true, JSON.stringify(c));
  const cRec = await a.send({ cmd: 'get', kind: 'authorization', id });
  assert.equal(cRec.record?.state, 'pending', JSON.stringify(cRec));
  const act = await a.send({
    cmd: 'commit',
    op: { op_id: `activate-${id}`, kind: 'authorization', id, op: 'state', expected_rev: cRec.record.rev, state: 'active' },
  });
  assert.equal(act.ok, true, JSON.stringify(act));
  const s = await a.send({ cmd: 'sign_grant', grant_id: id, op_id: `sign-${id}` });
  assert.equal(s.ok, true, JSON.stringify(s));
  const v = await a.send({ cmd: 'verify_grant', grant_id: id });
  assert.equal(v.ok, true, JSON.stringify(v));
  const rec = await a.send({ cmd: 'get', kind: 'authorization', id });
  return { grant_id: id, grant_epoch: rec.record.payload.grant_epoch };
}

function rawOp(opId, id, text = 'x') {
  return {
    op_id: opId, kind: 'raw_event', id, op: 'create',
    payload: { content: { text }, actor: { kind: 'user', id: 'p_owner' }, event_time: '2026-12-14T10:00:00+08:00' },
  };
}

test('C09 跨进程授权：签名授权可提交；撤销后不重启的 B 被拒；重启后仍拒；迟到旧 epoch 被拒', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  const g = await createSignedGrant(p.a, 'G1');

  // 有效授权：B 在撤销前能提交并获得正式 result
  const r1 = await p.b.send({ cmd: 'propose', op: rawOp('op-b1', 'b1', '一'), ...g, auth_epoch: 0 });
  assert.equal(r1.propose?.ok, true, JSON.stringify(r1));
  assert.equal(r1.propose.result.id, 'b1');
  // 授权签名被篡改：另建一条 grant 并签名，再改 scope 后验签必须失败
  const g2 = await createSignedGrant(p.a, 'G2', { scope: ['raw_event'] });
  const g2rec = await p.a.send({ cmd: 'get', kind: 'authorization', id: 'G2' });
  const tamper = await p.a.send({ cmd: 'commit', op: { op_id: 'tamper-G2', kind: 'authorization', id: 'G2', op: 'update', expected_rev: g2rec.record.rev, payload: { scope: ['raw_event', 'claim'] } } });
  assert.equal(tamper.ok, true, JSON.stringify(tamper));
  const g2t = await p.a.send({ cmd: 'get', kind: 'authorization', id: 'G2' });
  const forged = await p.a.send({ cmd: 'verify_grant', grant_id: 'G2' });
  assert.equal(forged.ok, false, JSON.stringify(forged));
  assert.equal(forged.code, 'grant_bad_signature', JSON.stringify(forged));
  const rev2 = await p.a.send({ cmd: 'commit', op: { op_id: 'revoke-G2', kind: 'authorization', id: 'G2', op: 'state', expected_rev: g2t.record.rev, state: 'revoked' } });
  assert.equal(rev2.ok, true, JSON.stringify(rev2));

  // A 撤销 G1
  const g1rec = await p.a.send({ cmd: 'get', kind: 'authorization', id: 'G1' });
  const rev = await p.a.send({
    cmd: 'commit',
    op: { op_id: 'revoke-G1', kind: 'authorization', id: 'G1', op: 'state', expected_rev: g1rec.record.rev, state: 'revoked' },
  });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  let sa = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa.authEpoch, 2, 'G1 与 G2 各撤销一次，owner 水位应推进两次');

  // B 不重启直接继续：旧 auth_epoch、旧 grant_epoch 的提案都拒
  const r2 = await p.b.send({ cmd: 'propose', op: rawOp('op-b2', 'b2', '二'), ...g, auth_epoch: 0 });
  assert.equal(r2.propose?.ok, false, JSON.stringify(r2));
  assert.equal(r2.propose.code, 'stale-auth-epoch');
  const r3 = await p.b.send({ cmd: 'propose', op: rawOp('op-b3', 'b3', '三'), ...g, auth_epoch: sa.authEpoch });
  assert.equal(r3.propose?.ok, false, JSON.stringify(r3));
  assert.equal(r3.propose.code, 'grant-not-active');
  assert.equal((await p.a.send({ cmd: 'get', kind: 'raw_event', id: 'b2' })).record, null, '被拒提案不得落账');

  // B 拉取撤销批后水位追平；重启 B 仍不能复活
  await p.b.send({ cmd: 'pull', timeoutMs: 3000 });
  await sleep(150);
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.authEpoch, sa.authEpoch);
  await p.b.stop();
  p.b = await restartReplica(p.bDir, p.port);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.authEpoch, sa.authEpoch, '重启后授权水位不倒退');
  const r4 = await p.b.send({ cmd: 'propose', op: rawOp('op-b4', 'b4', '四'), ...g, auth_epoch: sa.authEpoch });
  assert.equal(r4.propose?.ok, false, JSON.stringify(r4));
  assert.equal(r4.propose.code, 'grant-not-active');

  // 重复撤销：同 op_id 同内容幂等，不重复推进水位；换 op_id 的二次撤销被生命周期拒绝
  const revDup = await p.a.send({
    cmd: 'commit',
    op: { op_id: 'revoke-G1', kind: 'authorization', id: 'G1', op: 'state', expected_rev: g1rec.record.rev, state: 'revoked' },
  });
  assert.equal(revDup.ok, true, JSON.stringify(revDup));
  assert.equal(revDup.result.duplicate, true);
  sa = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa.authEpoch, 2, '重复撤销不得再推进水位');
  const revAgain = await p.a.send({
    cmd: 'commit',
    op: { op_id: 'revoke-G1-again', kind: 'authorization', id: 'G1', op: 'state', expected_rev: g1rec.record.rev + 1, state: 'revoked' },
  });
  assert.equal(revAgain.ok, false, JSON.stringify(revAgain));
  assert.equal(revAgain.code, 'illegal-transition');

  // 伪造更高 grant_epoch：拒（前置同样走 pending → active → 签名）
  const forgedGrant = await p.a.send({
    cmd: 'commit',
    op: { op_id: 'grant-G3', kind: 'authorization', id: 'G3', op: 'create', payload: { grantee: 'ins_B', scope: ['raw_event'], purpose: 'x', grant_epoch: 9, state: 'pending', expires_at: '2030-01-01T00:00:00Z' } },
  });
  assert.equal(forgedGrant.ok, true);
  const g3rec = await p.a.send({ cmd: 'get', kind: 'authorization', id: 'G3' });
  const g3act = await p.a.send({ cmd: 'commit', op: { op_id: 'activate-G3', kind: 'authorization', id: 'G3', op: 'state', expected_rev: g3rec.record.rev, state: 'active' } });
  assert.equal(g3act.ok, true, JSON.stringify(g3act));
  const signed = await p.a.send({ cmd: 'sign_grant', grant_id: 'G3', op_id: 'sign-G3' });
  assert.equal(signed.ok, true);
  const r5 = await p.b.send({ cmd: 'propose', op: rawOp('op-b5', 'b5', '五'), grant_id: 'G3', grant_epoch: 1, auth_epoch: sa.authEpoch });
  assert.equal(r5.propose?.ok, false, JSON.stringify(r5));
  assert.equal(r5.propose.code, 'stale-grant-epoch');
});

test('C09 过期授权与签名被改的授权：跨进程提案均被拒，不落账', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  // 已过期授权（真实签名）
  const expiredPayload = {
    grantee: 'ins_B', scope: ['raw_event'], purpose: '过期授权', grant_epoch: 1,
    state: 'pending', expires_at: '2020-01-01T00:00:00Z',
  };
  const c = await p.a.send({ cmd: 'commit', op: { op_id: 'grant-GE', kind: 'authorization', id: 'GE', op: 'create', payload: expiredPayload } });
  assert.equal(c.ok, true, JSON.stringify(c));
  const geRec = await p.a.send({ cmd: 'get', kind: 'authorization', id: 'GE' });
  const geAct = await p.a.send({ cmd: 'commit', op: { op_id: 'activate-GE', kind: 'authorization', id: 'GE', op: 'state', expected_rev: geRec.record.rev, state: 'active' } });
  assert.equal(geAct.ok, true, JSON.stringify(geAct));
  const s = await p.a.send({ cmd: 'sign_grant', grant_id: 'GE', op_id: 'sign-GE' });
  assert.equal(s.ok, true, JSON.stringify(s));
  const r1 = await p.b.send({ cmd: 'propose', op: rawOp('op-b6', 'b6', '六'), grant_id: 'GE', grant_epoch: geRec.record.payload.grant_epoch + 1, auth_epoch: 0 });
  assert.equal(r1.propose?.ok, false, JSON.stringify(r1));
  assert.equal(r1.propose.code, 'grant-expired');
  assert.equal((await p.a.send({ cmd: 'get', kind: 'raw_event', id: 'b6' })).record, null, '过期授权提案不落账');

  // 签名后被改内容（scope 扩权）→ 验签失败
  const gf = await createSignedGrant(p.a, 'GF', { scope: ['raw_event'] });
  const rec = await p.a.send({ cmd: 'get', kind: 'authorization', id: 'GF' });
  const t2 = await p.a.send({
    cmd: 'commit',
    op: { op_id: 'tamper-GF', kind: 'authorization', id: 'GF', op: 'update', expected_rev: rec.record.rev, payload: { ...rec.record.payload, scope: ['raw_event', 'claim'] } },
  });
  assert.equal(t2.ok, true, JSON.stringify(t2));
  const r2 = await p.b.send({ cmd: 'propose', op: rawOp('op-b7', 'b7', '七'), ...gf, auth_epoch: 0 });
  assert.equal(r2.propose?.ok, false, JSON.stringify(r2));
  assert.equal(r2.propose.code, 'grant_bad_signature');
  assert.equal((await p.a.send({ cmd: 'get', kind: 'raw_event', id: 'b7' })).record, null, '伪造签名提案不落账');
});
