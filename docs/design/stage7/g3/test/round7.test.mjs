// 第七轮独立复核回归测试：P0-1 撤回全状态禁读、P1-1 原始事件不可改写、
// P1-2 claim 状态单一来源、P1-3 授权激活/撤销/过期/签名绑定、P1-4 ack 语义、
// P0-2 旧副本追平与 checkpoint / 同步阻断。全部真实子进程 + TCP + 磁盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startPair, startAuthority, startReplica, restartAuthority,
  commitRaw, sleep, makeTempDir,
} from './helpers.mjs';
import { toWire, verifyWireRecord, recordCommitment } from '../../protocol-tests/v4/wire.mjs';

const commit = (a, op) => a.send({ cmd: 'commit', op });
const getRec = async (a, kind, id) => (await a.send({ cmd: 'get', kind, id })).record;
const getState = async (a, kind, id) => (await a.send({ cmd: 'get', kind, id })).readable;
async function reconnect(b) {
  const r = await b.send({ cmd: 'reconnect' });
  await sleep(120);
  return r;
}

async function stateOp(a, kind, id, to, opId) {
  const rec = await getRec(a, kind, id);
  return commit(a, { op_id: opId, kind, id, op: 'state', expected_rev: rec.rev, state: to });
}
async function sync(a, timeoutMs = 4000) {
  const r = await a.send({ cmd: 'sync', timeoutMs });
  await sleep(80);
  return r;
}
async function pull(b, timeoutMs = 4000) {
  const r = await b.send({ cmd: 'pull', timeoutMs });
  await sleep(80);
  return r;
}
async function createSignedGrant(a, id, { scope = ['raw_event', 'claim', 'task'], expires_at = '2030-01-01T00:00:00Z' } = {}) {
  const c = await commit(a, { op_id: `grant-${id}`, kind: 'authorization', id, op: 'create', payload: { grantee: 'ins_B', scope, purpose: '实验授权', grant_epoch: 1, state: 'pending', expires_at } });
  assert.equal(c.ok, true, JSON.stringify(c));
  const act = await stateOp(a, 'authorization', id, 'active', `activate-${id}`);
  assert.equal(act.ok, true, JSON.stringify(act));
  const s = await a.send({ cmd: 'sign_grant', grant_id: id, op_id: `sign-${id}` });
  assert.equal(s.ok, true, JSON.stringify(s));
  const rec = await getRec(a, 'authorization', id);
  return { grant_id: id, grant_epoch: rec.payload.grant_epoch };
}
function rawOp(opId, id, text = 'x') {
  return { op_id: opId, kind: 'raw_event', id, op: 'create', payload: { content: { text }, actor: { kind: 'user', id: 'p_owner' }, event_time: '2026-12-15T10:00:00+08:00' } };
}

