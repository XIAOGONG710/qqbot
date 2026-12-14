// 第六轮 P2：identified 首次身份绑定必须基于带外信任锚，防未认证公钥替换、冒充、重放、撤销后复活、换锚重绑
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  WorkerProc, makeTempDir, startAuthority, startReplica, startPair,
  commitRaw, restartAuthority, sleep,
} from './helpers.mjs';
import { generateSigningKeyPair, sealMessage } from '../lib/keys.mjs';

function rawHello(port, instance = 'ins_B') {
  return new Promise((resolve, reject) => {
    const pair = generateSigningKeyPair(`kB-probe-${Date.now()}`);
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('hello timeout')); }, 3000);
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        clearTimeout(timer);
        const msg = JSON.parse(buf.slice(0, idx));
        sock.destroy();
        resolve({ msg, pair });
      }
    });
    sock.on('connect', () => {
      sock.write(`${JSON.stringify(sealMessage({ type: 'hello', instance, key_id: pair.key_id, public_key: pair.public_key }, pair))}\n`);
    });
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

function fakeServer(makeMsg) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let answered = false;
      socket.on('data', () => {
        if (!answered) { answered = true; socket.write(`${JSON.stringify(makeMsg())}\n`); }
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, close: () => server.close() }));
  });
}

test('P2 未配对设备：能收到公开的签名设备表，但 pull/propose 一律被拒，A 不把它记为可信 peer', async (t) => {
  const base = makeTempDir('g3-id-rogue-');
  const aDir = path.join(base, 'a');
  const a = await startAuthority(aDir);
  t.after(() => a.stop());
  const bDir = path.join(base, 'b');
  const b = await startReplica(bDir, a.port);
  t.after(() => b.stop());

  const bKeys = JSON.parse(fs.readFileSync(path.join(bDir, 'keys.json'), 'utf8'));
  const pull = await b.send({ cmd: 'pull', timeoutMs: 3000 });
  assert.equal(pull.ok, false, JSON.stringify(pull));
  assert.equal(pull.error, 'unknown_key', JSON.stringify(pull));

  const prop = await b.send({
    cmd: 'propose', grant_id: 'G1', grant_epoch: 1, auth_epoch: 0,
    op: { op_id: 'rogue-op', kind: 'raw_event', id: 'rogue-ev', op: 'create', payload: { content: { text: 'x' }, actor: { kind: 'user', id: 'p_owner' }, event_time: '2026-12-14T10:00:00+08:00' } },
  });
  assert.equal(prop.propose?.ok, false, JSON.stringify(prop));
  assert.equal(prop.propose?.code, 'unknown_key', JSON.stringify(prop));

  const st = await a.send({ cmd: 'status' });
  assert.equal(st.status.peers.some((p) => p.key_id === bKeys.sig.key_id), false, '未配对设备不得进入 peers');
  const got = await a.send({ cmd: 'get', kind: 'raw_event', id: 'rogue-ev' });
  assert.equal(got.record, null, '未配对提案不得落账');
  const la = await a.send({ cmd: 'last_ack' });
  assert.equal(la.errors.some((e) => e.code === 'peer_not_paired' && e.key_id === bKeys.sig.key_id), true, JSON.stringify(la.errors));
});

test('P2 冒充设备：自签 identified 或篡改真实 identified 都被固定锚拒绝', async (t) => {
  const base = makeTempDir('g3-id-forge-');
  const aDir = path.join(base, 'a');
  const a = await startAuthority(aDir);
  t.after(() => a.stop());
  const anchor = a.anchor;

  // 1) 攻击者用自己的钥自签一整套设备表来充当 A
  const attacker = generateSigningKeyPair('attacker-1');
  const fake1 = await fakeServer(() => sealMessage({
    type: 'identified',
    devices: [{ key_id: attacker.key_id, public_key: attacker.public_key, status: 'active', valid_from: Date.now() - 1000, valid_until: null }],
    auth_epoch: 0, instance: 'ins_A',
  }, attacker));
  t.after(() => fake1.close());
  const bDir1 = path.join(base, 'b1');
  const b1 = await startReplica(bDir1, fake1.port, { anchor });
  await sleep(80);
  let st = (await b1.send({ cmd: 'status' })).status;
  assert.deepEqual(st.peerDevices, [], '冒充设备不得进入 peerDevices');
  assert.equal(st.lastError?.code, 'trust_anchor_mismatch', JSON.stringify(st.lastError));
  await b1.stop();

  // 2) 抓 A 的真实 identified，改一个设备字段但保留旧签名 → 验签失败
  const { msg: realIdentified } = await rawHello(a.port, 'ins_B');
  assert.equal(realIdentified.type, 'identified');
  const tampered = structuredClone(realIdentified);
  tampered.devices[0].public_key = attacker.public_key;
  const fake2 = await fakeServer(() => tampered);
  t.after(() => fake2.close());
  const bDir2 = path.join(base, 'b2');
  const b2 = await startReplica(bDir2, fake2.port, { anchor });
  await sleep(80);
  st = (await b2.send({ cmd: 'status' })).status;
  assert.deepEqual(st.peerDevices, [], '被篡改的设备表不得进入 peerDevices');
  assert.equal(st.lastError?.code, 'bad_signature', JSON.stringify(st.lastError));
  await b2.stop();
});

