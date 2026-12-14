// C08 单元部分：数据密钥轮换/销毁；签名/验签基本能力（真实 ed25519）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DataKeyRing, generateSigningKeyPair, sealMessage, openMessage,
} from '../lib/keys.mjs';

test('C08：数据密钥轮换后新写入用新钥，旧密文仍按 key_id 用旧钥可读', () => {
  const ring = new DataKeyRing();
  ring.add({ key_id: 'dk-1', key: Buffer.alloc(32, 7).toString('base64'), status: 'active', created_at: 1 });
  const oldSealed = ring.seal('第一条正文');
  assert.equal(oldSealed.key_id, 'dk-1');
  ring.rotate('dk-2');
  const newSealed = ring.seal('轮换后的正文');
  assert.equal(newSealed.key_id, 'dk-2');
  assert.notEqual(newSealed.key_id, oldSealed.key_id);
  assert.equal(ring.open(oldSealed), '第一条正文');
  assert.equal(ring.open(newSealed), '轮换后的正文');
});

test('C08：销毁旧钥后旧密文不可读（报 key_destroyed，不报不存在）', () => {
  const ring = new DataKeyRing();
  ring.add({ key_id: 'dk-1', key: Buffer.alloc(32, 9).toString('base64'), status: 'active', created_at: 1 });
  const sealed = ring.seal('要销毁的正文');
  ring.rotate('dk-2');
  assert.equal(ring.destroy('dk-1'), true);
  assert.throws(() => ring.open(sealed), /key_destroyed:dk-1/);
  assert.equal(ring.keys.get('dk-1').key, null);
  // 新钥不受影响
  assert.equal(ring.open(ring.seal('新正文')), '新正文');
});

test('C08：改密文一个字节，GCM 认证失败', () => {
  const ring = new DataKeyRing();
  ring.add({ key_id: 'dk-1', key: Buffer.alloc(32, 3).toString('base64'), status: 'active', created_at: 1 });
  const sealed = ring.seal('完整正文');
  const bad = { ...sealed, ct: Buffer.from(sealed.ct, 'base64').reverse().toString('base64') };
  assert.throws(() => ring.open(bad));
});

test('C09：ed25519 真实签名/验签，改消息或换钥都失败', () => {
  const a = generateSigningKeyPair('k1');
  const b = generateSigningKeyPair('k2');
  const msg = sealMessage({ type: 'batch', seq: 1, payload: 'x' }, a);
  const resolver = (id) => (id === a.key_id ? { public_key: a.public_key, status: 'active' } : { public_key: b.public_key, status: 'active' });
  assert.equal(openMessage(msg, resolver).ok, true);
  const tampered = { ...msg, payload: 'y' };
  assert.equal(openMessage(tampered, resolver).code, 'bad_signature');
  // 用 b 的私钥签同一消息、声明 k1：签名对不上
  const wrong = sealMessage({ type: 'batch', seq: 1, payload: 'x' }, b);
  const forged = { ...wrong, key_id: 'k1' };
  assert.equal(openMessage(forged, resolver).code, 'bad_signature');
  // 未知钥
  assert.equal(openMessage(msg, () => null).code, 'unknown_key');
  // 过期窗口
  const expiredResolver = (id) => (id === 'k1' ? { public_key: a.public_key, status: 'retired', valid_until: 1000 } : null);
  assert.equal(openMessage(msg, expiredResolver, 2000).code, 'key_expired');
  assert.equal(openMessage(msg, expiredResolver, 500).ok, true);
});
