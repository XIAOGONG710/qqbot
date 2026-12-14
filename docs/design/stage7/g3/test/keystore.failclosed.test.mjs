// 第六轮 P1：密钥/工具状态文件损坏或缺失必须 fail closed，不能静默换一套新身份
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  WorkerProc, makeTempDir, startAuthority, startReplica, startPair,
  commitRaw, restartAuthority, sleep,
} from './helpers.mjs';
import { generateSigningKeyPair } from '../lib/keys.mjs';

function corruptBackup(file) {
  const dir = path.dirname(file);
  return fs.readdirSync(dir).filter((n) => n.startsWith(path.basename(file) + '.corrupt-'));
}

test('P1 A：keys.json JSON 损坏 → 拒绝启动、不重置身份；恢复备份后可起且仍是 kA-1', async () => {
  const base = makeTempDir('g3-ks-a-');
  const aDir = path.join(base, 'a');
  const a = await startAuthority(aDir);
  await commitRaw(a, 'ev1', '一');
  await a.stop();

  const keysFile = path.join(aDir, 'keys', 'keys.json');
  const good = fs.readFileSync(keysFile, 'utf8');
  const goodObj = JSON.parse(good);
  fs.writeFileSync(keysFile, '{"signing":[broken');
  const badRaw = fs.readFileSync(keysFile, 'utf8');

  const failed = new WorkerProc({ role: 'authority', dir: aDir, instance: 'ins_A', owner: 'idn_owner_A' });
  const info = await failed.waitExit(5000);
  assert.ok(!info.timeout, 'worker 应直接退出而不是等待 ready');
  assert.notEqual(info.code, 0, `损坏密钥必须非 0 退出: ${JSON.stringify(info)}`);
  assert.match(failed.stderr, /key_store_corrupt/, failed.stderr);
  assert.equal(fs.readFileSync(keysFile, 'utf8'), badRaw, '损坏的 keys.json 不得被覆盖成新钥');
  assert.ok(corruptBackup(keysFile).length >= 1, '应保留 .corrupt- 备份');
  assert.equal(goodObj.activeKeyId, 'kA-1');

  // 恢复备份后能启动，身份仍是 kA-1，账本记录可读
  fs.writeFileSync(keysFile, good);
  const a2 = await startAuthority(aDir);
  try {
    const st = await a2.send({ cmd: 'status' });
    assert.equal(st.ok, true, JSON.stringify(st));
    assert.equal(st.status.active_key_id, 'kA-1');
    const got = await a2.send({ cmd: 'get', kind: 'raw_event', id: 'ev1' });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.record?.id, 'ev1');
    assert.equal(got.readable, true);
  } finally {
    await a2.stop();
  }
});

test('P1 A：keys.json 校验和不符（公钥被换）→ 拒绝启动且不覆盖', async () => {
  const base = makeTempDir('g3-ks-ac-');
  const aDir = path.join(base, 'a');
  const a = await startAuthority(aDir);
  await a.stop();

  const keysFile = path.join(aDir, 'keys', 'keys.json');
  const obj = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
  const other = generateSigningKeyPair('kB-9');
  obj.signing[0].public_key = other.public_key;
  const tampered = JSON.stringify(obj); // 保留旧 _checksum，校验必须失败
  fs.writeFileSync(keysFile, tampered);

  const failed = new WorkerProc({ role: 'authority', dir: aDir, instance: 'ins_A', owner: 'idn_owner_A' });
  const info = await failed.waitExit(5000);
  assert.notEqual(info.code, 0, JSON.stringify(info));
  assert.match(failed.stderr, /key_store_corrupt/, failed.stderr);
  assert.match(failed.stderr, /checksum_mismatch/, failed.stderr);
  assert.equal(fs.readFileSync(keysFile, 'utf8'), tampered, '校验和不符的密钥文件不得被改写');
});

test('P1 A：keys.json 缺失但账本还在 → key_store_missing，不生成新 keys.json', async () => {
  const base = makeTempDir('g3-ks-am-');
  const aDir = path.join(base, 'a');
  const a = await startAuthority(aDir);
  await commitRaw(a, 'ev1', '一');
  await a.stop();

  const keysFile = path.join(aDir, 'keys', 'keys.json');
  fs.rmSync(keysFile);
  const failed = new WorkerProc({ role: 'authority', dir: aDir, instance: 'ins_A', owner: 'idn_owner_A' });
  const info = await failed.waitExit(5000);
  assert.notEqual(info.code, 0, JSON.stringify(info));
  assert.match(failed.stderr, /key_store_missing/, failed.stderr);
  assert.equal(fs.existsSync(keysFile), false, '不得悄悄生成一套新身份');
});

