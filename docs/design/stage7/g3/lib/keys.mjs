// G3 实验层：签名密钥、数据密钥与消息签名（C08 / C09）
//
// 说明：只用 Node 内置 crypto（node:crypto），零第三方依赖。
// 签名算法：ed25519（真实生成、真实签名、真实验签）。
// 数据加密：AES-256-GCM（每条正文独立 iv，key_id 绑定）。
// 这只是实验层；不接生产、不做真实跨机密钥分发。
import crypto from 'node:crypto';
import { canonicalValue } from '../../protocol-tests/v4/hash.mjs';

export function generateSigningKeyPair(keyId, { createdAt = Date.now() } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    key_id: keyId,
    public_key: publicKey.export({ type: 'spki', format: 'pem' }),
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    created_at: createdAt,
  };
}

export function signText(privateKeyPem, text) {
  const key = crypto.createPrivateKey(privateKeyPem);
  return crypto.sign(null, Buffer.from(text, 'utf8'), key).toString('base64');
}

export function verifyText(publicKeyPem, text, sigB64) {
  if (typeof sigB64 !== 'string' || sigB64.length === 0) return false;
  try {
    const key = crypto.createPublicKey(publicKeyPem);
    return crypto.verify(null, Buffer.from(text, 'utf8'), key, Buffer.from(sigB64, 'base64'));
  } catch {
    return false;
  }
}

// 签名覆盖去掉 sig 之后的整个消息（规范化字节）。
export function sealMessage(obj, keyPair) {
  const { sig: _drop, ...rest } = obj;
  const text = canonicalValue(rest);
  return { ...rest, key_id: keyPair.key_id, sig: signText(keyPair.private_key, text) };
}

// 返回 { ok, code?, body }。resolver(keyId) -> { public_key, status, valid_until, valid_from } | null
// now 由调用方注入，方便测试过期窗口。
export function openMessage(msg, resolver, now = Date.now()) {
  if (!msg || typeof msg !== 'object') return { ok: false, code: 'bad-message' };
  if (typeof msg.key_id !== 'string' || typeof msg.sig !== 'string') {
    return { ok: false, code: 'unsigned' };
  }
  const key = resolver(msg.key_id);
  if (!key) return { ok: false, code: 'unknown_key' };
  if (key.status === 'revoked') return { ok: false, code: 'key_revoked' };
  if (key.status === 'retired' && Number.isFinite(key.valid_until) && now > key.valid_until) {
    return { ok: false, code: 'key_expired' };
  }
  if (Number.isFinite(key.valid_from) && now < key.valid_from) {
    return { ok: false, code: 'key_not_yet_valid' };
  }
  const { sig: _s, key_id: _k, ...rest } = msg;
  if (!verifyText(key.public_key, canonicalValue(rest), msg.sig)) {
    return { ok: false, code: 'bad_signature' };
  }
  return { ok: true, body: rest };
}

// ---------- 数据密钥（AES-256-GCM）----------
export function generateDataKey(keyId, { createdAt = Date.now() } = {}) {
  return {
    key_id: keyId,
    key: crypto.randomBytes(32).toString('base64'),
    status: 'active',
    created_at: createdAt,
  };
}

export function encryptGCM(keyB64, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

export function decryptGCM(keyB64, sealed) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(sealed.ct, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// 数据密钥环：轮换只影响新写入；旧密文按 key_id 找旧钥；销毁的密钥不再可解。
export class DataKeyRing {
  constructor() {
    this.keys = new Map();
    this.activeId = null;
  }
  add(entry) {
    this.keys.set(entry.key_id, entry);
    if (entry.status === 'active') this.activeId = entry.key_id;
  }
  rotate(newId, createdAt = Date.now()) {
    for (const k of this.keys.values()) {
      if (k.status === 'active') k.status = 'retired';
    }
    const entry = generateDataKey(newId, { createdAt });
    this.add(entry);
    return entry;
  }
  seal(plaintext) {
    if (!this.activeId) throw new Error('no-active-data-key');
    const k = this.keys.get(this.activeId);
    return { key_id: k.key_id, ...encryptGCM(k.key, plaintext) };
  }
  open(sealed) {
    if (!sealed || typeof sealed.key_id !== 'string') throw new Error('bad-sealed');
    const k = this.keys.get(sealed.key_id);
    if (!k) throw new Error(`key_destroyed:${sealed.key_id}`);
    if (k.status === 'destroyed') throw new Error(`key_destroyed:${sealed.key_id}`);
    return decryptGCM(k.key, sealed);
  }
  destroy(keyId) {
    const k = this.keys.get(keyId);
    if (!k) return false;
    k.key = null;
    k.status = 'destroyed';
    if (this.activeId === keyId) this.activeId = null;
    return true;
  }
  toJSON() {
    return { activeId: this.activeId, keys: [...this.keys.values()] };
  }
  static fromJSON(j) {
    const r = new DataKeyRing();
    if (!j) return r;
    for (const e of j.keys ?? []) r.keys.set(e.key_id, { ...e });
    r.activeId = j.activeId ?? null;
    return r;
  }
}
