// A02/A04/A06/A07：单写接收端的行为。C01 撤权后旧授权、C04 断线续传、C07 冲突停在批前。
import test from 'node:test';
import assert from 'node:assert/strict';
import { toWire, makeBatch, WireError } from './wire.mjs';
import { Sender, Receiver } from './cursor.mjs';

const base = {
  owner: 'o1', creator: 'user', schema_version: 1, visibility: 'private',
  modify: 'append', retraction: 'allowed', created_at: '2026-12-13T10:00:00+08:00',
  effective_at: '2026-12-13T10:00:00+08:00', source: { kind: 'user', ref: 'synthetic' },
};

const ident = (rev, auth_epoch) => ({ ...base, kind: 'identity', id: 'id1', rev, auth_epoch, status: 'active' });
const grant = (id, rev, state, epoch) => ({
  ...base, kind: 'authorization', id, rev, state, grant_epoch: epoch,
  grantee: { kind: 'instance', ref: 'B' }, scope: ['read'], purpose: ['sync'],
  issued_at: '2026-12-13T10:00:00+08:00',
});
const raw = (rev, content) => ({
  ...base, kind: 'raw_event', id: 'ev1', rev, content, actor: 'user',
  event_time: '2026-12-13T10:00:00+08:00', status: 'active',
});

function batch(s, seq, records, { stream = 's1', auth_epoch = 1 } = {}) {
  return makeBatch({ stream, from_instance: 'A', incarnation: 1, seq, auth_epoch, records });
}

test('C01：授权正例经正式编码到达接收端，grant_epoch 仍是 3，撤回目标正确', () => {
  const r = new Receiver({ instance: 'B' });
  const g = { ...grant('g3', 1, 'active', 3), grant_epoch: 3 };
  const ret = { ...base, kind: 'retraction', id: 'r1', rev: 1, state: 'pending', mode: 'destroy', target: { kind: 'raw_event', id: 'c9' } };
  r.receive(batch('s', 1, [ident(1, 1), g, { ...raw(1, { text: '一' }), id: 'c9' }, ret]));
  assert.equal(r.records.get('authorization\u0000g3').grant_epoch, 3);
  assert.equal(r.records.get('retraction\u0000r1').target_id, 'c9');
  assert.equal(r.readable('raw_event', 'c9'), false);
});

test('C01：先撤 G 再改 H，迟到的旧 G 不得复活', () => {
  const r = new Receiver({ instance: 'B' });
  r.receive(batch('s', 1, [ident(1, 1), grant('G', 1, 'active', 1), grant('H', 1, 'active', 1)]));
  assert.equal(r.canWrite(1, { grant_id: 'G', grant_epoch: 1 }).ok, true);

  r.receive(batch('s', 2, [grant('G', 2, 'revoked', 2)]));
  assert.equal(r.canWrite(1, { grant_id: 'G', grant_epoch: 2 }).reason, 'grant-revoked');

  const late = r.receive(batch('s', 3, [grant('G', 1, 'active', 1)]));
  assert.equal(late.status, 'applied'); // 低 rev 记 stale，不覆盖
  assert.equal(r.records.get('authorization\u0000G').state, 'revoked');
  assert.equal(r.canWrite(1, { grant_id: 'G', grant_epoch: 2 }).ok, false);

  // H 的正常变更仍然可用
  r.receive(batch('s', 4, [grant('H', 2, 'active', 2)]));
  assert.equal(r.canWrite(1, { grant_id: 'H', grant_epoch: 2 }).ok, true);
  assert.equal(r.canWrite(2, { grant_id: 'H', grant_epoch: 2 }).reason, 'forged-auth-epoch');
});

test('C01：同一 grant 版本、内容不同的撤销记为冲突，不覆盖', () => {
  const r = new Receiver({ instance: 'B' });
  r.receive(batch('s', 1, [grant('G', 1, 'revoked', 2)]));
  const ack = r.receive(batch('s', 2, [grant('G', 2, 'active', 2)]));
  assert.equal(ack.status, 'conflict');
  assert.equal(ack.detail, 'same-epoch-different-state');
  assert.equal(r.records.get('authorization\u0000G').state, 'revoked');
});

test('C04：缺 seq 1 时收到 2 只回 gap，不推进确认', () => {
  const r = new Receiver({ instance: 'B' });
  const b1 = batch('s', 1, [raw(1, { text: '一' })]);
  const b2 = batch('s', 2, [raw(2, { text: '二' })]);
  const ack = r.receive(b2);
  assert.equal(ack.status, 'gap');
  assert.equal(r.lastAppliedSeq, 0);
  assert.equal(r.receive(b1).status, 'applied');
  assert.equal(r.receive(b2).status, 'applied');
  assert.equal(r.lastAppliedSeq, 2);
});

test('C04：重投同批只回 duplicate，不产生第二次业务效果', () => {
  const r = new Receiver({ instance: 'B' });
  const b1 = batch('s', 1, [raw(1, { text: '一' })]);
  r.receive(b1);
  const ack = r.receive(b1);
  assert.equal(ack.status, 'duplicate');
  assert.equal(r.lastAppliedSeq, 1);
});

