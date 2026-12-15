// G3 实验层：副本实例（B）——独立进程、独立数据目录、接收端 + 持久化 + 验签
//
// 职责：
//   - 连接权威实例 A，接收带签名的批（batch），验签 → verifyBatch → 应用 → 持久化 → 回签名 ack；
//   - 重启后从 inbox 链式日志重建 Receiver（快照损坏/日志不完整都有确定的处理）；
//   - 记录收到的批（去重靠 (stream, seq) 与 batch_hash），重启后同批重发只回 duplicate ack，不产生第二次业务效果；
//   - 遇到未知密钥/旧钥过期：拒绝该批并请求密钥更新，不静默接受。
//
// 只用于实验，不接生产。
import fs from 'node:fs';
import path from 'node:path';
import { canonicalValue } from '../../protocol-tests/v4/hash.mjs';
import { Receiver, keyOf, retractionDigest } from '../../protocol-tests/v4/cursor.mjs';
import { verifyBatch, makeAck } from '../../protocol-tests/v4/wire.mjs';
import {
  generateSigningKeyPair, sealMessage, openMessage, verifyKeyPairMatch, verifyDeviceChain, devicesRegressed,
} from './keys.mjs';
import {
  ensureDir, writeJsonSnapshot, readJsonSnapshot, appendLog, readChainLog, makeLogEntry,
} from './durable.mjs';

export class Replica {
  constructor({ dir, instance = 'ins_B', peerInstance = 'ins_A', trustAnchor = null, owner = null }) {
    this.owner = owner;
    this.dir = dir;
    this.instance = instance;
    this.peerInstance = peerInstance;
    ensureDir(dir);
    this.keysFile = path.join(dir, 'keys.json');
    this.stateFile = path.join(dir, 'state.json');
    this.syncFile = path.join(dir, 'sync.json');
    this.inboxFile = path.join(dir, 'inbox.jsonl');
    this.trustFile = path.join(dir, 'trust.json');
    this.trustAnchor = null;
    this.peerAuthEpoch = 0;

    this.receiver = new Receiver({ instance });
    this.inboxEntries = []; // chain log entries，data = batch
    this.sig = null;
    this.peerDevices = [];
    this.faultPoint = null;
    this.gapBuffer = new Map(); // seq -> batch（乱序到达、等待缺口补上）
    this.cache = new Map();
    this.lastError = null;
    this.syncBlocked = null; // 追不平的原因；非空时拒绝读取与新动作，直到重新追平
    this.lastPull = null;
    this.recovered = { state: null, inbox: null };
    this.#loadTrust(trustAnchor);
    this.load();
  }

