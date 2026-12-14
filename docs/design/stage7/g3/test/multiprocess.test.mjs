// G3：真实多进程（A 权威 / B 副本）基础同步、重复、乱序、冲突、重启恢复
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startPair, commitRaw, startAuthority, startReplica, sleep, restartAuthority,
} from './helpers.mjs';
import { makeBatch, toWire } from '../../protocol-tests/v4/wire.mjs';

test('G3-1 基本同步：提交→TCP 同步→B 应用；B 重启后内容还在；A 重启后可继续同步', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '第一条');
  const s = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(s.acked, true, JSON.stringify(s));
  assert.equal(s.ack.status, 'applied');
  const st = await p.b.send({ cmd: 'status' });
  assert.equal(st.status.lastAppliedSeq, 1);
  assert.equal(st.status.records, 2);
  const rd = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' });
  assert.equal(rd.ok, true, JSON.stringify(rd).slice(0, 300));
  assert.equal(rd.record.payload.content.text, '第一条');

  const pidBefore = p.b.pid;
  await p.b.stop();
  p.b = await startReplica(p.bDir, p.port);
  assert.notEqual(p.b.pid, pidBefore, '重启必须是新进程');
  const st2 = await p.b.send({ cmd: 'status' });
  assert.equal(st2.status.lastAppliedSeq, 1);
  const rd2 = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' });
  assert.equal(rd2.ok, true);

  // A 重启（同端口），B 重连，继续同步第二批
  const oldAPid = p.a.pid;
  await p.a.stop();
  p.a = await restartAuthority(p.aDir, p.port);
  assert.notEqual(p.a.pid, oldAPid);
  await p.b.send({ cmd: 'reconnect' });
  await sleep(100);
  await commitRaw(p.a, 'ev2', '第二条');
  const s2 = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(s2.acked, true, JSON.stringify(s2));
  const st3 = await p.b.send({ cmd: 'status' });
  assert.equal(st3.status.lastAppliedSeq, 2);
  const rd3 = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev2' });
  assert.equal(rd3.ok, true);
  assert.equal(rd3.record.payload.content.text, '第二条');
});

test('G3-2 重复批：同 seq 同内容重发只回 duplicate，不产生第二次业务效果', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一条');
  await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  const stBefore = (await p.b.send({ cmd: 'status' })).status;
  const r = await p.a.send({ cmd: 'resend', seq: 1, timeoutMs: 3000 });
  assert.equal(r.acked, true, JSON.stringify(r));
  assert.equal(r.ack.status, 'duplicate');
  const stAfter = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(stAfter.records, stBefore.records);
  assert.equal(stAfter.inboxEntries, stBefore.inboxEntries);
  assert.equal(stAfter.lastAppliedSeq, 1);
});

test('G3-3 乱序与缺口：先到 seq3 回 gap 不应用，补来 seq2 后连续应用 2、3', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  await commitRaw(p.a, 'ev2', '二');
  await commitRaw(p.a, 'ev3', '三');
  const b2 = (await p.a.send({ cmd: 'build_next', perRecord: true })).batch;
  const b3 = (await p.a.send({ cmd: 'build_next', perRecord: true })).batch;
  assert.equal(b2.seq, 2);
  assert.equal(b3.seq, 3);
  // 先发 seq3
  await p.a.send({ cmd: 'send_batch', batch: b3 });
  await sleep(150);
  const s1 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(s1.lastAppliedSeq, 1, '缺口批不能应用');
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev3' })).ok, false);
  // 再发 seq2：B 应用 2 后自动补 3，并回两条 ack
  await p.a.send({ cmd: 'send_batch', batch: b2 });
  await sleep(250);
  const s2 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(s2.lastAppliedSeq, 3);
  assert.equal(s2.records, 4);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev3' })).ok, true);
  // A 的 pending 应被两个 ack 清空
  for (let i = 0; i < 20; i += 1) {
    const sa = (await p.a.send({ cmd: 'status' })).status;
    if (sa.stream.pending.length === 0) break;
    await sleep(50);
  }
  const sa = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa.stream.pending.length, 0, JSON.stringify(sa.stream));
  assert.equal(sa.stream.ackedSeq, 3);
});

