// G3 实验层：权威实例（A）——单写账本 + 本地持久化 + 同步发送端 + 密钥轮换 + 外部动作
//
// 角色（见 ../protocol.md）：
//   - 唯一写者：分配提交序号 seq、对象版本 rev；
//   - 同步：把提交日志编成批（batch），用身份密钥签名后经 TCP 发给副本（B），收到签名 ack 才推进 outbox；
//   - 密钥：身份签名密钥（ed25519，可轮换，旧钥留验证窗口）与数据密钥（AES-256-GCM，可轮换/销毁）；
//   - 外部动作：external_action 记录走账本事务，执行走独立假工具（假工具自带幂等计数文件）。
//
// 只用于实验，不接生产。所有状态落在各自数据目录，重启从日志/快照恢复。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalValue } from '../../protocol-tests/v4/hash.mjs';
import { toWire, makeBatch, verifyBatch, makeAck, verifyAck } from '../../protocol-tests/v4/wire.mjs';
import { canTransition } from '../../protocol-tests/v4/lifecycle.mjs';
import { retractionBlocks } from '../../protocol-tests/v4/cursor.mjs';
import {
  generateSigningKeyPair, generateDataKey, sealMessage, openMessage, DataKeyRing,
  verifyKeyPairMatch, makeKeyRotationCertificate,
} from './keys.mjs';
import {
  ensureDir, writeJsonSnapshot, readJsonSnapshot, appendLog, readChainLog, makeLogEntry, sha256Hex,
} from './durable.mjs';

export class Conflict extends Error {
  constructor(code, detail = {}) {
    super(`${code}: ${JSON.stringify(detail)}`);
    this.code = code;
    this.detail = detail;
  }
}

const k = (kind, id) => `${kind}\u0000${id}`;

const INITIAL_STATE = {
  claim: 'active', episode: 'active', identity: 'active',
  authorization: 'pending', retraction: 'pending', task: 'open',
  external_action: 'proposed',
};

// external_action 的迁移（lifecycle.mjs 的 EDGES 未收录，这里显式列出；与 wire STATES 枚举一致）
const EXTERNAL_EDGES = [
  ['proposed', 'sent'], ['proposed', 'failed'],
  ['sent', 'succeeded'], ['sent', 'failed'], ['sent', 'irreversible'],
  ['failed', 'sent'],
];

function externalCan(from, to) {
  return EXTERNAL_EDGES.some(([a, b]) => a === from && b === to);
}

const nowMs = () => Date.now();

export class Authority {
  constructor({ dir, owner = 'idn_owner_A', instance = 'ins_A' }) {
    this.dir = dir;
    this.owner = owner;
    this.instance = instance;
    ensureDir(dir);
    ensureDir(path.join(dir, 'keys'));
    this.keysFile = path.join(dir, 'keys', 'keys.json');
    this.ledgerFile = path.join(dir, 'ledger.jsonl');
    this.streamFile = path.join(dir, 'stream.json');

    this.seq = 0;
    this.authEpoch = 0;
    this.objects = new Map();
    this.opIds = new Map();
    this.logEntries = []; // chain entries {seq, prev, data, hash}
    this.devices = []; // [{key_id, public_key, status, valid_from, valid_until}]
    this.signing = new Map(); // key_id -> {key_id, public_key, private_key, created_at, status, valid_until}
    this.activeKeyId = null;
    this.peers = new Map(); // key_id -> {key_id, public_key}
    this.dataRing = new DataKeyRing();
    this.stream = { incarnation: 1, nextSeq: 1, builtUpTo: 0, ackedSeq: 0, pending: [] };
    this.batchArchive = new Map(); // seq -> batch（已发出过的，供测试重放/重发）
    this.received = []; // 收到的对端消息摘要（诊断）
    this.armedCrash = null;
    this.socket = null;
    this.holdAck = false; // 测试钩子：暂不处理 ack
    this.lastAckResult = null;
    this.lastConflict = null;
    this.lastPullError = null;
    this.pendingResend = null; // 显式 resend 时只接受该批哈希对应的 duplicate/applied ack

    this.#load();
  }