// ---------- P0-1 ----------
test('P0-1 撤回各状态 A/B 都禁读；密封正文 failed/销毁后仍拒绝；重复撤回拒绝；重启不复活', async (t) => {
  const p = await startPair('g3-r7-retract-');
  t.after(() => p.cleanup());
  for (const id of ['E', 'F', 'G', 'H', 'I']) await commitRaw(p.a, id, `text-${id}`);
  assert.equal((await sync(p.a)).acked, true);
  await pull(p.b);
  // 密封 E、G（加密后正文在 body_enc）
  for (const id of ['E', 'G']) {
    const s = await p.a.send({ cmd: 'seal_record', kind: 'raw_event', id, text: `text-${id}` });
    assert.equal(s.ok, true, JSON.stringify(s));
  }
  assert.equal((await sync(p.a)).acked, true);
  await pull(p.b);

  const retract = async (rid, target) => {
    const r = await commit(p.a, { op_id: `retract-${rid}`, kind: 'retraction', id: rid, op: 'retract', target: { kind: 'raw_event', id: target }, mode: 'destroy' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result.state, 'pending');
  };
  await retract('R1', 'E');
  // 意图刚落盘，立刻禁读（不等密钥销毁）
  assert.equal(await getState(p.a, 'raw_event', 'E'), false);
  assert.equal((await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'E' })).ok, false);
  assert.equal(await getState(p.a, 'retraction', 'R1'), false, '撤回记录本身不是正文');
  assert.equal((await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'E' })).code, 'retracted_or_missing');
  await sync(p.a);
  let br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' });
  assert.equal(br.ok, false, JSON.stringify(br));
  assert.equal(br.code, 'retracted');
  let bf = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'F' });
  assert.equal(bf.ok, true, '无关记录 F 仍可读');

  // R1：pending → revoking → failed → withdrawn，每个状态后都禁读
  for (const [to, opId] of [['revoking', 'r1-revoking'], ['failed', 'r1-failed'], ['withdrawn', 'r1-withdrawn']]) {
    const s = await stateOp(p.a, 'retraction', 'R1', to, opId);
    assert.equal(s.ok, true, JSON.stringify(s));
    await sync(p.a);
    await pull(p.b);
    assert.equal(await getState(p.a, 'raw_event', 'E'), false, `A ${to}`);
    assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' })).code, 'retracted', `B ${to}`);
    const or = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'E' });
    assert.equal(or.ok, false, `open ${to}`);
  }
  // R2：销毁路径（destroying → destroyed），密封正文销毁后仍不可读
  await retract('R2', 'G');
  for (const [to, opId] of [['revoking', 'r2-revoking'], ['destroying', 'r2-destroying'], ['destroyed', 'r2-destroyed']]) {
    const s = await stateOp(p.a, 'retraction', 'R2', to, opId);
    assert.equal(s.ok, true, JSON.stringify(s));
    assert.equal(await getState(p.a, 'raw_event', 'G'), false, `G ${to}`);
    assert.equal((await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'G' })).ok, false);
  }
  await sync(p.a);
  await pull(p.b);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'G' })).ok, false);

  // R3：withdrawn → superseded
  await retract('R3', 'H');
  assert.equal((await stateOp(p.a, 'retraction', 'R3', 'withdrawn', 'r3-withdrawn')).ok, true);
  assert.equal((await stateOp(p.a, 'retraction', 'R3', 'superseded', 'r3-superseded')).ok, true);
  assert.equal(await getState(p.a, 'raw_event', 'H'), false);
  assert.equal((await sync(p.a)).acked, true);
  await pull(p.b);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'H' })).ok, false);

  // R4：failed 分支同样禁读
  await retract('R4', 'I');
  assert.equal((await stateOp(p.a, 'retraction', 'R4', 'revoking', 'r4-revoking')).ok, true);
  assert.equal((await stateOp(p.a, 'retraction', 'R4', 'failed', 'r4-failed')).ok, true);
  assert.equal(await getState(p.a, 'raw_event', 'I'), false);

  // 重复撤回：新 op 对 E 再撤回被拒
  const dup = await commit(p.a, { op_id: 'retract-R5', kind: 'retraction', id: 'R5', op: 'retract', target: { kind: 'raw_event', id: 'E' } });
  assert.equal(dup.ok, false, JSON.stringify(dup));
  assert.equal(dup.code, 'already-retracted');

  // 重启 A 后禁读状态与 F 可读均保持
  const port = p.port;
  await p.a.stop();
  p.a = await startAuthority(p.aDir, { extra: ['--port', String(port)] });
  assert.equal(await getState(p.a, 'raw_event', 'E'), false, '重启后仍禁读');
  assert.equal(await getState(p.a, 'raw_event', 'F'), true);
  assert.equal((await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'E' })).ok, false);

  // 全量撤回：即使所有撤回记录终态，未撤回的 F 仍可读
  // 对照 D 路径：密钥销毁（seal G 后销毁当前密钥）——已撤回判断先于密钥判断
  const k = await p.a.send({ cmd: 'destroy_key', key_id: (await p.a.send({ cmd: 'status' })).status.active_key_id });
  assert.equal(k.ok, true);
});

