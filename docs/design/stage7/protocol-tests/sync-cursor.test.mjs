// 同步与授权协议测试（第七阶段第三轮）
//
// 覆盖：revision 断档、重复消息、迟到撤回、授权撤销、乱序、哈希篡改（target/epoch/state）、
// 同版本不同内容冲突、同 epoch 不同状态冲突、旧 grant_epoch 丢弃、断点续传、缺序号、
// 请求 epoch 的「小于拒绝、等于允许、大于拒绝」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Sender, Receiver, hashRecord } from './sync-cursor.mjs';

const setup = () => ({ s: new Sender('dev_A'), r: new Receiver('dev_A') });

test('revision 断档只由未同步 kind 解释，ack 照常推进', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  s.write('episode', 'ep_0001', 2);
  s.write('raw_event', 'ev_0002', 3);
  s.write('claim', 'cl_0001', 4);
  s.write('retraction', 'rt_0001', 5, { target_id: 'ev_0001', state: 'revoking' });

  const msg = s.makeBatch();
  assert.equal(msg.records.length, 3);
  assert.deepEqual(msg.records.map((x) => x.rev), [1, 3, 5]);

  assert.equal(r.receive(msg).applied, 3);
  assert.equal(r.ackSeq, 1);
  assert.equal(r.acks[0].rev_watermark, 5);
  assert.equal(r.gaps.length, 0);
});

test('重复消息只应用一次', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  const msg = s.makeBatch();
  assert.equal(r.receive(msg).applied, 1);
  assert.equal(r.receive(msg).applied, 0);
  assert.equal(r.applied.size, 1);
  assert.equal(r.acks.length, 1);
});

test('迟到撤回：先收到撤回、后收到目标，目标仍不可读', () => {
  const { s, r } = setup();
  s.write('retraction', 'rt_0001', 1, { target_id: 'ev_0009', state: 'revoking' });
  s.write('raw_event', 'ev_0009', 2);
  r.receive(s.makeBatch());
  assert.equal(r.canRead('ev_0009'), false);
});

test('授权撤销生效：高的 grant_epoch 覆盖，旧 epoch 的写入被拒', () => {
  const { s, r } = setup();
  r.ownerAuthEpoch = 4;
  s.write('authorization', 'au_0001', 1, { epoch: 3, state: 'active' });
  s.write('authorization', 'au_0001', 2, { epoch: 4, state: 'revoked' });
  assert.equal(r.receive(s.makeBatch()).applied, 2);
  assert.equal(r.grants.get('au_0001').state, 'revoked');
  assert.equal(r.canWrite('au_0001', { owner_auth_epoch: 4, grant_epoch: 4 }).ok, false);
  assert.equal(r.canWrite('au_0001', { owner_auth_epoch: 3, grant_epoch: 3 }).reason, 'stale-auth-epoch');
});

test('撤销之前已通过检查的旧任务：同一版本再提交被拒', () => {
  const { s, r } = setup();
  r.ownerAuthEpoch = 4;
  s.write('authorization', 'au_0002', 1, { epoch: 1, state: 'active' });
  r.receive(s.makeBatch());
  assert.equal(r.canWrite('au_0002', { owner_auth_epoch: 4, grant_epoch: 1 }).ok, true);

  s.write('authorization', 'au_0002', 2, { epoch: 2, state: 'revoked' });
  r.receive(s.makeBatch());
  assert.equal(r.canWrite('au_0002', { owner_auth_epoch: 4, grant_epoch: 1 }).ok, false);
});

test('乱序：后到先缓存，前序到达后连续应用', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  const m1 = s.makeBatch({ fromRev: 0, limit: 1 });
  s.write('raw_event', 'ev_0002', 2);
  const m2 = s.makeBatch({ fromRev: 1 });

  const first = r.receive(m2);
  assert.equal(first.buffered, true);
  assert.equal(first.gap, 1);
  assert.equal(r.ackSeq, 0);

  assert.equal(r.receive(m1).applied, 2);
  assert.equal(r.ackSeq, 2);
});

test('哈希不符：整条消息拒绝，游标不动', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  const msg = s.makeBatch();
  msg.records[0].id = 'ev_9999';
  const res = r.receive(msg);
  assert.match(res.rejected, /hash mismatch/);
  assert.equal(r.ackSeq, 0);
  assert.equal(r.errors.length, 1);
});

test('篡改撤回目标：target_id 改掉后整条拒绝', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  r.receive(s.makeBatch());

  s.write('retraction', 'rt_0001', 2, { target_id: 'ev_0001', state: 'revoking' });
  const msg = s.makeBatch({ fromRev: 1 });
  msg.records[0].target_id = 'ev_0002';
  assert.match(r.receive(msg).rejected, /hash mismatch/);
  assert.equal(r.canRead('ev_0001'), true);
});

test('篡改授权 epoch：拒绝', () => {
  const { s, r } = setup();
  s.write('authorization', 'au_0003', 1, { epoch: 5, state: 'active' });
  const msg = s.makeBatch();
  msg.records[0].epoch = 6;
  assert.match(r.receive(msg).rejected, /hash mismatch/);
  assert.equal(r.grants.size, 0);
});