  // ---------- 持久化 ----------
  #load() {
    const keys = readJsonSnapshot(this.keysFile);
    if (keys.ok) {
      this.#restoreKeys(keys.value);
    } else if (keys.missing) {
      // 只有真正首次启动（没有任何已有状态文件）才允许生成新身份；
      // 曾经初始化过但 keys.json 被删，必须 fail closed，不得静默换一套身份。
      if (fs.existsSync(this.ledgerFile) || fs.existsSync(this.streamFile)) {
        throw new Error('key_store_missing: existing ledger/stream without key store');
      }
      const sk = generateSigningKeyPair('kA-1', { createdAt: nowMs() });
      sk.status = 'active';
      sk.valid_from = sk.created_at;
      sk.valid_until = null;
      this.signing.set(sk.key_id, sk);
      this.activeKeyId = sk.key_id;
      this.devices = this.#devicesFromKeys();
      this.dataRing.add(generateDataKey('dk-1', { createdAt: nowMs() }));
      this.#persistKeys();
    } else {
      // 已有 keys.json 但 JSON 损坏/校验和不符：隔离副本由 readJsonSnapshot 处理，这里拒绝启动
      throw new Error(`key_store_corrupt:${keys.error}`);
    }
    const log = readChainLog(this.ledgerFile);
    this.recoveredLog = log.recovered;
    for (const entry of log.entries) {
      this.logEntries.push(entry);
      this.#applyLogRecord(entry.data);
    }
    const st = readJsonSnapshot(this.streamFile);
    this.recoveredStream = st.ok ? null : st.error ?? null;
    if (st.ok) this.stream = { ...this.stream, ...st.value };
    this.#loadArchive();
  }

  #restoreKeys(value) {
    if (!value || typeof value !== 'object') throw new Error('key_store_invalid: not-object');
    const signing = value.signing;
    if (!Array.isArray(signing) || signing.length === 0) throw new Error('key_store_invalid: signing');
    for (const sk of signing) {
      if (!sk || typeof sk.key_id !== 'string' || !verifyKeyPairMatch(sk)) {
        throw new Error(`key_store_invalid: signing ${sk?.key_id ?? '?'}`);
      }
      this.signing.set(sk.key_id, { ...sk });
    }
    this.activeKeyId = value.activeKeyId ?? null;
    const active = this.signing.get(this.activeKeyId);
    if (!active || active.status !== 'active') throw new Error('key_store_invalid: activeKeyId');
    this.devices = Array.isArray(value.devices) ? value.devices : this.#devicesFromKeys();
    this.peers = new Map((value.peers ?? []).map((p) => [p.key_id, p]));
    const data = value.data;
    if (!data || !Array.isArray(data.keys) || data.keys.length === 0) throw new Error('key_store_invalid: data');
    for (const dk of data.keys) {
      if (!dk || typeof dk.key_id !== 'string') throw new Error('key_store_invalid: data-key');
      if (dk.status !== 'destroyed') {
        if (typeof dk.key !== 'string' || Buffer.from(dk.key, 'base64').length !== 32) {
          throw new Error(`key_store_invalid: data-key-material ${dk.key_id}`);
        }
      }
    }
    if (data.activeId && !data.keys.some((x) => x.key_id === data.activeId && x.status === 'active')) {
      throw new Error('key_store_invalid: activeDataKey');
    }
    this.dataRing = DataKeyRing.fromJSON(data);
  }

  trustAnchor() {
    const list = [...this.signing.values()].sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
    const root = list[0];
    return { key_id: root.key_id, public_key: root.public_key, instance: this.instance };
  }

  // 配对是 owner 的带外动作：只有显式登记过的对端公钥才被当作可信（防止 hello 自带公钥替换）
  approvePeer({ key_id, public_key, instance = null } = {}) {
    if (typeof key_id !== 'string' || typeof public_key !== 'string' || !key_id || !public_key) {
      throw new Conflict('bad-peer', { key_id });
    }
    const existing = this.peers.get(key_id);
    if (existing && (existing.public_key !== public_key || (existing.instance && instance && existing.instance !== instance))) {
      throw new Conflict('peer_key_mismatch', { key_id });
    }
    const status = existing?.status === 'revoked' ? 'revoked' : 'active';
    this.peers.set(key_id, { key_id, public_key, instance: instance ?? existing?.instance ?? null, status });
    this.#persistKeys();
    return { ok: true, key_id, status, instance: instance ?? existing?.instance ?? null };
  }

  revokePeer(key_id) {
    const p = this.peers.get(key_id);
    if (!p) throw new Conflict('unknown_peer', { key_id });
    this.peers.set(key_id, { ...p, status: 'revoked', revoked_at: new Date().toISOString() });
    this.#persistKeys();
    return { ok: true, key_id, status: 'revoked', revoked_at: new Date().toISOString() };
  }

  #devicesFromKeys() {
    return [...this.signing.values()].map((sk) => ({
      key_id: sk.key_id,
      public_key: sk.public_key,
      status: sk.status,
      valid_from: sk.valid_from ?? sk.created_at,
      valid_until: sk.valid_until ?? null,
      ...(sk.certificate ? { certificate: sk.certificate } : {}),
    }));
  }

  #persistKeys() {
    writeJsonSnapshot(this.keysFile, {
      signing: [...this.signing.values()],
      activeKeyId: this.activeKeyId,
      devices: this.devices,
      peers: [...this.peers.values()],
      data: this.dataRing.toJSON(),
    });
  }

  #persistStream() {
    writeJsonSnapshot(this.streamFile, this.stream);
  }

  // 归档批单独落盘：state 快照外再留一份，供副本落后时补发；缺失/损坏时按 checkpoint 重建。
  #persistArchive() {
    writeJsonSnapshot(path.join(this.dir, 'archive.json'), [...this.batchArchive.values()]);
  }

  #loadArchive() {
    const r = readJsonSnapshot(path.join(this.dir, 'archive.json'));
    if (r.ok && Array.isArray(r.value)) {
      for (const b of r.value) {
        if (b && Number.isSafeInteger(b.seq)) this.batchArchive.set(b.seq, b);
      }
    }
  }

  #applyLogRecord(rec) {
    const prev = this.objects.get(k(rec.kind, rec.id));
    this.objects.set(k(rec.kind, rec.id), structuredClone(rec));
    if (rec.op_id) this.opIds.set(rec.op_id, {
      commitment: rec.requestCommitment,
      result: { kind: rec.kind, id: rec.id, rev: rec.rev, state: rec.state, seq: rec.seq, commitment: rec.commitment },
    });
    if (rec.seq > this.seq) this.seq = rec.seq;
    // owner 级撤销水位：授权对象从非 revoked 变为 revoked 时 +1（与 grant 自身的 grant_epoch 分开）
    if (rec.kind === 'authorization' && rec.state === 'revoked' && prev?.state !== 'revoked') {
      this.authEpoch += 1;
    }
  }

  // ---------- 账本 ----------
  commitment(kind, id, rev, state, payload) {
    return sha256Hex(canonicalValue({ kind, id, rev, state: state ?? null, payload }));
  }

  get(kind, id) {
    return this.objects.get(k(kind, id));
  }

  readable(kind, id) {
    const rec = this.get(kind, id);
    if (!rec) return false;
    if (kind === 'retraction') return false;
    return !retractionBlocks(this.objects.values(), kind, id);
  }

  #validateShape(op) {
    if (!op || typeof op !== 'object') throw new Conflict('bad-op', { reason: 'not-object' });
    for (const f of ['op_id', 'kind', 'id', 'op']) {
      if (!op[f]) throw new Conflict('bad-op', { reason: `missing:${f}` });
    }
    if (op.op === 'retract') {
      if (!op.target?.kind || !op.target?.id) throw new Conflict('bad-op', { reason: 'missing:target' });
    } else if (op.op === 'state') {
      if (!op.state) throw new Conflict('bad-op', { reason: 'missing:state' });
    } else if (op.payload === undefined) {
      throw new Conflict('bad-op', { reason: 'missing:payload' });
    }
  }

  commit(op) {
    this.#validateShape(op);
    const reqCanon = {
      kind: op.kind, id: op.id, op: op.op, expected_rev: op.expected_rev ?? 0, state: op.state ?? null,
      payload: op.op === 'retract' ? { target: op.target, mode: op.mode ?? 'seal' } : op.payload ?? null,
    };
    const requestCommitment = sha256Hex(canonicalValue(reqCanon));
    const seen = this.opIds.get(op.op_id);
    if (seen) {
      if (seen.commitment === requestCommitment) return { duplicate: true, ...seen.result };
      throw new Conflict('op-id-reused', { op_id: op.op_id });
    }
    const existing = this.get(op.kind, op.id);
    let nextRev;
    let nextState;
    let nextPayload;
    if (op.op === 'create') {
      if (existing) throw new Conflict('already-exists', { kind: op.kind, id: op.id });
      nextRev = 1;
      nextState = op.state ?? INITIAL_STATE[op.kind] ?? null;
      if (op.kind === 'authorization' && nextState !== 'pending') {
        throw new Conflict('authorization-must-start-pending', { from: 'create', to: nextState });
      }
      nextPayload = structuredClone(op.payload);
    } else if (op.op === 'update') {
      if (!existing) throw new Conflict('not-found', { kind: op.kind, id: op.id });
      if (existing.rev !== op.expected_rev) throw new Conflict('stale-rev', { expected: op.expected_rev, actual: existing.rev });
      if (op.kind === 'raw_event') {
        // 原始事件正文只追加：存储保护字段（密文/密文索引）可更新，用户原话不可改写
        const keys = Object.keys(op.payload ?? {});
        if (keys.some((x) => !['body_enc', 'body_cipher'].includes(x))) {
          throw new Conflict('raw-event-immutable', { keys });
        }
      }
      if (op.kind === 'authorization') {
        if (op.payload && Object.hasOwn(op.payload, 'grant_epoch') && op.payload.grant_epoch !== existing.payload.grant_epoch) {
          throw new Conflict('grant-epoch-immutable', { from: existing.payload.grant_epoch, to: op.payload.grant_epoch });
        }
        if (op.payload && Object.hasOwn(op.payload, 'state') && op.payload.state !== existing.state) {
          throw new Conflict('state-requires-state-op', { from: existing.state, to: op.payload.state });
        }
      }
      nextRev = existing.rev + 1;
      nextState = existing.state;
      nextPayload = { ...structuredClone(existing.payload), ...structuredClone(op.payload) };
    } else if (op.op === 'state') {
      if (!existing) throw new Conflict('not-found', { kind: op.kind, id: op.id });
      if (existing.rev !== op.expected_rev) throw new Conflict('stale-rev', { expected: op.expected_rev, actual: existing.rev });
      const legal = op.kind === 'external_action'
        ? externalCan(existing.state, op.state)
        : canTransition(op.kind, existing.state, op.state);
      if (!legal) throw new Conflict('illegal-transition', { kind: op.kind, from: existing.state, to: op.state });
      nextRev = existing.rev + 1;
      nextState = op.state;
      nextPayload = structuredClone(existing.payload);
    } else if (op.op === 'retract') {
      const target = this.get(op.target.kind, op.target.id);
      if (!target) throw new Conflict('target-not-found', op.target);
      if (this.#retracted(op.target.kind, op.target.id)) throw new Conflict('already-retracted', op.target);
      nextRev = 1;
      nextState = 'pending';
      nextPayload = { mode: op.mode ?? 'seal', target: { kind: op.target.kind, id: op.target.id }, state: 'pending', intent_rev: this.seq + 1 };
    } else {
      throw new Conflict('unknown-op', { op: op.op });
    }
    if (op.kind === 'authorization') {
      if (!Number.isSafeInteger(nextPayload.grant_epoch) || nextPayload.grant_epoch < 1) {
        throw new Conflict('bad-grant-epoch', { grant_epoch: nextPayload.grant_epoch });
      }
    }
    if (op.kind === 'claim') {
      // claim 以 status 为唯一业务状态，state 与 payload.status 恒等
      nextPayload.status = nextState;
      delete nextPayload.state;
    } else if (nextState !== null && nextState !== undefined) {
      nextPayload.state = nextState;
    }
    if (op.kind === 'authorization') {
      if (op.op === 'create') {
        nextPayload.state = 'pending';
        nextPayload.grant_epoch = Number.isSafeInteger(nextPayload.grant_epoch) && nextPayload.grant_epoch >= 1 ? nextPayload.grant_epoch : 1;
      } else if (op.op === 'state') {
        // 激活、撤销、过期各推进一次 grant 版本，且只推进这一条 grant
        nextPayload.grant_epoch = (existing?.payload?.grant_epoch ?? 0) + 1;
        if (nextState === 'active') nextPayload.activated_at = new Date().toISOString();
        if (nextState === 'revoked') nextPayload.revoked_at = new Date().toISOString();
        if (nextState === 'expired') nextPayload.expired_at = new Date().toISOString();
      }
    }

    const seq = this.seq + 1;
    const rec = {
      seq,
      op_id: op.op_id,
      kind: op.kind,
      id: op.id,
      rev: nextRev,
      state: nextState,
      payload: nextPayload,
      commitment: this.commitment(op.kind, op.id, nextRev, nextState, nextPayload),
      issuer_instance: this.instance,
      requestCommitment,
    };
    const prev = this.logEntries.length ? this.logEntries[this.logEntries.length - 1].hash : 'genesis';
    const entry = makeLogEntry(seq, prev, rec);
    appendLog(this.ledgerFile, entry);
    this.logEntries.push(entry);
    this.#applyLogRecord(rec);
    const result = { kind: rec.kind, id: rec.id, rev: rec.rev, state: rec.state, seq: rec.seq, commitment: rec.commitment };
    // 授权撤销推进了 owner 水位：把水位写回 identity 记录，副本才能随同步跟上（否则副本水位停在旧值）
    if (rec.kind === 'authorization' && rec.state === 'revoked') {
      const idn = this.get('identity', this.owner);
      if (idn && (idn.payload?.auth_epoch ?? 0) < this.authEpoch) {
        try {
          this.commit({
            op_id: `auth-epoch-${this.authEpoch}`,
            kind: 'identity', id: this.owner, op: 'update', expected_rev: idn.rev,
            payload: { devices: this.devices, auth_epoch: this.authEpoch },
          });
        } catch { /* 水位传播失败不掩盖撤销本身 */ }
      }
    }
    return result;
  }

  #retracted(kind, id) {
    return retractionBlocks(this.objects.values(), kind, id);
  }

  // ---------- 密钥：签名钥轮换 ----------
  currentSigningKey() {
    return this.signing.get(this.activeKeyId);
  }

  publicDevices() {
    return this.devices.map((d) => ({ ...d }));
  }

  resolverForOwn() {
    return (keyId) => this.devices.find((d) => d.key_id === keyId) ?? null;
  }

  rotateSigningKey({ windowMs = 30 * 24 * 3600 * 1000 } = {}) {
    const t = nowMs();
    const old = this.currentSigningKey();
    old.status = 'retired';
    old.valid_until = t + windowMs;
    const n = this.signing.size + 1;
    const nk = generateSigningKeyPair(`kA-${n}`, { createdAt: t });
    nk.status = 'active';
    nk.valid_from = t;
    nk.valid_until = null;
    nk.certificate = makeKeyRotationCertificate(old, nk);
    this.signing.set(nk.key_id, nk);
    this.activeKeyId = nk.key_id;
    this.devices = this.#devicesFromKeys();
    this.#persistKeys();

    const idn = this.get('identity', this.owner);
    const op = idn
      ? { op_id: `rotate-id-${nk.key_id}`, kind: 'identity', id: this.owner, op: 'update', expected_rev: idn.rev, payload: { devices: this.devices, auth_epoch: this.authEpoch } }
      : { op_id: `init-id-${nk.key_id}`, kind: 'identity', id: this.owner, op: 'create', payload: { devices: this.devices, auth_epoch: this.authEpoch, display_name: 'owner' } };
    const rec = this.commit(op);
    // 立即向已连接的对端推一份密钥更新，旧钥（尚在验证窗口内）签名
    this.sendKeyUpdate(old);
    return { active_key_id: nk.key_id, retired_key_id: old.key_id, valid_until: old.valid_until, identity_rev: rec.rev };
  }

  #sendToPeer(obj) {
    if (!this.socket || this.socket.destroyed) return false;
    this.socket.write(`${JSON.stringify(obj)}\n`);
    return true;
  }

  sendKeyUpdate(signingKey = this.currentSigningKey()) {
    // 用对端可验证的钥签：优先上一把仍在窗口内的旧钥，其次当前钥
    const msg = sealMessage({ type: 'key_update', devices: this.devices, auth_epoch: this.authEpoch }, signingKey);
    this.#sendToPeer(msg);
    return msg;
  }

  rotateDataKey() {
    const n = this.dataRing.keys.size + 1;
    const entry = this.dataRing.rotate(`dk-${n}`, nowMs());
    this.#persistKeys();
    return { active_key_id: entry.key_id };
  }

  destroyDataKey(keyId) {
    const ok = this.dataRing.destroy(keyId);
    this.#persistKeys();
    return ok;
  }

  // 用当前数据密钥加密正文并写进记录 payload.body_enc
  sealRecord(kind, id, plaintext, { opId } = {}) {
    const rec = this.get(kind, id);
    if (!rec) throw new Conflict('not-found', { kind, id });
    const sealed = this.dataRing.seal(plaintext);
    const r = this.commit({
      op_id: opId ?? `seal-${kind}-${id}-${rec.rev + 1}`,
      kind, id, op: 'update', expected_rev: rec.rev, payload: { body_enc: sealed },
    });
    return { key_id: sealed.key_id, rev: r.rev };
  }

  openRecord(kind, id) {
    if (!this.readable(kind, id)) return { ok: false, code: 'retracted_or_missing' };
    const rec = this.get(kind, id);
    if (!rec.payload.body_enc) return { ok: false, code: 'no_body' };
    try {
      return { ok: true, text: this.dataRing.open(rec.payload.body_enc), key_id: rec.payload.body_enc.key_id };
    } catch (e) {
      return { ok: false, code: e.message.startsWith('key_destroyed') ? 'key_destroyed' : 'decrypt_failed' };
    }
  }

  // ---------- 授权（C09）----------
  // 授权记录签名：用 owner 的当前身份私钥对授权内容规范化后签名。
  grantSignedPayload(payload, grantId = payload?.grant_id ?? '') {
    const { grantee, scope, purpose, state, grant_epoch, expires_at } = payload ?? {};
    return canonicalValue({ grant_id: grantId, grantee, scope, purpose, state, grant_epoch, expires_at });
  }

  signGrantPayload(payload, grantId = payload?.grant_id ?? '') {
    const text = this.grantSignedPayload(payload, grantId);
    const sk = this.currentSigningKey();
    return { grant_sig: crypto.sign(null, Buffer.from(text, 'utf8'), crypto.createPrivateKey(sk.private_key)).toString('base64'), grant_key_id: sk.key_id };
  }

  verifyGrantSignature(payload, { now = nowMs(), grantId = payload?.grant_id ?? '' } = {}) {
    if (!payload.grant_sig || !payload.grant_key_id) return { ok: false, code: 'grant_unsigned' };
    const d = this.devices.find((x) => x.key_id === payload.grant_key_id);
    if (!d) return { ok: false, code: 'grant_unknown_key' };
    if (d.status === 'retired' && d.valid_until !== null && now > d.valid_until) return { ok: false, code: 'grant_key_expired' };
    const text = this.grantSignedPayload(payload, grantId);
    const ok = crypto.verify(null, Buffer.from(text, 'utf8'), crypto.createPublicKey(d.public_key), Buffer.from(payload.grant_sig, 'base64'));
    return ok ? { ok: true } : { ok: false, code: 'grant_bad_signature' };
  }

  #checkAuth(auth) {
    if (!auth) return { ok: true };
    const { grant_id, grant_epoch, auth_epoch } = auth;
    if (!Number.isSafeInteger(auth_epoch)) throw new Conflict('missing-auth-epoch');
    if (auth_epoch < this.authEpoch) throw new Conflict('stale-auth-epoch', { expect: this.authEpoch, got: auth_epoch });
    if (auth_epoch > this.authEpoch) throw new Conflict('forged-auth-epoch', { expect: this.authEpoch, got: auth_epoch });
    const grant = this.get('authorization', grant_id);
    if (!grant) throw new Conflict('unknown-grant', { grant_id });
    if (grant.state !== 'active') throw new Conflict('grant-not-active', { state: grant.state });
    if (!Number.isSafeInteger(grant_epoch)) throw new Conflict('missing-grant-epoch');
    if (grant_epoch < grant.payload.grant_epoch) throw new Conflict('stale-grant-epoch', { expect: grant.payload.grant_epoch, got: grant_epoch });
    if (grant_epoch > grant.payload.grant_epoch) throw new Conflict('forged-grant-epoch', { expect: grant.payload.grant_epoch, got: grant_epoch });
    if (grant.payload.expires_at && nowMs() > Date.parse(grant.payload.expires_at)) {
      throw new Conflict('grant-expired', { expires_at: grant.payload.expires_at });
    }
    const v = this.verifyGrantSignature(grant.payload, { grantId: grant.id });
    if (!v.ok) throw new Conflict(v.code);
    return { ok: true };
  }

  // 给授权记录补上 owner 签名（签名覆盖授权内容与授权 id 的规范化字节）。
  signGrant(grantId, { opId = `sign-grant-${grantId}` } = {}) {
    const rec = this.get('authorization', grantId);
    if (!rec) throw new Conflict('not-found', { kind: 'authorization', id: grantId });
    if (rec.state !== 'active') throw new Conflict('grant-not-active', { state: rec.state });
    const signed = this.signGrantPayload(rec.payload, rec.id);
    return this.commit({
      op_id: opId, kind: 'authorization', id: grantId, op: 'update', expected_rev: rec.rev,
      payload: signed,
    });
  }

  // ---------- 同步：发送端 ----------
  buildNextBatch({ ignorePending = false, perRecord = false } = {}) {
    if (!ignorePending && this.stream.pending.length > 0) {
      return { seq: this.stream.pending[0].seq, batch: this.stream.pending[0].batch, resend: true };
    }
    if (this.stream.builtUpTo >= this.seq) return null;
    const entries = this.logEntries.filter((e) => e.data.seq > this.stream.builtUpTo);
    if (entries.length === 0) return null;
    const chosen = perRecord ? entries.slice(0, 1) : entries;
    const records = chosen.map((e) => toWire({
      kind: e.data.kind, id: e.data.id, owner: this.owner, rev: e.data.rev,
      payload: structuredClone(e.data.payload), issuer_instance: e.data.issuer_instance,
    }));
    const seq = this.stream.nextSeq;
    const batch = makeBatch({
      stream: `${this.instance}->ins_B`, from_instance: this.instance, incarnation: this.stream.incarnation,
      seq, auth_epoch: this.authEpoch, records,
    });
    this.stream.nextSeq += 1;
    this.stream.builtUpTo = chosen[chosen.length - 1].data.seq;
    this.stream.pending.push({ seq, batch });
    this.batchArchive.set(seq, batch);
    this.#persistStream();
    this.#persistArchive();
    return { seq, batch, resend: false };
  }

  // 发送下一批（或重发最早的未确认批）。返回 { sent, seq?, reason? }
  sendNext({ crashPoint = null } = {}) {
    const next = this.buildNextBatch();
    if (!next) return { sent: false, reason: 'noop' };
    if (!this.socket || this.socket.destroyed) return { sent: false, reason: 'no-peer', queued: next.seq };
    const msg = sealMessage({ type: 'batch', batch: next.batch }, this.currentSigningKey());
    const frame = `${JSON.stringify(msg)}\n`;
    if (crashPoint === 'mid-send') {
      this.socket.write(frame.slice(0, Math.floor(frame.length / 2)));
      // 模拟发送过程中进程被终止（真实 SIGKILL 自己）
      process.kill(process.pid, 'SIGKILL');
    }
    if (crashPoint === 'before-send') {
      process.kill(process.pid, 'SIGKILL');
    }
    this.socket.write(frame);
    if (crashPoint === 'after-send') {
      // 批已写到 socket，但尚未收到/处理 ack：真实终止进程
      process.kill(process.pid, 'SIGKILL');
    }
    return { sent: true, seq: next.seq, resend: next.resend };
  }

  sendPreparedBatch(batch) {
    const msg = sealMessage({ type: 'batch', batch }, this.currentSigningKey());
    return { sent: this.#sendToPeer(msg), seq: batch.seq };
  }

  resendSeq(seq) {
    const p = this.stream.pending.find((x) => x.seq === seq) ?? (this.batchArchive.has(seq) ? { seq, batch: this.batchArchive.get(seq) } : null);
    if (!p) return { sent: false, reason: 'unknown-seq' };
    this.pendingResend = { seq, batch_hash: p.batch.batch_hash };
    const msg = sealMessage({ type: 'batch', batch: p.batch }, this.currentSigningKey());
    const sent = this.#sendToPeer(msg);
    return { sent, seq };
  }

  // 测试/维护用：截断旧批归档（保留最近 keep 个），模拟历史不再完整、只剩 checkpoint 可依。
  trimArchive(keep = 0) {
    const seqs = [...this.batchArchive.keys()].sort((a, b) => a - b);
    const drop = keep > 0 ? seqs.slice(0, Math.max(0, seqs.length - keep)) : seqs;
    for (const s of drop) this.batchArchive.delete(s);
    this.#persistArchive();
    return { kept: [...this.batchArchive.keys()].sort((a, b) => a - b), dropped: drop };
  }

  // 历史批已被截断、副本又落后时：从当前权威状态重建一份全量 checkpoint 批，
  // 把最新撤回/授权/过期等治理状态全部带上，续接在 B 已确认的历史进度之后。
  #buildCheckpoint(afterSeq, peerInstance) {
    const records = [...this.objects.values()]
      .sort((a, b) => `${a.kind}\u0000${a.id}`.localeCompare(`${b.kind}\u0000${b.id}`))
      .map((o) => toWire({
        kind: o.kind, id: o.id, owner: this.owner, rev: o.rev,
        payload: structuredClone(o.payload), issuer_instance: o.issuer_instance,
      }));
    const seq = afterSeq + 1;
    const batch = makeBatch({
      stream: `${this.instance}->${peerInstance}`, from_instance: this.instance, incarnation: this.stream.incarnation,
      seq, auth_epoch: this.authEpoch, records,
    });
    this.stream = {
      ...this.stream,
      pending: [{ seq, batch }],
      ackedSeq: afterSeq,
      nextSeq: seq + 1,
      builtUpTo: this.seq,
    };
    this.batchArchive.clear();
    this.batchArchive.set(seq, batch);
    this.#persistStream();
    this.#persistArchive();
    return { seq, batch };
  }

  #pullError(code, detail = null) {
    this.lastPullError = { code, detail, at: nowMs() };
    this.received.push({ kind: 'pull', ok: false, code, detail });
    return sealMessage({ type: 'error', code, detail }, this.currentSigningKey());
  }

  // pull 不再只回「发一批/没批了」：先核对副本报的实际连续进度、身份、流、代次与
  // 权威历史是否一致；落后按归档/未确认批补发，历史缺了就发 checkpoint；
  // 对方已追平且没有未确认批才承认 caught-up；进度超前或对不上就报错。
  #onPull(msg) {
    const open = openMessage(msg, this.#peerResolver());
    if (!open.ok) return this.#pullError(open.code);
    const b = open.body;
    if (b.type !== 'pull') return this.#pullError('bad-pull');
    const peer = this.peers.get(msg.key_id);
    if (!peer) return this.#pullError('unknown_key');
    const peerInst = peer.instance ?? b.sender ?? null;
    if (!peerInst) return this.#pullError('peer_instance_unknown');
    if (peer.instance && typeof b.sender !== 'string') return this.#pullError('missing_sender');
    if (peer.instance && b.sender !== peer.instance) return this.#pullError('sender_mismatch', String(peer.instance));
    const expectedStream = `${this.instance}->${peerInst}`;
    if (b.stream !== expectedStream) return this.#pullError('stream_mismatch', expectedStream);
    const after = b.after_seq;
    if (!Number.isSafeInteger(after) || after < 0) return this.#pullError('bad_after_seq');
    const maxBuilt = this.stream.nextSeq - 1;
    if (after > maxBuilt) return this.#pullError('progress_ahead', String(maxBuilt));
    if (after > 0) {
      if (b.incarnation === null || b.incarnation === undefined) return this.#pullError('missing_incarnation');
      if (b.incarnation !== this.stream.incarnation) return this.#pullError('incarnation_mismatch', String(this.stream.incarnation));
      if (typeof b.last_batch_hash !== 'string' || !b.last_batch_hash) return this.#pullError('missing_history_hash');
      const known = this.batchArchive.get(after);
      if (known && known.batch_hash !== b.last_batch_hash) return this.#pullError('history_mismatch', String(after));
    }
    if (!this.socket || this.socket.destroyed) {
      return sealMessage({ type: 'noop', reason: 'no-peer' }, this.currentSigningKey());
    }
    // 对方报的进度已经到当前最新批：先重发最早的未确认批拿 duplicate ack，清掉 pending 再说
    if (after === maxBuilt) {
      if (this.stream.pending.length > 0) {
        const sent0 = this.sendPreparedBatch(this.stream.pending[0].batch);
        if (!sent0.sent) return sealMessage({ type: 'noop', reason: 'send-failed' }, this.currentSigningKey());
        return null;
      }
      // pending 已清空但还有记录没打包：继续发下一批
      if (this.stream.builtUpTo < this.seq) {
        const r = this.sendNext();
        if (r.sent) return null;
        return sealMessage({ type: 'noop', reason: r.reason ?? 'not-sent' }, this.currentSigningKey());
      }
      if (after !== this.stream.ackedSeq) return this.#pullError('progress_not_acked', String(this.stream.ackedSeq));
      return sealMessage({ type: 'noop', reason: 'caught-up', after_seq: after, built_seq: maxBuilt, authority_seq: this.seq }, this.currentSigningKey());
    }
    const target = after + 1;
    const pendingTarget = this.stream.pending.find((p) => p.seq === target);
    const archivedTarget = this.batchArchive.get(target);
    const batch = pendingTarget?.batch ?? archivedTarget ?? this.#buildCheckpoint(after, peerInst).batch;
    const sent = this.sendPreparedBatch(batch);
    if (!sent.sent) return sealMessage({ type: 'noop', reason: 'send-failed' }, this.currentSigningKey());
    return null;
  }

  #onAckMessage(msg) {
    // ack 只认本批的实际结果：applied/duplicate 且命中 pending 才推进；archived、gap、
    // conflict、迟到或旧批号的 ack 都不算成功（旧副本追平走 pull 协议）。
    let open = openMessage(msg, this.#peerResolver());
    if (!open.ok) {
      this.lastAckResult = { ok: false, code: open.code, at: nowMs() };
      this.received.push({ kind: 'ack', ok: false, code: open.code });
      return { ok: false, code: open.code };
    }
    const ack = open.body.ack;
    try { verifyAck(ack); } catch (e) {
      this.lastAckResult = { ok: false, code: e.code ?? 'bad-ack', at: nowMs() };
      return { ok: false, code: e.code ?? 'bad-ack' };
    }
    const peer = this.peers.get(msg.key_id);
    if (peer?.instance && ack.to_instance !== peer.instance) {
      this.lastAckResult = { ok: false, code: 'ack-wrong-instance', at: nowMs() };
      this.received.push({ kind: 'ack', ok: false, code: 'ack-wrong-instance', seq: ack.seq });
      return { ok: false, code: 'ack-wrong-instance' };
    }
    if (this.holdAck) {
      this.lastAckResult = { ok: false, code: 'held', held: true, at: nowMs() };
      this.received.push({ kind: 'ack', held: true, seq: ack.seq });
      return { ok: true, held: true };
    }
    const idx = this.stream.pending.findIndex((p) => p.seq === ack.seq
      && p.batch.batch_hash === ack.batch_hash
      && p.batch.stream === ack.stream
      && p.batch.incarnation === this.stream.incarnation);
    if (idx < 0) {
      // 显式 resend 的老批：只认与请求批哈希相同、且 applied/duplicate 的 ack；其余仍旧批号一律不算成功
      const pr = this.pendingResend;
      const archived = this.batchArchive.get(ack.seq);
      if (pr && pr.seq === ack.seq && pr.batch_hash === ack.batch_hash
        && archived && archived.batch_hash === ack.batch_hash
        && (ack.status === 'applied' || ack.status === 'duplicate')) {
        this.pendingResend = null;
        this.lastAck = { seq: ack.seq, status: ack.status };
        this.lastAckResult = { ok: true, seq: ack.seq, status: ack.status, at: nowMs() };
        this.received.push({ kind: 'ack', ok: true, seq: ack.seq, status: ack.status, resend: true });
        return { ok: true, seq: ack.seq, status: ack.status };
      }
      this.lastAckResult = { ok: false, code: 'no-pending-match', seq: ack.seq, status: ack.status, at: nowMs() };
      this.lastConflict = { seq: ack.seq, status: ack.status, code: 'no-pending-match' };
      this.received.push({ kind: 'ack', ok: false, code: 'no-pending-match', seq: ack.seq, status: ack.status });
      return { ok: false, code: 'ack-mismatch', seq: ack.seq };
    }
    if (ack.status === 'applied' || ack.status === 'duplicate') {
      this.stream.pending.splice(idx, 1);
      this.stream.ackedSeq = Math.max(this.stream.ackedSeq, ack.seq);
      this.#persistStream();
      this.lastAck = { seq: ack.seq, status: ack.status };
      this.lastAckResult = { ok: true, seq: ack.seq, status: ack.status, at: nowMs() };
      this.received.push({ kind: 'ack', ok: true, seq: ack.seq, status: ack.status });
      return { ok: true, seq: ack.seq, status: ack.status };
    }
    this.lastConflict = { seq: ack.seq, status: ack.status };
    this.lastAckResult = { ok: false, code: ack.status, seq: ack.seq, at: nowMs() };
    this.received.push({ kind: 'ack', ok: false, code: ack.status, seq: ack.seq });
    return { ok: false, code: ack.status, seq: ack.seq };
  }

  #onHello(msg) {
    // hello 必须由声称的公钥自签；A 只把先前由 owner 配对登记过的公钥当作可写对端。
    // 陌生设备的 hello 可以收到一份签名的 identified（公开信息），但不会被记录为可信，后续 pull/propose/ack 一律 unknown_key。
    if (typeof msg.key_id !== 'string' || typeof msg.public_key !== 'string' || typeof msg.sig !== 'string') {
      return sealMessage({ type: 'error', code: 'unauthenticated_hello' }, this.currentSigningKey());
    }
    const open = openMessage(msg, (kid) => (kid === msg.key_id ? { public_key: msg.public_key, status: 'active' } : null));
    if (!open.ok) return sealMessage({ type: 'error', code: open.code ?? 'bad_hello' }, this.currentSigningKey());
    const instance = open.body.instance ?? null;
    const known = this.peers.get(msg.key_id);
    if (known) {
      if (known.public_key !== msg.public_key || (known.instance && instance && known.instance !== instance)) {
        this.received.push({ kind: 'hello', ok: false, code: 'peer_key_mismatch', key_id: msg.key_id });
        return sealMessage({ type: 'error', code: 'peer_key_mismatch' }, this.currentSigningKey());
      }
      if (known.status === 'revoked') {
        this.received.push({ kind: 'hello', ok: false, code: 'peer_revoked', key_id: msg.key_id });
        return sealMessage({ type: 'error', code: 'peer_revoked' }, this.currentSigningKey());
      }
    } else {
      this.received.push({ kind: 'hello', ok: false, code: 'peer_not_paired', key_id: msg.key_id });
    }
    return sealMessage({ type: 'identified', devices: this.devices, auth_epoch: this.authEpoch, instance: this.instance }, this.currentSigningKey());
  }

  #peerResolver() {
    return (keyId) => {
      const p = this.peers.get(keyId);
      return p ? { public_key: p.public_key, status: p.status ?? 'active' } : null;
    };
  }

  #onPropose(msg) {
    const open = openMessage(msg, this.#peerResolver());
    if (!open.ok) return { ok: false, code: open.code };
    const b = open.body;
    try {
      this.#checkAuth({ grant_id: b.grant_id, grant_epoch: b.grant_epoch, auth_epoch: b.auth_epoch });
      const grant = this.get('authorization', b.grant_id);
      const scope = grant?.payload.scope ?? [];
      const needKind = b.op?.kind;
      if (Array.isArray(scope) && !scope.includes(needKind) && !scope.includes('*')) {
        throw new Conflict('scope-denied', { needKind, scope });
      }
      const result = this.commit(b.op);
      return { ok: true, op_id: b.op?.op_id, result };
    } catch (e) {
      return { ok: false, op_id: b.op?.op_id, code: e.code ?? 'error', detail: e.detail ?? String(e.message) };
    }
  }

  // 处理一条已解析的入站消息；返回要回给对端的对象（或 null）
  handleInbound(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.type === 'hello') return this.#onHello(msg);
    if (msg.type === 'ack') { this.#onAckMessage(msg); return null; }
    if (msg.type === 'pull') {
      return this.#onPull(msg);
    }
    if (msg.type === 'propose') {
      const res = this.#onPropose(msg);
      return sealMessage({ type: 'propose_result', propose: res }, this.currentSigningKey());
    }
    if (msg.type === 'fetch_keys') {
      const open = openMessage(msg, this.#peerResolver());
      if (!open.ok) return sealMessage({ type: 'error', code: open.code }, this.currentSigningKey());
      this.sendKeyUpdate(this.#oldestValidKey() ?? this.currentSigningKey());
      return null;
    }
    return null;
  }

  #oldestValidKey() {
    const t = nowMs();
    const retired = [...this.signing.values()].find((sk) => sk.status === 'retired' && (sk.valid_until === null || sk.valid_until > t));
    return retired ?? null;
  }

  // ---------- 外部动作（C10）----------
  async executeExternal(id, { auth = null, tool = null, timeoutMs = 2000, delayMs = 0, fail = false, failOnce = false } = {}) {
    const rec = this.get('external_action', id);
    if (!rec) throw new Conflict('not-found', { external_action: id });
    if (rec.state !== 'proposed' && rec.state !== 'failed') {
      // 已有结果（成功/超时/不可逆）：幂等返回，不重复调用工具
      return { ok: true, cached: true, state: rec.state, id };
    }
    // 授权检查在写 sent 之前（同步段内）
    this.#checkAuth(auth);
    const attempt = (rec.payload.attempts ?? 0) + 1;
    this.commit({
      op_id: `xa-sent-${id}-${attempt}`, kind: 'external_action', id, op: 'state', expected_rev: rec.rev, state: 'sent',
    });
    const afterSent = this.get('external_action', id);
    const payload = { ...afterSent.payload, sent_at: new Date().toISOString() };
    this.commit({
      op_id: `xa-sent-at-${id}-${attempt}`, kind: 'external_action', id, op: 'update',
      expected_rev: afterSent.rev, payload: { sent_at: payload.sent_at, attempts: attempt },
    });
    let callResult;
    const callPromise = tool
      ? tool.invoke({ key: payload.idempotency_key, delayMs, fail, failOnce })
      : Promise.resolve({ ok: true, result: 'fake:ok' });
    const timed = await Promise.race([
      callPromise.then((r) => ({ kind: 'returned', r })),
      new Promise((res) => setTimeout(() => res({ kind: 'timeout' }), timeoutMs)),
    ]);
    const latest = this.get('external_action', id);
    // 完成时重新检查授权：撤销后不得把结果提交为成功
    let authRevoked = false;
    try { this.#checkAuth(auth); } catch { authRevoked = true; }
    if (timed.kind === 'timeout') {
      // 超时：无法确认是否已执行 → irreversible（不伪装取消）
      this.commit({ op_id: `xa-irr-${id}-${attempt}`, kind: 'external_action', id, op: 'state', expected_rev: latest.rev, state: 'irreversible' });
      this.commit({
        op_id: `xa-irr-reason-${id}-${attempt}`, kind: 'external_action', id, op: 'update',
        expected_rev: this.get('external_action', id).rev, payload: { irreversible_reason: 'timeout: call may have executed' },
      });
      callResult = { ok: false, code: 'timeout-recorded-irreversible' };
    } else if (!timed.r.ok) {
      this.commit({ op_id: `xa-fail-${id}-${attempt}`, kind: 'external_action', id, op: 'state', expected_rev: latest.rev, state: 'failed' });
      this.commit({
        op_id: `xa-fail-reason-${id}-${attempt}`, kind: 'external_action', id, op: 'update',
        expected_rev: this.get('external_action', id).rev, payload: { irreversible_reason: `tool_failed:${timed.r.error ?? 'unknown'}` },
      });
      callResult = { ok: false, code: `tool_failed:${timed.r.error ?? 'unknown'}` };
    } else if (authRevoked) {
      // 授权在调用期间被撤销：动作已发出不可撤回 → irreversible
      this.commit({ op_id: `xa-irr-auth-${id}-${attempt}`, kind: 'external_action', id, op: 'state', expected_rev: latest.rev, state: 'irreversible' });
      this.commit({
        op_id: `xa-irr-auth-reason-${id}-${attempt}`, kind: 'external_action', id, op: 'update',
        expected_rev: this.get('external_action', id).rev, payload: { irreversible_reason: 'auth revoked during execution; outcome may have taken effect' },
      });
      callResult = { ok: false, code: 'irreversible-auth-revoked' };
    } else {
      this.commit({ op_id: `xa-ok-${id}-${attempt}`, kind: 'external_action', id, op: 'state', expected_rev: latest.rev, state: 'succeeded' });
      this.commit({
        op_id: `xa-done-${id}-${attempt}`, kind: 'external_action', id, op: 'update',
        expected_rev: this.get('external_action', id).rev, payload: { completed_at: new Date().toISOString() },
      });
      callResult = { ok: true, state: 'succeeded', tool: timed.r };
    }
    return { ok: true, id, ...callResult, final_state: this.get('external_action', id).state };
  }

  status() {
    return {
      role: 'authority', owner: this.owner, instance: this.instance, seq: this.seq, authEpoch: this.authEpoch,
      objects: this.objects.size, active_key_id: this.activeKeyId,
      stream: { nextSeq: this.stream.nextSeq, builtUpTo: this.stream.builtUpTo, ackedSeq: this.stream.ackedSeq, pending: this.stream.pending.map((p) => p.seq) },
      peer: this.socket && !this.socket.destroyed ? 'connected' : 'none',
      keys: [...this.signing.values()].map((s) => ({ key_id: s.key_id, status: s.status, valid_until: s.valid_until })),
      peers: [...this.peers.values()].map((p) => ({ key_id: p.key_id, instance: p.instance ?? null, status: p.status ?? 'active' })),
      trust_anchor: this.trustAnchor(),
      data_keys: this.dataRing.toJSON(),
      recovered_log: this.recoveredLog, recovered_stream: this.recoveredStream,
    };
  }
}