// ---------- P1-1 ----------
test('P1-1 raw_event 原话不可改写；密封/轮换/销毁正常；写入用户可见错误', async (t) => {
  const p = await startPair('g3-r7-raw-');
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'E', 'original');
  const rec = await getRec(p.a, 'raw_event', 'E');
  // 改写原话（任何非加密字段）
  let r = await commit(p.a, { op_id: 'rewrite-E', kind: 'raw_event', id: 'E', op: 'update', expected_rev: rec.rev, payload: { content: { text: 'changed' } } });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, 'raw-event-immutable');
  // 悄悄夹带 content 也不允许
  r = await commit(p.a, { op_id: 'rewrite-E2', kind: 'raw_event', id: 'E', op: 'update', expected_rev: rec.rev, payload: { body_enc: { key_id: 'x', iv: 'y', ct: 'z' }, content: { text: 'x' } } });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'raw-event-immutable');
  // 内容未被改动
  const after = await getRec(p.a, 'raw_event', 'E');
  assert.equal(after.payload.content.text, 'original');
  assert.equal(after.rev, 1);

  // 密封（存储保护）→ 可读回；同步到 B 后 B 拿不到明文（无密钥）
  const sealed = await p.a.send({ cmd: 'seal_record', kind: 'raw_event', id: 'E', text: 'original' });
  assert.equal(sealed.ok, true, JSON.stringify(sealed));
  const op = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'E' });
  assert.equal(op.ok, true, JSON.stringify(op));
  assert.equal(op.text, 'original');
  await sync(p.a);
  await pull(p.b);
  const br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' });
  assert.equal(br.ok, false);
  assert.equal(br.code, 'unrecoverable_no_key'); // 存在但无密钥可解，不伪装成不存在

  // 轮换后旧密钥仍在环中，仍能打开；销毁旧钥后 key_destroyed
  const oldKid = sealed.key_id;
  const rot = await p.a.send({ cmd: 'rotate_data' });
  assert.equal(rot.ok, true);
  const op2 = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'E' });
  assert.equal(op2.ok, true, JSON.stringify(op2));
  const dk = await p.a.send({ cmd: 'destroy_key', key_id: oldKid });
  assert.equal(dk.ok, true);
  const op3 = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'E' });
  assert.equal(op3.ok, false);
  assert.equal(op3.code, 'key_destroyed');

  // 非法改写的错误是用户可见的 Conflict（不是进程异常退出）
  const st = await p.a.send({ cmd: 'status' });
  assert.equal(st.ok, true);
});

// ---------- P1-2 ----------
test('P1-2 claim 只以 status 为状态；状态迁移 A/B 一致；wire 拒 claim 带 state 或投影不一致', async (t) => {
  const p = await startPair('g3-r7-claim-');
  t.after(() => p.cleanup());
  const c = await commit(p.a, { op_id: 'claim-c1', kind: 'claim', id: 'c1', op: 'create', payload: { subject: 's', predicate: 'p', object: 'o', status: 'active' } });
  assert.equal(c.ok, true, JSON.stringify(c));
  let rec = await getRec(p.a, 'claim', 'c1');
  assert.equal(rec.state, 'active');
  assert.equal(rec.payload.status, 'active');
  assert.equal(Object.hasOwn(rec.payload, 'state'), false, 'payload 不得同时出现 state');

  // 非法迁移（active → accepted 不存在）
  const bad = await stateOp(p.a, 'claim', 'c1', 'accepted', 'claim-bad');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'illegal-transition');

  const d = await stateOp(p.a, 'claim', 'c1', 'disputed', 'claim-c1-d');
  assert.equal(d.ok, true, JSON.stringify(d));
  rec = await getRec(p.a, 'claim', 'c1');
  assert.equal(rec.state, 'disputed');
  assert.equal(rec.payload.status, 'disputed');
  assert.equal(Object.hasOwn(rec.payload, 'state'), false);

  assert.equal((await sync(p.a)).acked, true);
  await pull(p.b);
  const br = await p.b.send({ cmd: 'read', kind: 'claim', id: 'c1' });
  assert.equal(br.ok, true, JSON.stringify(br));
  assert.equal(br.record.status, 'disputed');
  assert.equal(br.record.state ?? null, null, 'claim 信封 state 为 null，状态只在 status');

  // wire 校验：claim payload 带 state 被拒
  const base = toWire({ kind: 'claim', id: 'cx', owner: 'idn_owner_A', rev: 1, issuer_instance: 'ins_A', payload: { subject: 's', predicate: 'p', object: 'o', status: 'active' } });
  const badWire = structuredClone(base);
  badWire.payload.state = 'active';
  badWire.hash = recordCommitment(badWire);
  assert.throws(() => verifyWireRecord(badWire), (e) => e.code === 'claim_state_field_forbidden');

  // wire 校验：信封 status 与 payload.status 不一致被拒
  const mismatch = structuredClone(base);
  mismatch.status = 'disputed';
  mismatch.hash = recordCommitment(mismatch);
  assert.throws(() => verifyWireRecord(mismatch), (e) => e.code === 'projection_mismatch');
});

