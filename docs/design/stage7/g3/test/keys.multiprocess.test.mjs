// C08 多进程：签名钥轮换/过期窗口；数据密钥轮换/销毁；副本无钥只报不可解
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPair, commitRaw, restartAuthority, sleep } from './helpers.mjs';

test('C08 签名钥轮换跨进程：新钥同步被接受；旧钥窗口内仍可验，过期后拒收并补钥', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  const s1 = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(s1.ok, true, JSON.stringify(s1));
  assert.equal(s1.acked, true);

  // 轮换签名钥，旧钥保留 900ms 验证窗口
  const rot = await p.a.send({ cmd: 'rotate_signing', windowMs: 900 });
  assert.equal(rot.ok, true, JSON.stringify(rot));
  assert.equal(rot.active_key_id, 'kA-2');
  await sleep(80);

  // 窗口内：新钥提交的批
  await commitRaw(p.a, 'ev2', '二');
  const s2 = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(s2.ok, true, JSON.stringify(s2));
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 3, JSON.stringify(sb));
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev2' })).ok, true);
  // B 已收到 key_update，设备表里有旧钥(retired)和新钥(active)
  const devs = sb.peerDevices;
  assert.equal(devs.find((d) => d.key_id === 'kA-2')?.status, 'active');
  assert.equal(devs.find((d) => d.key_id === 'kA-1')?.status, 'retired');

  // 窗口内用旧钥签下一批：B 仍应接受
  await commitRaw(p.a, 'ev3', '三');
  const b3 = (await p.a.send({ cmd: 'build_next' })).batch;
  assert.equal(b3.seq, 4);
  const sentOld = await p.a.send({ cmd: 'send_with_key', key_id: 'kA-1', obj: { type: 'batch', batch: b3 } });
  assert.equal(sentOld.ok, true, JSON.stringify(sentOld));
  await sleep(150);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 4, '旧钥窗口内应可验：' + JSON.stringify(sb));

  // 等旧钥过期
  await sleep(900);
  await commitRaw(p.a, 'ev4', '四');
  const b4 = (await p.a.send({ cmd: 'build_next' })).batch;
  assert.equal(b4.seq, 5);
  await p.a.send({ cmd: 'send_with_key', key_id: 'kA-1', obj: { type: 'batch', batch: b4 } });
  await sleep(150);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastError?.code, 'key_expired', '过期旧钥签的批必须被拒收：' + JSON.stringify(sb));
  // B 自动 fetch_keys 拿到当前钥后重新 pull，A 以当前钥重发 seq5
  await sleep(400);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 5, '补钥后应重发并应用：' + JSON.stringify(sb));
  assert.equal(sb.lastError?.code, 'key_expired', '恢复路径必须是先拒旧钥再补钥，而不是旧钥本身可用');
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev4' })).ok, true);
});

test('C08 数据密钥轮换/销毁跨进程：旧密文不可读、重启后仍不可读、新钥可用，副本只报不可解', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '占位');
  const se1 = await p.a.send({ cmd: 'seal_record', kind: 'raw_event', id: 'ev1', text: '私密正文一' });
  assert.equal(se1.ok, true, JSON.stringify(se1));
  assert.equal(se1.key_id, 'dk-1');
  let op = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'ev1' });
  assert.equal(op.ok, true, JSON.stringify(op));
  assert.equal(op.text, '私密正文一');

  // 轮换数据钥后新写入用 dk-2，旧密文仍可读
  const rot = await p.a.send({ cmd: 'rotate_data' });
  assert.equal(rot.active_key_id, 'dk-2');
  await commitRaw(p.a, 'ev2', '占位');
  const se2 = await p.a.send({ cmd: 'seal_record', kind: 'raw_event', id: 'ev2', text: '私密正文二' });
  assert.equal(se2.key_id, 'dk-2');
  op = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'ev1' });
  assert.equal(op.ok, true);

  // 销毁 dk-1：ev1 不可读，ev2 不受影响
  const de = await p.a.send({ cmd: 'destroy_key', key_id: 'dk-1' });
  assert.equal(de.destroyed, true);
  op = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'ev1' });
  assert.equal(op.ok, false);
  assert.equal(op.code, 'key_destroyed');
  op = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'ev2' });
  assert.equal(op.ok, true);
  assert.equal(op.text, '私密正文二');

  // 同步到副本：副本没有数据键，带密文的记录明确报不可解，不报成不存在
  const sy = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(sy.ok, true, JSON.stringify(sy));
  const rb = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev2' });
  assert.equal(rb.ok, false);
  assert.equal(rb.code, 'unrecoverable_no_key');

  // A 重启（真实进程）：销毁状态落盘，ev1 仍不可读，ev2 仍可读
  await p.a.stop();
  p.a = await restartAuthority(p.aDir, p.port);
  op = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'ev1' });
  assert.equal(op.ok, false);
  assert.equal(op.code, 'key_destroyed');
  op = await p.a.send({ cmd: 'open_record', kind: 'raw_event', id: 'ev2' });
  assert.equal(op.ok, true);
  assert.equal(op.text, '私密正文二');
});
