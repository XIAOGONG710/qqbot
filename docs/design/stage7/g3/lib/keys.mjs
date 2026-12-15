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

// A 与 B 使用相同的规范化和验签。能否用于本次读取还要核对用途、范围与期限。
export function grantText(payload, grantId) {
  const { grantee, scope, purpose, state, grant_epoch, expires_at } = payload;
  return canonicalValue({ grant_id: grantId, grantee, scope, purpose, state, grant_epoch, expires_at });
}

export function verifyGrant(payload, grantId, devices, now = Date.now()) {
  if (!payload.grant_sig || !payload.grant_key_id) return { ok: false, code: 'grant_unsigned' };
  const d = devices.find(x => x.key_id === payload.grant_key_id);
  if (!d || !['active', 'retired'].includes(d.status)) return { ok: false, code: 'grant_unknown_key' };
  if (d.status === 'retired' && d.valid_until !== null && now > d.valid_until) {
    return { ok: false, code: 'grant_key_expired' };
  }
  return verifyText(d.public_key, grantText(payload, grantId), payload.grant_sig)
    ? { ok: true } : { ok: false, code: 'grant_bad_signature' };
}

// 磁盘密钥记录自检：私钥能签、公钥能验，防止半截/错配密钥被当成有效身份。
export function verifyKeyPairMatch(sk) {
  if (!sk || typeof sk.public_key !== 'string' || typeof sk.private_key !== 'string') return false;
  try {
    const probe = 'g3-keypair-probe';
    return verifyText(sk.public_key, probe, signText(sk.private_key, probe));
  } catch {
    return false;
  }
}

// 密钥轮换证书：旧钥对「旧→新」绑定签名，副本从固定的信任根沿证书链验证轮换后的新钥。
export function keyRotationText({ from_key_id, to_key_id, public_key, valid_from }) {
  return canonicalValue({ kind: 'key_rotation', from_key_id, to_key_id, public_key, valid_from });
}

export function makeKeyRotationCertificate(oldKey, newKey) {
  const text = keyRotationText({
    from_key_id: oldKey.key_id, to_key_id: newKey.key_id, public_key: newKey.public_key, valid_from: newKey.valid_from,
  });
  return { from_key_id: oldKey.key_id, sig: signText(oldKey.private_key, text) };
}

// 从固定信任根验证一整套设备表：根必须与 out-of-band 固定的锚一致，其余每个设备都要有一条
// 由表中父钥签名、链能一路回溯到根的轮换证书。任何自签新钥、缺失证书、断链、成环、重复 key_id 都拒绝。
export function verifyDeviceChain(devices, anchor) {
  if (!anchor || typeof anchor.key_id !== 'string' || typeof anchor.public_key !== 'string') return { ok: false, code: 'trust_anchor_required' };
  if (!Array.isArray(devices)) return { ok: false, code: 'bad_devices' };
  const byId = new Map();
  for (const d of devices) {
    if (!d || typeof d.key_id !== 'string' || typeof d.public_key !== 'string') return { ok: false, code: 'bad_device' };
    if (byId.has(d.key_id)) return { ok: false, code: 'duplicate_device' };
    byId.set(d.key_id, d);
  }
  const root = byId.get(anchor.key_id);
  if (!root) return { ok: false, code: 'trust_anchor_mismatch' };
  if (root.public_key !== anchor.public_key) return { ok: false, code: 'trust_anchor_mismatch' };
  for (const d of byId.values()) {
    if (d.key_id === anchor.key_id) continue;
    const c = d.certificate;
    if (!c || typeof c.from_key_id !== 'string' || typeof c.sig !== 'string') return { ok: false, code: 'untrusted_device' };
    const parent = byId.get(c.from_key_id);
    if (!parent) return { ok: false, code: 'untrusted_device' };
    const text = keyRotationText({
      from_key_id: c.from_key_id, to_key_id: d.key_id, public_key: d.public_key, valid_from: d.valid_from,
    });
    if (!verifyText(parent.public_key, text, c.sig)) return { ok: false, code: 'bad_certificate' };
  }
  for (const d of byId.values()) {
    let cur = d;
    let steps = 0;
    while (cur.key_id !== anchor.key_id) {
      if (!cur.certificate) return { ok: false, code: 'untrusted_device' };
      cur = byId.get(cur.certificate.from_key_id);
      steps += 1;
      if (!cur || steps > byId.size) return { ok: false, code: 'certificate_cycle' };
    }
  }
  return { ok: true };
}

// 设备表只允许前进：已见过的 key_id 不得消失、公钥不得改变、状态不得从 retired/revoked 回到 active。
// 用于拒绝「重放一份旧的已签名设备表」把副本拉回旧钥集合。
export function devicesRegressed(prev, next) {
  if (!Array.isArray(prev) || prev.length === 0) return false;
  const nextById = new Map((Array.isArray(next) ? next : []).map((d) => [d.key_id, d]));
  const rank = (s) => (s === 'revoked' ? 2 : s === 'retired' ? 1 : 0);
  for (const p of prev) {
    const n = nextById.get(p.key_id);
    if (!n) return true;
    if (n.public_key !== p.public_key) return true;
    if (rank(n.status ?? 'active') < rank(p.status ?? 'active')) return true;
  }
  return false;
}

// 签名覆盖去掉 sig 与 key_id 之后的整个消息（规范化字节）。
// key_id 由外层决定用哪把钥验签，不参与被签内容；这样调用方即使传了 key_id 也不会签验不一致。
export function sealMessage(obj, keyPair) {
  const { sig: _drop, key_id: _kid, ...rest } = obj;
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