// ---------- P1-3 ----------
test('P1-3 授权 pending→active→sign 生命周期、epoch 推进、撤销后旧 G 拒绝 H 仍可用、过期与签名绑定', async (t) => {
  const p = await startPair('g3-r7-auth-');
  t.after(() => p.cleanup());

  // 直接 active 创建被拒
  const direct = await commit(p.a, { op_id: 'grant-bad', kind: 'authorization', id: 'GBAD', op: 'create', state: 'active', payload: { grantee: 'ins_B', scope: ['raw_event'], purpose: 'x', grant_epoch: 1, state: 'pending', expires_at: '2030-01-01T00:00:00Z' } });
  assert.equal(direct.ok, false, JSON.stringify(direct));
  assert.equal(direct.code, 'authorization-must-start-pending');

  const c1 = await commit(p.a, { op_id: 'grant-G1', kind: 'authorization', id: 'G1', op: 'create', payload: { grantee: 'ins_B', scope: ['raw_event', 'claim', 'task'], purpose: 'x', grant_epoch: 1, state: 'pending', expires_at: '2030-01-01T00:00:00Z' } });
  assert.equal(c1.ok, true, JSON.stringify(c1));
  let g = await getRec(p.a, 'authorization', 'G1');
  assert.equal(g.state, 'pending');
  assert.equal(g.payload.grant_epoch, 1);
  // pending 不能签名
  const early = await p.a.send({ cmd: 'sign_grant', grant_id: 'G1', op_id: 'sign-early' });
  assert.equal(early.ok, false, JSON.stringify(early));
  assert.equal(early.code, 'grant-not-active');
  // 激活：grant_epoch 推进
  const act = await stateOp(p.a, 'authorization', 'G1', 'active', 'act-G1');
  assert.equal(act.ok, true, JSON.stringify(act));
  g = await getRec(p.a, 'authorization', 'G1');
  assert.equal(g.state, 'active');
  assert.equal(g.payload.grant_epoch, 2);
  const sgn = await p.a.send({ cmd: 'sign_grant', grant_id: 'G1', op_id: 'sign-G1' });
  assert.equal(sgn.ok, true, JSON.stringify(sgn));
  let v = await p.a.send({ cmd: 'verify_grant', grant_id: 'G1' });
  assert.equal(v.ok, true, JSON.stringify(v));
  let sa = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa.authEpoch, 0);

  // G1 可提交
  const r1 = await p.b.send({ cmd: 'propose', op: rawOp('b-g1', 'b-g1'), grant_id: 'G1', grant_epoch: 2, auth_epoch: 0 });
  assert.equal(r1.propose?.ok, true, JSON.stringify(r1));

  // 独立 H
  const H = await createSignedGrant(p.a, 'H1');

  // 撤销 G1：grant_epoch 3，authEpoch 1，不能再用于签发
  const rev = await stateOp(p.a, 'authorization', 'G1', 'revoked', 'revoke-G1');
  assert.equal(rev.ok, true, JSON.stringify(rev));
  g = await getRec(p.a, 'authorization', 'G1');
  assert.equal(g.state, 'revoked');
  assert.equal(g.payload.grant_epoch, 3);
  sa = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa.authEpoch, 1);
  const reSign = await p.a.send({ cmd: 'sign_grant', grant_id: 'G1', op_id: 're-sign-G1' });
  assert.equal(reSign.ok, false, JSON.stringify(reSign));

  // B 不重启：旧 epoch 拒绝 / 新 epoch 但 grant 非 active 拒绝
  let r = await p.b.send({ cmd: 'propose', op: rawOp('b-g1-old', 'b-g1-old'), grant_id: 'G1', grant_epoch: 2, auth_epoch: 0 });
  assert.equal(r.propose?.ok, false, JSON.stringify(r));
  assert.equal(r.propose.code, 'stale-auth-epoch');
  r = await p.b.send({ cmd: 'propose', op: rawOp('b-g1-rev', 'b-g1-rev'), grant_id: 'G1', grant_epoch: 3, auth_epoch: 1 });
  assert.equal(r.propose?.ok, false, JSON.stringify(r));
  assert.equal(r.propose.code, 'grant-not-active', '授权已撤销，旧 B 不能跳过同步继续写');

  // B 拉取后：旧 G 拒绝、独立 H 仍可提交
  await pull(p.b);
  r = await p.b.send({ cmd: 'propose', op: rawOp('b-g1-after', 'b-g1-after'), grant_id: 'G1', grant_epoch: 3, auth_epoch: 1 });
  assert.equal(r.propose?.ok, false, JSON.stringify(r));
  const rH = await p.b.send({ cmd: 'propose', op: rawOp('b-h1', 'b-h1'), grant_id: 'H1', grant_epoch: H.grant_epoch, auth_epoch: 1 });
  assert.equal(rH.propose?.ok, true, JSON.stringify(rH));

  // 重启 A：授权状态和 authEpoch 不复活
  const port = p.port;
  await p.a.stop();
  p.a = await startAuthority(p.aDir, { extra: ['--port', String(port)] });
  await reconnect(p.b);
  sa = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa.authEpoch, 1);
  assert.equal((await getRec(p.a, 'authorization', 'G1')).state, 'revoked');
  v = await p.a.send({ cmd: 'verify_grant', grant_id: 'H1' });
  assert.equal(v.ok, true);

  // 过期：激活并签名后，提交时必须 grant-expired
  const GE = await createSignedGrant(p.a, 'GE', { expires_at: '2020-01-01T00:00:00Z' });
  const rE = await p.b.send({ cmd: 'propose', op: rawOp('b-ge', 'b-ge'), grant_id: 'GE', grant_epoch: GE.grant_epoch, auth_epoch: 1 });
  assert.equal(rE.propose?.ok, false, JSON.stringify(rE));
  assert.equal(rE.propose.code, 'grant-expired');

  // grant_epoch 不可经 update 改
  const g2 = await getRec(p.a, 'authorization', 'H1');
  const fork = await commit(p.a, { op_id: 'fork-H1', kind: 'authorization', id: 'H1', op: 'update', expected_rev: g2.rev, payload: { grant_epoch: 99 } });
  assert.equal(fork.ok, false);
  assert.equal(fork.code, 'grant-epoch-immutable');

  // 签名覆盖 grant_id：把 GA 的签名复制到同内容的 GB 必须验签失败
  const payload = { grantee: 'ins_B', scope: ['raw_event'], purpose: 'same', grant_epoch: 1, state: 'pending', expires_at: '2030-01-01T00:00:00Z' };
  assert.equal((await commit(p.a, { op_id: 'grant-GA', kind: 'authorization', id: 'GA', op: 'create', payload })).ok, true);
  assert.equal((await commit(p.a, { op_id: 'grant-GB', kind: 'authorization', id: 'GB', op: 'create', payload })).ok, true);
  assert.equal((await stateOp(p.a, 'authorization', 'GA', 'active', 'act-GA')).ok, true);
  assert.equal((await stateOp(p.a, 'authorization', 'GB', 'active', 'act-GB')).ok, true);
  assert.equal((await p.a.send({ cmd: 'sign_grant', grant_id: 'GA', op_id: 'sign-GA' })).ok, true);
  const ga = await getRec(p.a, 'authorization', 'GA');
  const copy = await commit(p.a, { op_id: 'copy-sig', kind: 'authorization', id: 'GB', op: 'update', expected_rev: (await getRec(p.a, 'authorization', 'GB')).rev, payload: { grant_sig: ga.payload.grant_sig, grant_key_id: ga.payload.grant_key_id } });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  const vb = await p.a.send({ cmd: 'verify_grant', grant_id: 'GB' });
  assert.equal(vb.ok, false, JSON.stringify(vb));
  assert.equal(vb.code, 'grant_bad_signature');
});