test('P2 重放旧 identified：B 已见过轮换后的设备表，再收到旧表必须按回滚拒绝', async (t) => {
  const p = await startPair('g3-id-replay-');
  t.after(() => p.cleanup());
  const oldIdentified = (await rawHello(p.a.port, 'ins_B')).msg;
  assert.equal(oldIdentified.type, 'identified');
  assert.equal(oldIdentified.devices.length, 1);

  // 抓完之后轮换。上面的探针连接会顶掉 A 的活动连接槽，这里让 B 重连一次，
  // 重新走 identified，拿到轮换后的设备表：kA-1 retired + kA-2 active
  const rot = await p.a.send({ cmd: 'rotate_signing', windowMs: 5000 });
  assert.equal(rot.ok, true, JSON.stringify(rot));
  await p.b.stop();
  p.b = await startReplica(p.bDir, p.port);
  await sleep(150);
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.peerDevices.some((d) => d.key_id === 'kA-2' && d.status === 'active'), true, JSON.stringify(sb.peerDevices));

  const raw = await p.a.send({ cmd: 'send_raw', msg: oldIdentified });
  assert.equal(raw.ok, true, JSON.stringify(raw));
  await sleep(120);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastError?.code, 'devices_rollback', JSON.stringify(sb.lastError));
  assert.equal(sb.peerDevices.some((d) => d.key_id === 'kA-2'), true, '旧表重放后新钥不得消失');
  assert.equal(sb.peerDevices.find((d) => d.key_id === 'kA-1')?.status, 'retired');
});

test('P2 撤销对端：撤销后 B 不能提交；再登记同一公钥仍保持 revoked；A 重启后撤销仍有效', async (t) => {
  const p = await startPair('g3-id-revoke-');
  t.after(() => p.cleanup());
  const bKeys = JSON.parse(fs.readFileSync(path.join(p.bDir, 'keys.json'), 'utf8'));
  const rev = await p.a.send({ cmd: 'revoke_peer', key_id: bKeys.sig.key_id });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(rev.peer.status, 'revoked');

  const op = { op_id: 'after-revoke', kind: 'raw_event', id: 'rv-1', op: 'create', payload: { content: { text: 'x' }, actor: { kind: 'user', id: 'p_owner' }, event_time: '2026-12-14T10:00:00+08:00' } };
  const r1 = await p.b.send({ cmd: 'propose', op, grant_id: 'G1', grant_epoch: 1, auth_epoch: 0 });
  assert.equal(r1.propose?.ok, false, JSON.stringify(r1));
  assert.equal(r1.propose?.code, 'key_revoked', JSON.stringify(r1));
  assert.equal((await p.a.send({ cmd: 'get', kind: 'raw_event', id: 'rv-1' })).record, null);

  const re = await p.a.send({ cmd: 'pair_peer', key_id: bKeys.sig.key_id, public_key: bKeys.sig.public_key, instance: 'ins_B' });
  assert.equal(re.ok, true, JSON.stringify(re));
  assert.equal(re.peer.status, 'revoked', '重新登记同一公钥不得复活成 active');
  const r2 = await p.b.send({ cmd: 'propose', op: { ...op, op_id: 'after-revoke-2' }, grant_id: 'G1', grant_epoch: 1, auth_epoch: 0 });
  assert.equal(r2.propose?.ok, false, JSON.stringify(r2));

  // A 重启后撤销仍在；B 重连（旧连接已断）后再试提案仍被拒
  await p.b.stop();
  await p.a.stop();
  p.a = await restartAuthority(p.aDir, p.port);
  const st = (await p.a.send({ cmd: 'status' })).status;
  const peer = st.peers.find((x) => x.key_id === bKeys.sig.key_id);
  assert.equal(peer?.status, 'revoked', JSON.stringify(st.peers));
  p.b = await startReplica(p.bDir, p.port);
  const r3 = await p.b.send({ cmd: 'propose', op: { ...op, op_id: 'after-revoke-3' }, grant_id: 'G1', grant_epoch: 1, auth_epoch: 0 });
  assert.notEqual(r3.propose?.ok, true, JSON.stringify(r3));
  assert.notEqual(r3.ok, true, JSON.stringify(r3));
  assert.equal((await p.a.send({ cmd: 'get', kind: 'raw_event', id: 'rv-1' })).record, null, '撤销后重连的提案不得落账');
});