test('篡改授权状态：拒绝', () => {
  const { s, r } = setup();
  s.write('authorization', 'au_0004', 1, { epoch: 5, state: 'active' });
  const msg = s.makeBatch();
  msg.records[0].state = 'revoked';
  assert.match(r.receive(msg).rejected, /hash mismatch/);
  assert.equal(r.grants.size, 0);
});

test('同 id 新版本：允许按 rev 递增更新', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  s.write('raw_event', 'ev_0001', 2);
  const res = r.receive(s.makeBatch());
  assert.equal(res.applied, 2);
  assert.equal(r.applied.get('ev_0001').rev, 2);
});

test('同 id 同 rev 但内容不同：冲突，不覆盖', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1, { target_id: 'a' });
  r.receive(s.makeBatch());

  const evil = new Sender('dev_A');
  evil.seq = 1;
  evil.write('raw_event', 'ev_0001', 1, { target_id: 'b' });
  const msg = evil.makeBatch();
  msg.records[0].hash = hashRecord(msg.records[0]); // 信封校验通过，冲突发生在应用层
  const res = r.receive(msg);
  assert.equal(res.applied, 0);
  assert.equal(r.conflicts.at(-1).reason, 'same-rev-different-content');
  assert.equal(r.applied.get('ev_0001').rev, 1);
});

test('同 epoch 不同状态：记冲突，不静默覆盖', () => {
  const { s, r } = setup();
  r.ownerAuthEpoch = 5;
  s.write('authorization', 'au_0005', 1, { epoch: 2, state: 'active' });
  r.receive(s.makeBatch());

  s.write('authorization', 'au_0005', 2, { epoch: 2, state: 'revoked' });
  r.receive(s.makeBatch());
  assert.equal(r.conflicts.at(-1).reason, 'same-epoch-different-state');
  assert.equal(r.grants.get('au_0005').state, 'active');
});

test('迟到的旧 grant_epoch：丢弃', () => {
  const { s, r } = setup();
  r.ownerAuthEpoch = 5;
  s.write('authorization', 'au_0006', 1, { epoch: 4, state: 'revoked' });
  s.write('authorization', 'au_0006', 2, { epoch: 3, state: 'active' });
  r.receive(s.makeBatch());
  assert.equal(r.grants.get('au_0006').state, 'revoked');
  assert.equal(r.conflicts.at(-1).reason, 'stale-grant-epoch');
});

test('请求 epoch：小于拒绝、等于允许、大于拒绝', () => {
  const { s, r } = setup();
  r.ownerAuthEpoch = 7;
  s.write('authorization', 'au_0007', 1, { epoch: 2, state: 'active' });
  r.receive(s.makeBatch());

  assert.deepEqual(r.canWrite('au_0007', { owner_auth_epoch: 6, grant_epoch: 2 }), {
    ok: false, reason: 'stale-auth-epoch',
  });
  assert.deepEqual(r.canWrite('au_0007', { owner_auth_epoch: 8, grant_epoch: 2 }), {
    ok: false, reason: 'forged-auth-epoch',
  });
  assert.deepEqual(r.canWrite('au_0007', { owner_auth_epoch: 7, grant_epoch: 1 }), {
    ok: false, reason: 'stale-grant-epoch',
  });
  assert.deepEqual(r.canWrite('au_0007', { owner_auth_epoch: 7, grant_epoch: 3 }), {
    ok: false, reason: 'forged-grant-epoch',
  });
  assert.deepEqual(r.canWrite('au_0007', { owner_auth_epoch: 7, grant_epoch: 2 }), { ok: true });
});

test('断点续传：从 ack 的 applied_rev 继续拉，不重不漏', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  s.write('raw_event', 'ev_0002', 2);
  r.receive(s.makeBatch({ fromRev: 0, limit: 1 }));
  assert.equal(r.ackSeq, 1);
  const wm = r.acks.at(-1).applied_rev;
  assert.equal(r.receive(s.makeBatch({ fromRev: wm })).applied, 1);
  assert.equal(r.canRead('ev_0002'), true);
});

test('缺序号：只报缺口，不推进 ack', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  const m1 = s.makeBatch({ fromRev: 0, limit: 1 });
  s.write('raw_event', 'ev_0002', 2);
  const m2 = s.makeBatch({ fromRev: 1, limit: 1 });
  s.write('raw_event', 'ev_0003', 3);
  const m3 = s.makeBatch({ fromRev: 2 });

  assert.equal(r.receive(m3).buffered, true);
  assert.equal(r.receive(m1).applied, 1);
  assert.equal(r.ackSeq, 1);
  assert.equal(r.receive(m2).applied, 2);
  assert.equal(r.ackSeq, 3);
});

test('规范哈希包含安全字段：只改 rev 也拒绝', () => {
  const rec = { kind: 'raw_event', id: 'ev_0001', rev: 1 };
  const h = hashRecord(rec);
  assert.notEqual(hashRecord({ ...rec, rev: 2 }), h);
  assert.notEqual(hashRecord({ ...rec, target_id: 'x' }), h);
});