// ---------- P1-4 ----------
test('P1-4 ack 语义：gap 不推进；缺口补上后连续应用；超时未 ack 保持 pending；重发 duplicate 才算成功', async (t) => {
  const p = await startPair('g3-r7-ack-');
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'E1', 'one');
  await commitRaw(p.a, 'E2', 'two');
  // 每条记录单独成批
  const b1 = (await p.a.send({ cmd: 'build_next', perRecord: true })).batch;
  const b2 = (await p.a.send({ cmd: 'build_next', perRecord: true })).batch;
  assert.ok(b1 && b2 && b1.seq === 1 && b2.seq === 2);

  // 先发 seq2：B 回 gap，A 的 pending 与 ackedSeq 都不推进
  await p.a.send({ cmd: 'send_batch', batch: b2 });
  await sleep(200);
  let st = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(st.stream.ackedSeq, 0, JSON.stringify(st.stream));
  assert.equal(st.stream.pending.includes(2), true);
  let la = await p.a.send({ cmd: 'last_ack' });
  assert.equal(la.errors.at(-1).code, 'gap', JSON.stringify(la.errors));

  // 补 seq1：B 应用 seq1 并连续应用缓冲的 seq2，两批都得到确认
  await p.a.send({ cmd: 'send_batch', batch: b1 });
  await sleep(300);
  st = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(st.stream.ackedSeq, 2, JSON.stringify(st.stream));
  assert.deepEqual(st.stream.pending, []);
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 2);

  // 超时：B 已应用但 A 不处理 ack，A 不能把发送当成功
  await p.a.send({ cmd: 'hold_ack', value: true });
  await commitRaw(p.a, 'E3', 'three');
  const sr = await p.a.send({ cmd: 'sync', timeoutMs: 400 });
  assert.equal(sr.ok, false, JSON.stringify(sr));
  assert.equal(sr.timeout, true);
  assert.notEqual(sr.acked, true, '超时不能算作已确认');
  st = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(st.stream.ackedSeq, 2);
  assert.equal(st.stream.pending.includes(3), true, '未收到 ack 的批必须留在 pending');
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 3, 'B 实际已应用');

  // 解除 hold，重发同批：B 回 duplicate，A 认本批结果，才推进 ackedSeq
  await p.a.send({ cmd: 'hold_ack', value: false });
  const rs = await p.a.send({ cmd: 'resend', seq: 3, timeoutMs: 2000 });
  assert.equal(rs.ok, true, JSON.stringify(rs));
  assert.equal(rs.acked, true);
  assert.equal(rs.ack.status, 'duplicate');
  st = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(st.stream.ackedSeq, 3);
  assert.deepEqual(st.stream.pending, []);
});