test('P2 轮换后新副本：只持旧锚也能沿证书链验证新钥，配对后正常同步', async (t) => {
  const base = makeTempDir('g3-id-rotate-');
  const aDir = path.join(base, 'a');
  const a = await startAuthority(aDir);
  t.after(() => a.stop());
  const anchor = a.anchor;
  const rot = await a.send({ cmd: 'rotate_signing', windowMs: 60 });
  assert.equal(rot.active_key_id, 'kA-2');
  await sleep(100);

  const bDir = path.join(base, 'b');
  const b = await startReplica(bDir, a.port); // anchors 里仍是 kA-1 这一份锚
  t.after(() => b.stop());
  let sb = (await b.send({ cmd: 'status' })).status;
  assert.equal(sb.peerDevices.find((d) => d.key_id === 'kA-2')?.status, 'active', JSON.stringify(sb.peerDevices));
  assert.equal(sb.peerDevices.find((d) => d.key_id === 'kA-1')?.status, 'retired');
  assert.equal(sb.peerDevices.find((d) => d.key_id === 'kA-2')?.certificate?.from_key_id, 'kA-1');

  const bKeys = JSON.parse(fs.readFileSync(path.join(bDir, 'keys.json'), 'utf8'));
  const paired = await a.send({ cmd: 'pair_peer', key_id: bKeys.sig.key_id, public_key: bKeys.sig.public_key, instance: 'ins_B' });
  assert.equal(paired.ok, true, JSON.stringify(paired));
  await commitRaw(a, 'ev-after-rot', 'x');
  const s = await a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(s.ok, true, JSON.stringify(s));
  const r = await b.send({ cmd: 'read', kind: 'raw_event', id: 'ev-after-rot' });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('P2 重新绑定：已有 trust.json 的副本被换锚启动 → trust_anchor_mismatch，原锚不变', async (t) => {
  const p = await startPair('g3-id-rebind-');
  t.after(() => p.cleanup());
  const trustFile = path.join(p.bDir, 'trust.json');
  const goodTrust = fs.readFileSync(trustFile, 'utf8');
  await p.b.stop();

  const otherBase = makeTempDir('g3-id-other-');
  const other = await startAuthority(otherBase);
  t.after(() => other.stop());
  assert.notEqual(other.anchor.public_key, p.trustAnchor.public_key);

  const inputFile = path.join(p.bDir, 'trust-other.json');
  fs.writeFileSync(inputFile, JSON.stringify(other.anchor));
  const failed = new WorkerProc({
    role: 'replica', dir: p.bDir, instance: 'ins_B', peerPort: other.port,
    extra: ['--trust-file', inputFile],
  });
  const info = await failed.waitExit(5000);
  assert.notEqual(info.code, 0, JSON.stringify(info));
  assert.match(failed.stderr, /trust_anchor_mismatch/, failed.stderr);
  assert.equal(fs.readFileSync(trustFile, 'utf8'), goodTrust, '原 trust.json 不得被覆盖');

  // 用原锚启动仍正常
  p.b = await startReplica(p.bDir, p.port);
  const st = await p.b.send({ cmd: 'status' });
  assert.equal(st.ok, true, JSON.stringify(st));
});