  // 信任锚必须带外固定（首次配对时给），之后持久化在 trust.json；
  // 已固定过的副本再被塞进另一个锚，直接启动失败，不允许静默重新绑定。
  #loadTrust(explicitAnchor) {
    const saved = readJsonSnapshot(this.trustFile);
    let existing = null;
    if (saved.ok) existing = saved.value;
    else if (!saved.missing) throw new Error(`trust_store_corrupt:${saved.error}`);
    if (explicitAnchor) {
      const norm = {
        key_id: explicitAnchor.key_id,
        public_key: explicitAnchor.public_key,
        instance: explicitAnchor.instance ?? this.peerInstance,
      };
      if (typeof norm.key_id !== 'string' || typeof norm.public_key !== 'string' || !norm.key_id || !norm.public_key) {
        throw new Error('trust_anchor_invalid');
      }
      if (norm.instance !== this.peerInstance) throw new Error('trust_instance_mismatch');
      if (existing && (existing.key_id !== norm.key_id || existing.public_key !== norm.public_key || existing.instance !== norm.instance)) {
        throw new Error('trust_anchor_mismatch');
      }
      if (!existing) writeJsonSnapshot(this.trustFile, norm);
      this.trustAnchor = norm;
    } else if (existing) {
      this.trustAnchor = existing;
    } else {
      throw new Error('trust_anchor_required');
    }
    if (this.trustAnchor.instance !== this.peerInstance) throw new Error('trust_instance_mismatch');
  }

  load() {
    const keys = readJsonSnapshot(this.keysFile);
    if (keys.ok) {
      const sig = keys.value?.sig;
      if (!sig || typeof sig.key_id !== 'string' || typeof sig.public_key !== 'string' || !verifyKeyPairMatch(sig)) {
        throw new Error('key_store_invalid: sig');
      }
      this.sig = sig;
    } else if (keys.missing) {
      // 已有状态但没有密钥文件 = 密钥丢失，必须 fail closed；只有全新目录才生成首个设备密钥
      // （trust.json 只是锚，不算“已有状态”）
      if (fs.existsSync(this.inboxFile) || fs.existsSync(this.stateFile)) {
        throw new Error('key_store_missing: existing replica state without key store');
      }
      const pair = generateSigningKeyPair('kB-1');
      this.sig = { key_id: pair.key_id, public_key: pair.public_key, private_key: pair.private_key };
      writeJsonSnapshot(this.keysFile, { sig: this.sig });
    } else {
      throw new Error(`key_store_corrupt:${keys.error}`);
    }

    const log = readChainLog(this.inboxFile);
    this.inboxEntries = log.entries;
    this.recovered.inbox = log.recovered;

    const snap = readJsonSnapshot(this.stateFile);
    let restored = false;
    if (snap.ok) {
      const s = snap.value;
      if (s && s.lastAppliedSeq === this.inboxEntries.length && s.instance === this.instance) {
        try {
          this.receiver = Receiver.fromSnapshot(s);
          restored = true;
        } catch { restored = false; }
      }
    } else if (!snap.missing) {
      this.recovered.state = snap.error ?? 'corrupt';
    }
    if (!restored) {
      // 快照缺失/损坏/与日志不一致：从 inbox 链式日志重放重建。绝不把损坏当成空状态。
      const r = new Receiver({ instance: this.instance });
      for (const e of this.inboxEntries) r.receive(e.data);
      this.receiver = r;
    }
    try {
      const s = this.receiver.snapshot();
      if (Number.isSafeInteger(s.authEpoch) && s.authEpoch > this.peerAuthEpoch) this.peerAuthEpoch = s.authEpoch;
    } catch { /* ignore */ }
    const sync = readJsonSnapshot(this.syncFile);
    if (sync.ok && sync.value && typeof sync.value.syncBlocked === 'string') this.syncBlocked = sync.value.syncBlocked;
  }

  #persistSync() {
    writeJsonSnapshot(this.syncFile, { syncBlocked: this.syncBlocked, lastPull: this.lastPull });
  }

  markSyncBlocked(code, detail = null) {
    this.syncBlocked = code;
    this.lastPull = { ok: false, error: code, detail };
    this.#persistSync();
  }

  clearSyncBlocked(info = null) {
    this.syncBlocked = null;
    this.lastPull = { ok: true, ...(info ?? {}) };
    this.#persistSync();
  }

  // 副本自己已连续应用到的批：身份（流）、代次、哈希；无已应用批时为 null 字段。
  lastBatchInfo() {
    const seq = this.receiver.lastAppliedSeq;
    if (seq > 0) {
      const e = this.inboxEntries.find((x) => x && x.data && x.data.seq === seq);
      if (e && e.data) {
        return { stream: e.data.stream ?? null, incarnation: e.data.incarnation ?? null, last_batch_hash: e.data.batch_hash ?? null };
      }
    }
    return { stream: null, incarnation: null, last_batch_hash: null };
  }

  persist() {
    writeJsonSnapshot(this.stateFile, this.receiver.snapshot());
  }

  resolverForPeer() {
    return (keyId) => {
      const d = this.peerDevices.find((x) => x.key_id === keyId);
      if (!d) return null;
      return { public_key: d.public_key, status: d.status ?? 'active', valid_until: d.valid_until ?? null, valid_from: d.valid_from ?? null };
    };
  }

  #rejectPeer(code) {
    this.lastError = { code, at: Date.now() };
    return { type: 'error', code };
  }

  // 验设备表：必须能由固定信任锚回溯（公钥链签名），instance 对得上，epoch 不回退，已见设备不回滚。
  #acceptPeerTable({ body, signKeyId, msgType }) {
    if (!Array.isArray(body.devices)) return 'bad_devices';
    if (typeof signKeyId !== 'string') return 'unauthenticated';
    const cand = body.devices.find((d) => d && d.key_id === signKeyId);
    if (cand && (typeof cand.public_key !== 'string')) return 'bad_devices';
    const chain = verifyDeviceChain(body.devices, this.trustAnchor);
    if (!chain.ok) return chain.code ?? 'bad_devices';
    const signed = this.peerDevices.find((d) => d.key_id === signKeyId);
    if (signed && signed.public_key !== cand.public_key) return 'peer_key_mismatch';
    // identified 必须带 instance；key_update 可不带，带了就必须一致
    if (msgType === 'identified') {
      if (body.instance !== this.peerInstance) return 'instance_mismatch';
      if (this.owner && body.owner !== this.owner) return 'owner_mismatch';
    } else if (body.instance !== undefined && body.instance !== this.peerInstance) {
      return 'instance_mismatch';
    }
    const epoch = body.auth_epoch;
    if (!Number.isSafeInteger(epoch) || epoch < 0) return 'bad_auth_epoch';
    if (epoch < this.peerAuthEpoch) return 'auth_epoch_regression';
    const regressed = devicesRegressed(this.peerDevices, body.devices);
    if (regressed) return 'devices_rollback';
    this.peerDevices = structuredClone(body.devices);
    this.peerAuthEpoch = epoch;
    // P0-2：对端治理水位领先而本地还停在旧快照时，先暂停读取与新动作，追平后才解除
    if (this.peerAuthEpoch > this.receiver.authEpoch) {
      this.markSyncBlocked('governance_ahead', { peer: this.peerAuthEpoch, local: this.receiver.authEpoch });
    }
    return null;
  }

  handleMessage(rawMsg) {
    if (!rawMsg || typeof rawMsg !== 'object') return null;
    const msg = rawMsg;
    if (msg.type === 'identified') {
      // identified 必须是 A 的某个签名钥自签的，且设备表能回溯到带外固定的信任锚；
      // 失败的 identified 不会覆盖 peerDevices/peerAuthEpoch。
      if (typeof msg.key_id !== 'string' || typeof msg.sig !== 'string' || !Array.isArray(msg.devices)) {
        return this.#rejectPeer('unauthenticated_identified');
      }
      const devices = structuredClone(msg.devices);
      const candInList = devices.find((d) => d && d.key_id === msg.key_id);
      if (!candInList || typeof candInList.public_key !== 'string') return this.#rejectPeer('unknown_key');
      if (msg.public_key !== undefined && msg.public_key !== candInList.public_key) return this.#rejectPeer('peer_key_mismatch');
      const open = openMessage(msg, (kid) => (kid === msg.key_id ? {
        public_key: candInList.public_key,
        status: candInList.status ?? 'active',
        valid_until: candInList.valid_until ?? null,
        valid_from: candInList.valid_from ?? null,
      } : null));
      if (!open.ok) return this.#rejectPeer(open.code ?? 'bad_signature');
      if (open.body.type !== 'identified') return this.#rejectPeer('bad_identified');
      if (open.body.key_id !== undefined && open.body.key_id !== msg.key_id) return this.#rejectPeer('peer_key_mismatch');
      const code = this.#acceptPeerTable({ body: open.body, signKeyId: msg.key_id, msgType: 'identified' });
      if (code) return this.#rejectPeer(code);
      return { type: 'identified_ack' };
    }
    if (msg.type === 'key_update') {
      const open = openMessage(msg, this.resolverForPeer());
      if (!open.ok) {
        const need = open.code === 'unknown_key' || open.code === 'key_expired';
        return { ...this.#rejectPeer(open.code), need_keys: need };
      }
      if (open.body.type !== 'key_update') return this.#rejectPeer('bad_key_update');
      const code = this.#acceptPeerTable({ body: open.body, signKeyId: msg.key_id, msgType: 'key_update' });
      if (code) return this.#rejectPeer(code);
      return { type: 'key_update_ack' };
    }
    if (msg.type === 'batch') {
      return this.receiveBatchMessage(msg);
    }
    if (msg.type === 'propose_result' || msg.type === 'noop' || msg.type === 'error') {
      const open = openMessage(msg, this.resolverForPeer());
      if (!open.ok) { this.lastError = { code: open.code, at: Date.now() }; return { type: 'error', code: open.code }; }
      const n = open.body;
      if (n.type === 'noop' && n.reason === 'caught-up'
          && ((this.owner && n.owner !== this.owner)
            || n.after_seq !== this.receiver.lastAppliedSeq || n.built_seq !== n.after_seq
            || n.auth_epoch !== this.receiver.authEpoch
            || n.retraction_digest !== retractionDigest(this.receiver.records.values()))) {
        return this.#rejectPeer('governance_mismatch');
      }
      return { type: 'peer_notice', notice: n };
    }
    return null;
  }

  receiveBatchMessage(msg) {
    const open = openMessage(msg, this.resolverForPeer());
    if (!open.ok) {
      const need = open.code === 'unknown_key' || open.code === 'key_expired' || open.code === 'key_not_yet_valid';
      this.lastError = { code: open.code, at: Date.now() };
      return { type: 'error', code: open.code, need_keys: need };
    }
    return this.receiveBatch(open.body.batch);
  }

  // 应用一批：验签在调用方已完成。返回 { ack, msg }（msg 是签好名的 ack 消息）或 error 对象。
  receiveBatch(batch) {
    let ack;
    try {
      verifyBatch(batch);
    } catch (e) {
      return { type: 'error', code: e.code ?? 'bad_batch', detail: String(e.message) };
    }
    if (this.faultPoint === 'after_receive') {
      process.kill(process.pid, 'SIGKILL');
    }
    // 乱序缓冲区：同 seq 的批已经在等（且 hash 相同）就只回原确认
    if (batch.seq > this.receiver.lastAppliedSeq + 1) {
      ack = makeAck({ stream: batch.stream, to_instance: this.instance, seq: batch.seq, batch_hash: batch.batch_hash, status: 'gap', detail: String(this.receiver.lastAppliedSeq) });
      this.gapBuffer.set(batch.seq, batch);
      return { type: 'ack', ack, msg: sealMessage({ type: 'ack', ack }, this.sig) };
    }
    const before = this.receiver.lastAppliedSeq;
    ack = this.receiver.receive(batch);
    if (ack.status === 'applied') {
      const prev = this.inboxEntries.length ? this.inboxEntries[this.inboxEntries.length - 1].hash : 'genesis';
      const entry = makeLogEntry(this.inboxEntries.length + 1, prev, batch);
      appendLog(this.inboxFile, entry);
      this.inboxEntries.push(entry);
      this.persist();
    }
    if (this.faultPoint === 'after_apply') {
      // 已持久化应用、尚未把 ack 写回 socket（真实终止进程）
      process.kill(process.pid, 'SIGKILL');
    }
    // 若之前收到过更大的乱序批，且缺口已补上：继续连续应用
    const acks = [ack];
    let nextSeq = this.receiver.lastAppliedSeq + 1;
    while (this.gapBuffer.has(nextSeq)) {
      const b = this.gapBuffer.get(nextSeq);
      this.gapBuffer.delete(nextSeq);
      const a2 = this.receiver.receive(b);
      acks.push(a2);
      if (a2.status === 'applied') {
        const prev = this.inboxEntries.length ? this.inboxEntries[this.inboxEntries.length - 1].hash : 'genesis';
        const entry = makeLogEntry(this.inboxEntries.length + 1, prev, b);
        appendLog(this.inboxFile, entry);
        this.inboxEntries.push(entry);
        this.persist();
      }
      nextSeq = this.receiver.lastAppliedSeq + 1;
    }
    const last = acks[acks.length - 1];
    const msgs = acks.map((a) => sealMessage({ type: 'ack', ack: a }, this.sig));
    return { type: 'ack', ack: last, acks, msg: msgs[msgs.length - 1], msgs };
  }

  // 只读判定：记录存在、未撤回；正文密文不可解时返回 unrecoverable（不报成不存在）
  read(kind, id) {
    if (this.syncBlocked) return { ok: false, code: 'sync_blocked', detail: this.syncBlocked };
    const r = this.receiver.readable(kind, id);
    const w = this.receiver.records.get(`${kind}\u0000${id}`);
    if (!w) return { ok: false, code: 'not_found' };
    if (!r) return { ok: false, code: 'retracted' };
    if (w.payload && w.payload.body_enc) return { ok: false, code: 'unrecoverable_no_key' };
    return { ok: true, record: w };
  }

  snapshotState() {
    return this.receiver.snapshot();
  }

  status() {
    const s = this.receiver.snapshot();
    return {
      role: 'replica', instance: this.instance, lastAppliedSeq: s.lastAppliedSeq, records: s.records.length,
      authEpoch: s.authEpoch, conflicts: s.conflicts.length, stopped: s.stopped,
      inboxEntries: this.inboxEntries.length, recovered: this.recovered, faultPoint: this.faultPoint, lastError: this.lastError,
      syncBlocked: this.syncBlocked, lastPull: this.lastPull, lastBatch: this.lastBatchInfo(),
      key_id: this.sig.key_id, peerDevices: this.peerDevices.map((d) => ({ key_id: d.key_id, status: d.status, valid_until: d.valid_until, ...(d.certificate ? { certificate: d.certificate } : {}) })),
    };
  }
}

export { keyOf, canonicalValue };