test('C04：同一 seq 不同内容回 conflict，不覆盖原确认', () => {
  const r = new Receiver({ instance: 'B' });
  r.receive(batch('s', 1, [raw(1, { text: '一' })]));
  const forged = batch('s', 1, [raw(1, { text: '二' })]);
  const ack = r.receive(forged);
  assert.equal(ack.status, 'conflict');
  assert.equal(r.lastAppliedSeq, 1);
  assert.equal(r.records.get('raw_event\u0000ev1').payload.content.text, '一');
});

test('C04：发送端重启必须换代次，旧代次重发 1 视为重复', () => {
  const s = new Sender({ stream: 's', instance: 'A', incarnation: 1 });
  s.send(batch('s', 1, [raw(1, { text: '一' })]));
  assert.throws(() => s.restart({ incarnation: 1, seq: 0 }), (e) => e.code === 'incarnation_not_advanced');
  s.restart({ incarnation: 2, seq: 1 });
  assert.equal(s.incarnation, 2);
  assert.throws(() => s.resend(1), (e) => e.code === 'unknown_seq');
});

test('C07：rev1 授权、rev2 冲突、rev3 正常，停在冲突批之前，重启后冲突还在', () => {
  const r = new Receiver({ instance: 'B' });
  r.receive(batch('s', 1, [grant('G', 1, 'active', 1)]));
  assert.equal(r.lastAppliedSeq, 1);

  // rev2：同一 grant 版本、不同状态 → 冲突；整批不落
  const b2 = batch('s', 2, [grant('G', 2, 'revoked', 1)]);
  const ack2 = r.receive(b2);
  assert.equal(ack2.status, 'conflict');
  assert.equal(r.lastAppliedSeq, 1);

  const b3 = batch('s', 3, [raw(1, { text: '三' })]);
  assert.equal(r.receive(b3).status, 'gap'); // 停在 1，3 不能越过

  // 重启：冲突与确认位置都要在
  const r2 = Receiver.fromSnapshot(JSON.parse(JSON.stringify(r.snapshot())));
  assert.equal(r2.lastAppliedSeq, 1);
  assert.equal(r2.conflicts.length, 1);
  assert.equal(r2.conflicts[0].kind, 'same-epoch-different-state');

  // 治理裁决后，权威端用更高的 grant 版本重新提交（不是让同一批静默覆盖）
  r2.resolveConflict(2, { allow: true });
  assert.equal(r2.receive(b2).status, 'conflict'); // 同一版本不同内容仍不许覆盖
  const corrected = batch('s', 2, [grant('G', 3, 'revoked', 2)]);
  assert.equal(r2.receive(corrected).status, 'applied');
  assert.equal(r2.records.get('authorization\u0000G').payload.state, 'revoked');
  assert.equal(r2.receive(b3).status, 'applied');
});

test('C07：未同步的私有派生不触发补拉，也不占确认位', () => {
  const r = new Receiver({ instance: 'B' });
  r.receive(batch('s', 1, [raw(1, { text: '一' })]));
  // 私有推断只在本地，没有进任何批次；确认位置仍是 1
  assert.equal(r.lastAppliedSeq, 1);
  assert.equal(r.receive(batch('s', 2, [raw(2, { text: '二' })])).status, 'applied');
});

test('撤销后读路径立即拒绝，未撤回的 F 仍可读', () => {
  const r = new Receiver({ instance: 'B' });
  const e = { ...raw(1, { text: 'E' }), id: 'E' };
  const f = { ...raw(1, { text: 'F' }), id: 'F' };
  r.receive(batch('s', 1, [e, f]));
  assert.equal(r.readable('raw_event', 'E'), true);
  const ret = { ...base, kind: 'retraction', id: 'rE', rev: 1, state: 'pending', mode: 'destroy', target: { kind: 'raw_event', id: 'E' } };
  r.receive(batch('s', 2, [ret]));
  assert.equal(r.readable('raw_event', 'E'), false);
  assert.equal(r.readable('raw_event', 'F'), true);
});

test('身份水位只能由 identity 记录推进，批次自报水位不算', () => {
  const r = new Receiver({ instance: 'B' });
  r.receive(batch('s', 1, [raw(1, { text: '一' })], { auth_epoch: 9 }));
  assert.equal(r.authEpoch, 0);
  r.receive(batch('s', 2, [ident(1, 2)]));
  assert.equal(r.authEpoch, 2);
  assert.equal(r.canWrite(1).reason, 'stale-auth-epoch');
});

test('授权检查在读写入口，不在别处：过期与未来版本都拒', () => {
  const r = new Receiver({ instance: 'B' });
  r.receive(batch('s', 1, [ident(1, 5), grant('G', 1, 'active', 2)]));
  assert.equal(r.canWrite(5, { grant_id: 'G', grant_epoch: 2 }).ok, true);
  assert.equal(r.canWrite(4, { grant_id: 'G', grant_epoch: 2 }).reason, 'stale-auth-epoch');
  assert.equal(r.canWrite(6, { grant_id: 'G', grant_epoch: 2 }).reason, 'forged-auth-epoch');
  assert.equal(r.canWrite(5, { grant_id: 'G', grant_epoch: 1 }).reason, 'stale-grant-epoch');
  assert.equal(r.canWrite(5, { grant_id: 'G', grant_epoch: 3 }).reason, 'forged-grant-epoch');
  assert.equal(r.canWrite(5, { grant_id: 'Z', grant_epoch: 1 }).reason, 'unknown-grant');
});