test('P1 B：副本 keys.json 损坏 → 拒绝启动；恢复备份后重启仍能读已同步记录', async (t) => {
  const p = await startPair('g3-ks-b-');
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  const s = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(s.ok, true, JSON.stringify(s));
  await p.b.stop();

  const bKeys = path.join(p.bDir, 'keys.json');
  const good = fs.readFileSync(bKeys, 'utf8');
  fs.writeFileSync(bKeys, 'not-json');
  const badRaw = fs.readFileSync(bKeys, 'utf8');

  const failed = new WorkerProc({ role: 'replica', dir: p.bDir, instance: 'ins_B', peerPort: p.port });
  const info = await failed.waitExit(5000);
  assert.notEqual(info.code, 0, JSON.stringify(info));
  assert.match(failed.stderr, /key_store_corrupt/, failed.stderr);
  assert.equal(fs.readFileSync(bKeys, 'utf8'), badRaw, '损坏的副本密钥不得被覆盖');
  assert.ok(corruptBackup(bKeys).length >= 1);

  fs.writeFileSync(bKeys, good);
  p.b = await startReplica(p.bDir, p.port);
  const r = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.record?.id, 'ev1');
});

test('P1 B：副本 keys.json 校验和不符 → 拒绝启动；缺失但已有状态 → key_store_missing', async (t) => {
  const p = await startPair('g3-ks-bm-');
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  await p.b.stop();

  const bKeys = path.join(p.bDir, 'keys.json');
  const good = fs.readFileSync(bKeys, 'utf8');
  const obj = JSON.parse(good);
  obj.sig.public_key = generateSigningKeyPair('kB-9').public_key;
  fs.writeFileSync(bKeys, JSON.stringify(obj));

  const failed1 = new WorkerProc({ role: 'replica', dir: p.bDir, instance: 'ins_B', peerPort: p.port });
  const info1 = await failed1.waitExit(5000);
  assert.notEqual(info1.code, 0, JSON.stringify(info1));
  assert.match(failed1.stderr, /key_store_corrupt/, failed1.stderr);

  fs.rmSync(bKeys);
  const failed2 = new WorkerProc({ role: 'replica', dir: p.bDir, instance: 'ins_B', peerPort: p.port });
  const info2 = await failed2.waitExit(5000);
  assert.notEqual(info2.code, 0, JSON.stringify(info2));
  assert.match(failed2.stderr, /key_store_missing/, failed2.stderr);
  assert.equal(fs.existsSync(bKeys), false, '副本也不得悄悄生成新身份钥');

  fs.writeFileSync(bKeys, good);
  p.b = await startReplica(p.bDir, p.port);
  const r = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('P1 假工具状态损坏 → Authority 拒绝启动，不清空幂等缓存；恢复后工具状态还在', async () => {
  const base = makeTempDir('g3-ks-tool-');
  const aDir = path.join(base, 'a');
  const toolFile = path.join(base, 'tool', 'tool-state.json');
  const a = await startAuthority(aDir);
  const ca = await a.send({ cmd: 'commit_external', id: 'xa-1', idempotency_key: 'key-1' });
  assert.equal(ca.ok, true, JSON.stringify(ca));
  const ex = await a.send({ cmd: 'execute_external', id: 'xa-1', timeoutMs: 1000, delayMs: 0 });
  assert.equal(ex.ok, true, JSON.stringify(ex));
  await a.stop();
  assert.equal(fs.existsSync(toolFile), true);
  const good = fs.readFileSync(toolFile, 'utf8');

  fs.writeFileSync(toolFile, '{"calls":[');
  const badRaw = fs.readFileSync(toolFile, 'utf8');
  const failed = new WorkerProc({ role: 'authority', dir: aDir, instance: 'ins_A', owner: 'idn_owner_A' });
  const info = await failed.waitExit(5000);
  assert.notEqual(info.code, 0, JSON.stringify(info));
  assert.match(failed.stderr, /fake_tool_state_corrupt/, failed.stderr);
  assert.equal(fs.readFileSync(toolFile, 'utf8'), badRaw);

  fs.writeFileSync(toolFile, good);
  const a2 = await startAuthority(aDir);
  try {
    const ts = await a2.send({ cmd: 'tool_state' });
    assert.equal(ts.ok, true, JSON.stringify(ts));
    assert.equal(ts.tool.effects, 1);
    assert.equal(ts.tool.byKey['key-1']?.status, 'ok');
  } finally {
    await a2.stop();
  }
});

test('P1 全新目录仍可首次启动（不受 fail closed 影响）', async () => {
  const base = makeTempDir('g3-ks-new-');
  const aDir = path.join(base, 'a');
  const a = await startAuthority(aDir);
  try {
    const st = await a.send({ cmd: 'status' });
    assert.equal(st.ok, true);
    assert.equal(st.status.active_key_id, 'kA-1');
    assert.equal(st.status.trust_anchor.key_id, 'kA-1');
    const fresh = await startPair('g3-ks-new-p-');
    await fresh.cleanup();
  } finally {
    await a.stop();
  }
});
