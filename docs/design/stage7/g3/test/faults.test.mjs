// G3 故障注入补充：发送前崩溃；副本接收后/确认前崩溃；副本已应用但 ack 未到时崩溃；
// 断线期间密钥轮换；重放旧签名消息只回 duplicate。全部真实子进程 SIGKILL/重启。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPair, startAuthority, startReplica, commitRaw, sleep } from './helpers.mjs';

test('G3-F1 发送前崩溃：批还没写出，A 就死了；重启重发后 B 只应用一次', async (t) => {
  const p = await startPair();
  t.after(async () => { if (p.a) await p.a.stop(); if (p.b) await p.b.stop(); });
  await commitRaw(p.a, 'ev1', '发送前');
  await p.a.send({ cmd: 'arm_crash', point: 'before-send' });
  const r = await p.a.send({ cmd: 'sync', timeoutMs: 1500 });
  assert.equal(r.exited, true, JSON.stringify(r));
  await sleep(150);
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 0);
  assert.equal(p.a.exited, true, 'A 已被杀');
  p.a = await startAuthority(p.aDir, { extra: ['--port', String(p.port)] });
  await p.b.send({ cmd: 'reconnect' });
  await sleep(80);
  const pull = await p.b.send({ cmd: 'pull' });
  assert.equal(pull.ok, true, JSON.stringify(pull));
  await sleep(150);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 1);
  assert.equal(sb.records, 2);
  await p.b.stop();
  p.b = await startReplica(p.bDir, p.port);
  await p.b.send({ cmd: 'pull' });
  await sleep(100);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 1);
  assert.equal(sb.records, 2, '重启后重复同步不产生第二次效果');
});

test('G3-F2 副本接收后、确认前崩溃：未落盘未应用；重启重连后只应用一次', async (t) => {
  const p = await startPair();
  t.after(async () => { if (p.a) await p.a.stop(); if (p.b) await p.b.stop(); });
  await commitRaw(p.a, 'ev1', '接收后崩溃');
  await p.b.send({ cmd: 'arm_fault', point: 'after_receive' });
  const r = await p.a.send({ cmd: 'sync', timeoutMs: 700 }, { timeoutMs: 4000 });
  assert.equal(r.acked, undefined, JSON.stringify(r));
  await sleep(150);
  assert.equal(p.b.exited, true, 'B 已被杀');
  p.b = await startReplica(p.bDir, p.port);
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 0, '接收后崩溃不得留下半应用状态');
  assert.equal(sb.records, 0, '批内 identity 与业务记录一起未落');
  assert.equal(sb.inboxEntries, 0, 'inbox 不得留下半条');
  await sleep(80);
  const pull = await p.b.send({ cmd: 'pull' });
  assert.equal(pull.ok, true, JSON.stringify(pull));
  await sleep(150);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 1);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' })).ok, true);
});

test('G3-F3 副本已应用、ack 未送达前崩溃：A 仍持 pending；重启后重发得到 duplicate 不重复应用', async (t) => {
  const p = await startPair();
  t.after(async () => { if (p.a) await p.a.stop(); if (p.b) await p.b.stop(); });
  await commitRaw(p.a, 'ev1', 'ack 前崩溃');
  await p.b.send({ cmd: 'arm_fault', point: 'after_apply' });
  const r = await p.a.send({ cmd: 'sync', timeoutMs: 700 }, { timeoutMs: 4000 });
  assert.equal(r.acked, undefined, JSON.stringify(r));
  await sleep(100);
  const sa1 = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa1.stream.pending.length, 1, 'A 没收到 ack，必须保留 pending');
  p.b = await startReplica(p.bDir, p.port);
  const sb1 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb1.lastAppliedSeq, 1, '已应用状态已持久化');
  assert.equal(sb1.inboxEntries, 1);
  await sleep(80);
  const pull = await p.b.send({ cmd: 'pull' });
  assert.equal(pull.ok, true, JSON.stringify(pull));
  await sleep(150);
  const sb2 = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb2.lastAppliedSeq, 1);
  assert.equal(sb2.inboxEntries, 1, '重发 duplicate 不写第二条 inbox');
  assert.equal(sb2.records, sb1.records);
  const sa2 = (await p.a.send({ cmd: 'status' })).status;
  assert.equal(sa2.stream.pending.length, 0, 'duplicate ack 清掉 pending');
  assert.equal(sa2.stream.ackedSeq, 1);
});

test('G3-F4 轮换期间断线：B 断线时 A 轮换签名钥；B 重连后从新钥拿批并继续', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  const s1 = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(s1.acked, true);
  await p.b.send({ cmd: 'disconnect' });
  await sleep(80);
  const rot = await p.a.send({ cmd: 'rotate_signing', windowMs: 200 });
  assert.equal(rot.ok, true, JSON.stringify(rot));
  await sleep(250); // 旧钥窗口过期
  await commitRaw(p.a, 'ev2', '二');
  await p.b.send({ cmd: 'reconnect' });
  await sleep(100);
  const pull = await p.b.send({ cmd: 'pull' });
  assert.equal(pull.ok, true, JSON.stringify(pull));
  await sleep(150);
  const sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 2, JSON.stringify(sb));
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev2' })).ok, true);
  assert.equal(sb.peerDevices.find((d) => d.key_id === 'kA-2')?.status, 'active');
});

test('G3-F5 重放旧签名消息：已应用批被原样重放只回 duplicate，不产生第二次业务效果', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  const fs = await import('node:fs');
  const { sealMessage } = await import('../lib/keys.mjs');
  await commitRaw(p.a, 'ev1', '重放');
  const batch = (await p.a.send({ cmd: 'build_next' })).batch;
  const st = (await p.a.send({ cmd: 'status' })).status;
  const keys = JSON.parse(fs.readFileSync(p.aDir + '/keys/keys.json', 'utf8'));
  const sk = keys.signing.find((x) => x.key_id === st.active_key_id);
  const msg = sealMessage({ type: 'batch', batch }, sk);
  const first = await p.a.send({ cmd: 'send_raw', msg });
  assert.equal(first.sent, true);
  await sleep(150);
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 1);
  const records1 = sb.records;
  const inbox1 = sb.inboxEntries;
  const replay = await p.a.send({ cmd: 'send_raw', msg });
  assert.equal(replay.sent, true);
  await sleep(150);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 1);
  assert.equal(sb.records, records1);
  assert.equal(sb.inboxEntries, inbox1, '重放不得写第二条 inbox');
});

test('G3-F6 两端版本不一致：协议版本不同的批被 B 拒收、进度不动；随后正确版本的批正常应用', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '版本');
  const built = await p.a.send({ cmd: 'build_next' });
  assert.equal(built.ok, true, JSON.stringify(built));
  const good = built.batch;
  const bad = structuredClone(good);
  bad.protocol = 'stage7.wire/2';
  // 用 A 的真钥签名伪造异构版本批：签名有效，但协议版本 B 不认识
  const sentBad = await p.a.send({ cmd: 'send_with_key', key_id: 'kA-1', obj: { type: 'batch', batch: bad } });
  assert.equal(sentBad.ok, true, JSON.stringify(sentBad));
  await sleep(150);
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 0, '版本不一致的批不得被应用');
  assert.equal(sb.records, 0);
  assert.equal(sb.inboxEntries, 0);
  // 正确版本批到达（同一 seq 1）→ B 正常应用
  await p.a.send({ cmd: 'send_with_key', key_id: 'kA-1', obj: { type: 'batch', batch: good } });
  await sleep(150);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 1, JSON.stringify(sb));
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' })).ok, true);
});