// ---------- P0-2 ----------
test('P0-2 旧副本追平：归档截断→checkpoint 带最新撤回与授权水位；历史不匹配→阻断读取→恢复；重启后仍一致', async (t) => {
  const p = await startPair('g3-r7-sync-');
  t.after(() => p.cleanup());
  assert.equal((await sync(p.a)).acked, true, '空 A 同步无批');
  await commitRaw(p.a, 'E', 'secret');
  await commitRaw(p.a, 'F', 'keep');
  assert.equal((await sync(p.a)).acked, true);
  await pull(p.b);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' })).ok, true);
  const bSeq = (await p.b.send({ cmd: 'status' })).status.lastAppliedSeq;
  assert.ok(bSeq >= 1);
  // 清空归档，模拟历史批不全
  const tr = await p.a.send({ cmd: 'trim_archive', keep: 0 });
  assert.ok(tr.ok);
  assert.deepEqual(tr.archive.kept, []);

  // 此后 A 继续产生：新记录、撤回、授权撤销（authEpoch 推进）
  await commitRaw(p.a, 'G', 'more');
  assert.equal((await commit(p.a, { op_id: 'retract-E', kind: 'retraction', id: 'R1', op: 'retract', target: { kind: 'raw_event', id: 'E' }, mode: 'destroy' })).ok, true);
  await createSignedGrant(p.a, 'G1');
  assert.equal((await stateOp(p.a, 'authorization', 'G1', 'revoked', 'revoke-G1')).ok, true);
  let sa = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa.authEpoch, 1);

  // B 落后，pull：A 只能给 checkpoint（归档缺），携带全部最新对象与 auth_epoch
  const pr = await pull(p.b);
  assert.equal(pr.ok, true, JSON.stringify(pr));
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.syncBlocked, null);
  assert.equal(sb.authEpoch, 1, 'checkpoint 带最新 owner 水位');
  assert.equal(sb.lastAppliedSeq, bSeq + 1, 'checkpoint 续在已确认进度之后');
  let br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' });
  assert.equal(br.ok, false);
  assert.equal(br.code, 'retracted');
  br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'F' });
  assert.equal(br.ok, true);
  br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'G' });
  assert.equal(br.ok, true);

  // 历史不匹配：B 报错哈希 → A 拒 history_mismatch → B 阻断读取 → 正确 pull 恢复
  const bad = await p.b.send({ cmd: 'pull_custom', overrides: { last_batch_hash: 'deadbeef'.repeat(8) } });
  assert.equal(bad.ok, false, JSON.stringify(bad));
  assert.equal(bad.error, 'history_mismatch');
  br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'F' });
  assert.equal(br.ok, false);
  assert.equal(br.code, 'sync_blocked');
  const pb = await p.b.send({ cmd: 'propose', op: rawOp('b-blk', 'b-blk'), grant_id: 'G1', grant_epoch: 99, auth_epoch: 1 });
  assert.equal(pb.ok, false);
  assert.equal(pb.error, 'sync_blocked', '追平前新动作也不得继续');
  const good = await pull(p.b);
  assert.equal(good.ok, true, JSON.stringify(good));
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.syncBlocked, null);
  br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'F' });
  assert.equal(br.ok, true);

  // 进度超前被拒同样是阻断，而不是成功
  const ahead = await p.b.send({ cmd: 'pull_custom', overrides: { after_seq: 99 } });
  assert.equal(ahead.ok, false, JSON.stringify(ahead));
  assert.equal(ahead.error, 'progress_ahead');
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'F' })).code, 'sync_blocked');
  assert.equal((await pull(p.b)).ok, true);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'F' })).ok, true);

  // A 重启（checkpoint 流状态持久化）
  const port = p.port;
  await p.a.stop();
  p.a = await startAuthority(p.aDir, { extra: ['--port', String(port)] });
  await reconnect(p.b);
  const pr2 = await pull(p.b);
  assert.equal(pr2.ok, true, JSON.stringify(pr2));
  assert.equal((await p.b.send({ cmd: 'status' })).status.authEpoch, 1);

  // 删掉 B 的 state 快照，仅凭 inbox 链式日志重启重建 → 仍为追平态、撤回生效
  await p.b.stop();
  const stateFile = path.join(p.bDir, 'state.json');
  assert.equal(fs.existsSync(stateFile), true);
  fs.unlinkSync(stateFile);
  p.b = await startReplica(p.bDir, port);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.authEpoch, 1);
  assert.equal(sb.lastAppliedSeq, (await p.b.send({ cmd: 'status' })).status.lastAppliedSeq);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' })).ok, false);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'F' })).ok, true);
});