test('G3-4 同 seq 不同内容：B 回 conflict 并记录冲突，旧内容不被覆盖', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  await commitRaw(p.a, 'ev2', '二');
  await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  const st = (await p.a.send({ cmd: 'status' })).status;
  const forgedRecord = toWire({
    kind: 'raw_event', id: 'ev2', owner: 'idn_owner_A', rev: 2,
    payload: { content: { text: '被篡改的内容' }, actor: { kind: 'user', id: 'p_owner' }, event_time: '2026-12-14T10:00:00+08:00' },
    issuer_instance: 'ins_A',
  });
  const forged = makeBatch({
    stream: 'ins_A->ins_B', from_instance: 'ins_A', incarnation: 1, seq: 2,
    auth_epoch: st.authEpoch, records: [forgedRecord],
  });
  // 用 A 当前签名钥签这条冲突批（模拟旧批被换成不同内容）
  const r = await p.a.send({ cmd: 'send_with_key', key_id: st.active_key_id, obj: { type: 'batch', batch: forged } });
  assert.equal(r.ok, true);
  await sleep(200);
  const sb = (await p.b.send({ cmd: 'status' })).status;
  assert.ok(sb.conflicts > 0, 'B 必须记录冲突');
  assert.equal(sb.lastAppliedSeq, 2, '冲突批不能推进进度');
  const rd = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev2' });
  assert.equal(rd.record.payload.content.text, '二', '旧内容不被覆盖');
});

test('G3-5 发送后崩溃：A 批已发出后被杀，重启后重发；B 已应用则只回 duplicate，不重复应用', async (t) => {
  const p = await startPair();
  t.after(async () => { if (p.a) await p.a.stop(); if (p.b) await p.b.stop(); });
  await commitRaw(p.a, 'ev1', '一条');
  await p.a.send({ cmd: 'arm_crash', point: 'after-send' });
  const r = await p.a.send({ cmd: 'sync', timeoutMs: 1500 });
  assert.equal(r.exited, true, JSON.stringify(r));
  await sleep(200);
  const sb1 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb1.lastAppliedSeq, 1, 'B 已收到并应用');
  p.a = await restartAuthority(p.aDir, p.port);
  const sa1 = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa1.stream.pending.length, 1, 'A 重启后仍记得未确认批');
  await p.b.send({ cmd: 'reconnect' });
  await sleep(80);
  const pull = await p.b.send({ cmd: 'pull' });
  assert.equal(pull.ok, true, JSON.stringify(pull));
  await sleep(200);
  const sb2 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb2.lastAppliedSeq, 1);
  assert.equal(sb2.records, sb1.records, '重复批不重复应用');
  const sa2 = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa2.stream.pending.length, 0, 'duplicate ack 清掉 pending');
  assert.equal(sa2.stream.ackedSeq, 1);
});

test('G3-6 半帧崩溃：A 写一半批杀死自己，B 不得把半帧当消息；重启重发完整批后 B 应用', async (t) => {
  const p = await startPair();
  t.after(async () => { if (p.a) await p.a.stop(); if (p.b) await p.b.stop(); });
  await commitRaw(p.a, 'ev1', '完整内容');
  await p.a.send({ cmd: 'arm_crash', point: 'mid-send' });
  const r = await p.a.send({ cmd: 'sync', timeoutMs: 1500 });
  assert.equal(r.exited, true, JSON.stringify(r));
  await sleep(200);
  const sb1 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb1.lastAppliedSeq, 0, '半截帧不应用');
  assert.equal(sb1.records, 0);
  p.a = await restartAuthority(p.aDir, p.port);
  // B 的旧连接已断，重连把残留半帧清掉
  await p.b.send({ cmd: 'reconnect' });
  await sleep(80);
  const pull = await p.b.send({ cmd: 'pull' });
  assert.equal(pull.ok, true, JSON.stringify(pull));
  await sleep(200);
  const sb2 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb2.lastAppliedSeq, 1);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' })).ok, true);
});

test('G3-7 消息篡改：签名后被改内容的批被 B 拒收，进度不动；重发真批后应用', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  const fs = await import('node:fs');
  const { sealMessage } = await import('../lib/keys.mjs');
  await commitRaw(p.a, 'ev1', '内容');
  const batch = (await p.a.send({ cmd: 'build_next' })).batch;
  const st = (await p.a.send({ cmd: 'status' })).status;
  const keys = JSON.parse(fs.readFileSync(p.aDir + '/keys/keys.json', 'utf8'));
  const sk = keys.signing.find((x) => x.key_id === st.active_key_id);
  const msg = sealMessage({ type: 'batch', batch }, sk);
  // 签完名之后篡改批内容（重算 canonical 不可能让签名变对）；用副本，原件留着重发
  const bad = structuredClone(msg);
  const rec = bad.batch.records.find((r) => r.kind === 'raw_event');
  rec.payload.content.text = '被改过了';
  const sent = await p.a.send({ cmd: 'send_raw', msg: bad });
  assert.equal(sent.sent, true);
  await sleep(200);
  const sb1 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb1.lastAppliedSeq, 0, '篡改批不得应用');
  assert.equal(sb1.records, 0);
  assert.equal(sb1.lastError?.code, 'bad_signature', JSON.stringify(sb1.lastError));
  // 重发真批（重新签名）→ 应用
  await p.a.send({ cmd: 'send_batch', batch });
  await sleep(200);
  assert.equal((await p.b.send({ cmd: 'status' })).status.lastAppliedSeq, 1);
});
