// 第四轮：单写接收端与发送端（A01、A02、A04、A06、A07）
//
// 四个编号分开（契约 §4）：
//   owner 提交序（auth_epoch/auth_epoch 水位）—— 由权威实例推进；
//   对象版本（rev）—— 同一对象的新旧比较；
//   流序号（seq）—— 断点续传的定位，不表示业务完成；
//   ACK —— 连续且已持久处理的最高 seq，只认这个前缀。
// 第三轮把“见过的最大 rev”当 ACK 用，于是冲突被跳过也报 3；本轮禁止。
import { verifyBatch, verifyWireRecord, makeAck, WireError } from './wire.mjs';
import { canonicalValue, sha256Hex } from './hash.mjs';

export const SYNC_KINDS = new Set([
  'raw_event', 'claim', 'episode', 'authorization', 'retraction', 'task',
  'external_action', 'identity', 'relation', 'persona_delta', 'stance',
]);

export function keyOf(w) {
  return `${w.kind}\u0000${w.id}`;
}

// ---------- 发送端 ----------
// 只发 seq 连续；保留每个 seq 的原批，重发按 seq 取回原批，不重新打包改变内容。
export class Sender {
  constructor({ stream, instance, incarnation = 1 }) {
    this.stream = stream;
    this.instance = instance;
    this.incarnation = incarnation;
    this.seq = 0;
    this.outbox = new Map();
  }

  send(batch) {
    if (batch.seq !== this.seq + 1) throw new WireError('seq_out_of_order', `期望 ${this.seq + 1}，收到 ${batch.seq}`);
    verifyBatch(batch);
    this.seq = batch.seq;
    this.outbox.set(batch.seq, batch);
    return batch;
  }

  resend(seq) {
    const b = this.outbox.get(seq);
    if (!b) throw new WireError('unknown_seq', String(seq));
    return b;
  }

  // 进程重启：空 outbox 不允许用同一 incarnation 从 1 重发，否则会被当成重复。
  restart({ incarnation, seq }) {
    if (incarnation <= this.incarnation) throw new WireError('incarnation_not_advanced', `${incarnation}`);
    if (!Number.isSafeInteger(seq) || seq < this.seq) throw new WireError('seq_regressed', `${seq}`);
    this.incarnation = incarnation;
    this.seq = seq;
    this.outbox = new Map();
  }
}

// 撤回意图提交即禁读，且禁读只增不减：撤回记录无论处于 pending/revoking/failed/withdrawn/
// destroying/destroyed/superseded 任何一种状态，都不得让目标重新可读。重复撤回、重试、完成
// 或旧版本重放（目标 rev 向后）都命中同一条规则。
export function retractionBlocks(records, kind, id) {
  for (const rec of records) {
    if (!rec || rec.kind !== 'retraction') continue;
    const target = rec.payload?.target;
    if (target && target.kind === kind && target.id === id) return true;
  }
  return false;
}

// 授权代次不随撤回正文而变化。另比对禁读目标集合，避免清理进度影响结果。
export function retractionDigest(records) {
  const targets = new Set();
  for (const rec of records) {
    if (rec.kind !== 'retraction') continue;
    const t = rec.payload.target;
    targets.add(canonicalValue([t.kind, t.id]));
  }
  return sha256Hex(canonicalValue([...targets].sort()));
}

// ---------- 接收端 ----------
export class Receiver {
  constructor({ instance }) {
    this.instance = instance;
    this.lastAppliedSeq = 0;
    this.applied = new Map(); // seq -> batch_hash
    this.records = new Map(); // key -> wire record
    this.authEpoch = 0;
    this.conflicts = [];
    this.stopped = false;
  }

