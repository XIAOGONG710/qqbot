// 同步协议合成测试（第七阶段第二轮）
//
// 覆盖清宁要求的四类场景，并补齐断档、乱序、哈希篡改与断点续传：
//   1. revision 断档：episode 占用 rev，但同步只搬可同步 kind，接收方不应当成丢包
//   2. 重复消息：同一条消息（同 seq / 同 id）重复到达只应用一次
//   3. 迟到撤回：撤回先于目标记录到达时，目标仍不可读
//   4. 授权撤销：高 epoch 撤销生效，低 epoch 迟到消息被丢弃
//   5. 乱序：后到的先缓存，前序到了再连续应用
//   6. 篡改：哈希不符整条消息拒绝，游标不前移
//   7. 断点续传：从 ack 的 rev_watermark 继续拉
//   8. 缺序号：只报缺口，不推进 ack
//
// 只验证协议规则，不涉及网络、签名、持久化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Sender, Receiver, hashRecord } from './sync-cursor.mjs';

function setup() {
  const s = new Sender('dev_A');
  const r = new Receiver('dev_A');
  return { s, r };
}

test('revision 断档只由未同步 kind 解释，ack 照常推进', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  s.write('episode', 'ep_0001', 2); // 不同步
  s.write('raw_event', 'ev_0002', 3);
  s.write('claim', 'cl_0001', 4); // 不同步
  s.write('retraction', 'rt_0001', 5, { target_id: 'ev_0001' });

  const msg = s.makeBatch();
  assert.equal(msg.records.length, 3, '只搬 raw_event 与 retraction');
  assert.deepEqual(msg.records.map((x) => x.rev), [1, 3, 5]);

  const res = r.receive(msg);
  assert.equal(res.applied, 3);
  assert.equal(r.ackSeq, 1);
  assert.equal(r.acks[0].rev_watermark, 5);
  // rev 2、4 没有被当成缺口
  assert.equal(r.gaps.length, 0);
  assert.equal(r.canRead('ev_0002'), true);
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
  s.write('retraction', 'rt_0001', 1, { target_id: 'ev_0009' });
  s.write('raw_event', 'ev_0009', 2);
  const msg = s.makeBatch();
  r.receive(msg);
  assert.equal(r.canRead('ev_0009'), false, '撤回已到，正文必须不可读');
  assert.equal(r.applied.has('ev_0009'), true);
});

test('授权撤销：高 epoch 生效，低 epoch 迟到消息丢弃', () => {
  const { s, r } = setup();
  s.write('authorization', 'au_0001', 1, { epoch: 3, state: 'active' });
  s.write('authorization', 'au_0002', 2, { epoch: 4, state: 'revoked' });
  s.write('authorization', 'au_0003', 3, { epoch: 2, state: 'active' }); // 迟到旧消息
  r.receive(s.makeBatch());

  assert.equal(r.authEpoch, 4);
  assert.equal(r.authRevoked, true);
  assert.equal(r.canWrite(4), false);
  assert.equal(r.canWrite(3), false, '旧 epoch 也不能写');
});

test('撤销之前已通过检查的旧任务：撤销后同一 epoch 写入被拒', () => {
  const { r } = setup();
  // 模拟本地已有授权 epoch 3，任务已通过检查
  r.authEpoch = 3;
  assert.equal(r.canWrite(3), true);
  // 撤销消息到达
  const s = new Sender('dev_A');
  s.write('authorization', 'au_0004', 1, { epoch: 3, state: 'revoked' });
  r.receive(s.makeBatch());
  assert.equal(r.canWrite(3), false, '已撤销后旧任务不能再提交结果');
});

test('乱序：后到先缓存，前序到达后连续应用', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  const m1 = s.makeBatch();
  s.write('raw_event', 'ev_0002', 2);
  const m2 = s.makeBatch();

  const first = r.receive(m2);
  assert.equal(first.buffered, true);
  assert.equal(first.gap, 1);
  assert.equal(r.ackSeq, 0);

  const second = r.receive(m1);
  assert.equal(second.applied, 2, 'm1 应用后 m2 一起应用');
  assert.equal(r.ackSeq, 2);
  assert.equal(r.canRead('ev_0002'), true);
});

test('哈希不符：整条消息拒绝，游标不动', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  const msg = s.makeBatch();
  msg.records[0].id = 'ev_9999'; // 篡改 id，哈希对不上
  const res = r.receive(msg);
  assert.match(res.rejected, /hash mismatch/);
  assert.equal(r.ackSeq, 0);
  assert.equal(r.errors.length, 1);
});

test('断点续传：从 ack 的 applied_rev 继续拉，不重不漏', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  s.write('raw_event', 'ev_0002', 2);
  r.receive(s.makeBatch({ fromRev: 0, limit: 1 }));
  assert.equal(r.ackSeq, 1);
  const wm = r.acks.at(-1).applied_rev;

  const rest = s.makeBatch({ fromRev: wm });
  const res = r.receive(rest);
  assert.equal(res.applied, 1);
  assert.equal(r.canRead('ev_0002'), true);
});

test('缺序号：只报缺口，不推进 ack', () => {
  const { s, r } = setup();
  s.write('raw_event', 'ev_0001', 1);
  const m1 = s.makeBatch();
  s.write('raw_event', 'ev_0002', 2);
  const m2 = s.makeBatch();
  s.write('raw_event', 'ev_0003', 3);
  const m3 = s.makeBatch();

  assert.equal(r.receive(m3).buffered, true);
  assert.equal(r.receive(m1).applied, 1);
  assert.equal(r.ackSeq, 1, 'm2 未到，m3 不能应用');
  assert.equal(r.receive(m2).applied, 2);
  assert.equal(r.ackSeq, 3);
});
