// G3 实验层：副本实例（B）——独立进程、独立数据目录、接收端 + 持久化 + 验签
//
// 职责：
//   - 连接权威实例 A，接收带签名的批（batch），验签 → verifyBatch → 应用 → 持久化 → 回签名 ack；
//   - 重启后从 inbox 链式日志重建 Receiver（快照损坏/日志不完整都有确定的处理）；
//   - 记录收到的批（去重靠 (stream, seq) 与 batch_hash），重启后同批重发只回 duplicate ack，不产生第二次业务效果；
//   - 遇到未知密钥/旧钥过期：拒绝该批并请求密钥更新，不静默接受。
//
// 只用于实验，不接生产。
import path from 'node:path';
import { canonicalValue } from '../../protocol-tests/v4/hash.mjs';
import { Receiver, keyOf } from '../../protocol-tests/v4/cursor.mjs';
import { verifyBatch, makeAck } from '../../protocol-tests/v4/wire.mjs';
import { generateSigningKeyPair, sealMessage, openMessage } from './keys.mjs';
import {
  ensureDir, writeJsonSnapshot, readJsonSnapshot, appendLog, readChainLog, makeLogEntry,
} from './durable.mjs';

export class Replica {
  constructor({ dir, instance = 'ins_B', peerInstance = 'ins_A' }) {
    this.dir = dir;
    this.instance = instance;
    this.peerInstance = peerInstance;
    ensureDir(dir);
    this.keysFile = path.join(dir, 'keys.json');
    this.stateFile = path.join(dir, 'state.json');
    this.inboxFile = path.join(dir, 'inbox.jsonl');

    this.receiver = new Receiver({ instance });
    this.inboxEntries = []; // chain log entries，data = batch
    this.sig = null;
    this.peerDevices = [];
    this.faultPoint = null;
    this.gapBuffer = new Map(); // seq -> batch（乱序到达、等待缺口补上）
    this.cache = new Map();
    this.lastError = null;
    this.recovered = { state: null, inbox: null };
    this.load();
  }

  load() {
    const keys = readJsonSnapshot(this.keysFile);
    if (keys.ok) {
      this.sig = keys.value.sig;
    } else {
      const pair = generateSigningKeyPair('kB-1');
      this.sig = { key_id: pair.key_id, public_key: pair.public_key, private_key: pair.private_key };
      writeJsonSnapshot(this.keysFile, { sig: this.sig });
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

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.type === 'identified') {
      // 首次绑定：明文信任 A 的初始设备表（实验内信任根）
      this.peerDevices = structuredClone(msg.devices ?? []);
      this.peerAuthEpoch = msg.auth_epoch ?? 0;
      return { type: 'identified_ack' };
    }
    if (msg.type === 'key_update') {
      const open = openMessage(msg, this.resolverForPeer());
      if (!open.ok) { this.lastError = { code: open.code, at: Date.now() }; return { type: 'error', code: open.code, need_keys: open.code === 'unknown_key' || open.code === 'key_expired' }; }
      this.peerDevices = structuredClone(open.body.devices ?? []);
      this.peerAuthEpoch = open.body.auth_epoch ?? this.peerAuthEpoch;
      return { type: 'key_update_ack' };
    }
    if (msg.type === 'batch') {
      return this.receiveBatchMessage(msg);
    }
    if (msg.type === 'propose_result' || msg.type === 'noop' || msg.type === 'error') {
      const open = openMessage(msg, this.resolverForPeer());
      if (!open.ok) { this.lastError = { code: open.code, at: Date.now() }; return { type: 'error', code: open.code }; }
      return { type: 'peer_notice', notice: open.body };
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
      key_id: this.sig.key_id, peerDevices: this.peerDevices.map((d) => ({ key_id: d.key_id, status: d.status, valid_until: d.valid_until })),
    };
  }
}

export { keyOf, canonicalValue };