  #conflict(kind, detail) {
    this.conflicts.push({ kind, detail, at: this.lastAppliedSeq });
  }

  #applyRecord(w) {
    const key = keyOf(w);
    const cur = this.records.get(key);
    if (cur) {
      if (w.rev < cur.rev) return { status: 'stale' };
      if (w.rev === cur.rev) {
        if (w.hash === cur.hash) return { status: 'duplicate' };
        return { status: 'conflict', code: 'same-rev-different-content' };
      }
    }
    if (w.kind === 'authorization' && cur) {
      if (w.grant_epoch < cur.grant_epoch) return { status: 'conflict', code: 'stale-grant-epoch' };
      if (w.grant_epoch === cur.grant_epoch && w.state !== cur.state) {
        return { status: 'conflict', code: 'same-epoch-different-state' };
      }
    }
    this.records.set(key, w);
    if (w.kind === 'identity' && Number.isSafeInteger(w.auth_epoch)) {
      if (w.auth_epoch > this.authEpoch) this.authEpoch = w.auth_epoch;
    }
    return { status: 'applied' };
  }

  // 返回 ACK。语义：
  //   applied   —— 本批已持久处理，连续前缀推进到 seq
  //   duplicate —— 同 seq 同摘要，只回原确认，不产生业务效果
  //   conflict  —— 同 seq 不同摘要，或批内含治理冲突；停在批前，lastAppliedSeq 不前进
  //   gap       —— 序号跳号；停在批前
  receive(batch) {
    verifyBatch(batch);
    if (batch.seq <= this.lastAppliedSeq) {
      const h = this.applied.get(batch.seq);
      if (h === batch.batch_hash) {
        return makeAck({ stream: batch.stream, to_instance: this.instance, seq: batch.seq, batch_hash: batch.batch_hash, status: 'duplicate', detail: String(this.lastAppliedSeq) });
      }
      this.#conflict('seq-replay-different-content', `seq=${batch.seq}`);
      return makeAck({ stream: batch.stream, to_instance: this.instance, seq: batch.seq, batch_hash: batch.batch_hash, status: 'conflict', detail: 'seq-replay-different-content' });
    }
    if (batch.seq !== this.lastAppliedSeq + 1) {
      return makeAck({ stream: batch.stream, to_instance: this.instance, seq: batch.seq, batch_hash: batch.batch_hash, status: 'gap', detail: String(this.lastAppliedSeq) });
    }
    if (this.stopped) {
      return makeAck({ stream: batch.stream, to_instance: this.instance, seq: batch.seq, batch_hash: batch.batch_hash, status: 'conflict', detail: 'governance-conflict-unresolved' });
    }
    // 整批先试算：批内任一条冲突，整批不落，停在批前（C07 的首选行为）。
    const staged = new Map(this.records);
    const stagedEpoch = this.authEpoch;
    const results = [];
    for (const w of batch.records) {
      const key = keyOf(w);
      const cur = staged.get(key);
      const r = (() => {
        if (cur) {
          if (w.rev < cur.rev) return { status: 'stale' };
          if (w.rev === cur.rev && w.hash === cur.hash) return { status: 'duplicate' };
          if (w.rev === cur.rev) return { status: 'conflict', code: 'same-rev-different-content' };
        }
        if (w.kind === 'authorization' && cur) {
          if (w.grant_epoch < cur.grant_epoch) return { status: 'conflict', code: 'stale-grant-epoch' };
          if (w.grant_epoch === cur.grant_epoch && w.state !== cur.state) {
            return { status: 'conflict', code: 'same-epoch-different-state' };
          }
        }
        return { status: 'applied' };
      })();
      if (r.status === 'conflict') {
        this.#conflict(r.code, `${w.kind} ${w.id} rev=${w.rev}`);
        return makeAck({ stream: batch.stream, to_instance: this.instance, seq: batch.seq, batch_hash: batch.batch_hash, status: 'conflict', detail: r.code });
      }
      if (r.status === 'applied') staged.set(key, w);
      results.push(r.status);
    }
    // 治理水位：只由 identity 记录推进；批声明的水位低于本地视为陈旧，不报成功。
    this.records = staged;
    this.authEpoch = stagedEpoch;
    for (const w of batch.records) {
      const ae = w.payload?.auth_epoch;
      if (w.kind === 'identity' && Number.isSafeInteger(ae) && ae > this.authEpoch) {
        this.authEpoch = ae;
      }
    }
    this.lastAppliedSeq = batch.seq;
    this.applied.set(batch.seq, batch.batch_hash);
    return makeAck({ stream: batch.stream, to_instance: this.instance, seq: batch.seq, batch_hash: batch.batch_hash, status: 'applied', detail: results.join(',') });
  }

  // 冲突后裁决：显式放行某个 seq，才允许越过（需要人/治理决定，不能自动）。
  resolveConflict(seq, { allow = false } = {}) {
    if (!allow) throw new WireError('resolution_required', '需要显式裁决');
    this.conflicts = this.conflicts.filter((c) => c.at < seq);
    this.stopped = false;
  }

  // 持久化快照：接收进度、已应用摘要、记录、冲突都要落盘，重启可恢复。
  snapshot() {
    return {
      instance: this.instance,
      lastAppliedSeq: this.lastAppliedSeq,
      applied: [...this.applied.entries()],
      records: [...this.records.values()],
      authEpoch: this.authEpoch,
      conflicts: this.conflicts,
      stopped: this.stopped,
    };
  }

  static fromSnapshot(s) {
    const r = new Receiver({ instance: s.instance });
    r.lastAppliedSeq = s.lastAppliedSeq;
    r.applied = new Map(s.applied);
    r.records = new Map(s.records.map((w) => [keyOf(w), w]));
    r.authEpoch = s.authEpoch;
    r.conflicts = s.conflicts;
    r.stopped = s.stopped;
    return r;
  }

  // 读路径：授权检查与撤回检查都在这里，不在别处。
  readable(kind, id) {
    const w = this.records.get(`${kind}\u0000${id}`);
    if (!w || w.deleted) return false;
    if (w.kind === 'retraction') return false; // 撤回意图本身不能当正文读
    // 撤回意图提交即禁读（不是等密钥清理完成）；状态只增不减，任何状态都不解除禁读。
    if (retractionBlocks(this.records.values(), kind, id)) return false;
    return true;
  }

  // 写路径的授权判定：owner 水位、grant 版本、状态三者都按严格相等/大于比较。
  canWrite(authEpoch, { grant_id, grant_epoch } = {}) {
    if (!Number.isSafeInteger(authEpoch)) return { ok: false, reason: 'missing_epoch' };
    if (authEpoch < this.authEpoch) return { ok: false, reason: 'stale-auth-epoch' };
    if (authEpoch > this.authEpoch) return { ok: false, reason: 'forged-auth-epoch' };
    if (grant_id) {
      const g = this.records.get(`authorization\u0000${grant_id}`);
      if (!g) return { ok: false, reason: 'unknown-grant' };
      if (!Number.isSafeInteger(grant_epoch)) return { ok: false, reason: 'missing-grant-epoch' };
      if (grant_epoch < g.grant_epoch) return { ok: false, reason: 'stale-grant-epoch' };
      if (grant_epoch > g.grant_epoch) return { ok: false, reason: 'forged-grant-epoch' };
      if (g.state !== 'active') return { ok: false, reason: `grant-${g.state}` };
    }
    return { ok: true };
  }
}