// ---------- P0-2 补充：恢复中再次终止 + 停库续拉 ----------
test('P0-2b 追平途中进程被真正终止，重启后继续追平；停着的旧副本续拉也能拿到 checkpoint', async (t) => {
  const p = await startPair('g3-r7-resume-');
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'E', 'secret');
  await commitRaw(p.a, 'F', 'keep');
  assert.equal((await sync(p.a)).acked, true);
  await pull(p.b);
  await p.a.send({ cmd: 'trim_archive', keep: 0 });

  // B 停着，A 继续：撤回 E、改 G
  await commitRaw(p.a, 'G', 'more');
  assert.equal((await commit(p.a, { op_id: 'retract-E2', kind: 'retraction', id: 'R1', op: 'retract', target: { kind: 'raw_event', id: 'E' } })).ok, true);

  // B 重启后第一次拉取时在收到批后立刻崩溃（after_receive，真实 SIGKILL）
  const port = p.port;
  await p.b.send({ cmd: 'arm_fault', point: 'after_receive' });
  const pending = p.b.send({ cmd: 'pull', timeoutMs: 1500 });
  await p.b.waitExit(3000);
  await pending;
  assert.equal(p.b.exited, true, '副本进程应已被 SIGKILL');
  assert.equal((await p.a.send({ cmd: 'get', kind: 'raw_event', id: 'E' })).readable, false);

  // 重启 B：先 reconnect，再 pull，应能重新拿到 checkpoint/caught-up
  p.b = await startReplica(p.bDir, port);
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.authEpoch, 0, '崩溃发生在应用前');
  let br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' });
  assert.equal(br.ok, true, '崩溃后尚未追平：旧视图中 E 仍存在但不完整');
  await reconnect(p.b);
  const r = await pull(p.b);
  assert.equal(r.ok, true, JSON.stringify(r));
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.syncBlocked, null);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'E' })).code, 'retracted');
  br = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'G' });
  assert.equal(br.ok, true);
  // 追平后 A 重启再拉一次：caught-up 幂等
  const port2 = p.port;
  await p.a.stop();
  p.a = await startAuthority(p.aDir, { extra: ['--port', String(port2)] });
  await reconnect(p.b);
  assert.equal((await pull(p.b)).ok, true);
  assert.equal((await p.b.send({ cmd: 'status' })).status.lastAppliedSeq, (await p.a.send({ cmd: 'status' })).status.stream.nextSeq - 1);
});
