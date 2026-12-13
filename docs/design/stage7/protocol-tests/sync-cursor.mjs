// 同步游标与授权状态参考实现（第七阶段第三轮）
//
// 三件事：
//   1) 游标三层：local_rev（owner 级，允许洞）、sync_seq（流级，严格连续）、ack（ack_seq + applied_rev）
//   2) 规范哈希：kind/id/rev/target_id/epoch/state 全部纳入，篡改任一字段整条拒绝
//   3) 授权：owner 级 auth_epoch 与 grant 级 grant_epoch 分开；请求「小于拒绝、等于允许、大于拒绝」，
//      记录「高的覆盖、低的丢弃、相等但内容不同记冲突」，不静默覆盖
//
// 不是生产实现：没有网络、签名、持久化。

export const SYNCED_KINDS = new Set(['raw_event', 'retraction', 'authorization']);

const HASH_FIELDS = ['kind', 'id', 'rev', 'target_id', 'epoch', 'state'];

export function canonical(rec) {
  const out = {};
  for (const k of HASH_FIELDS) if (rec[k] !== undefined) out[k] = rec[k];
  return out;
}

export function hashRecord(rec) {
  const s = JSON.stringify(canonical(rec), Object.keys(canonical(rec)).sort());
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + ':' + s.length;
}

export class Sender {
  constructor(stream) {
    this.stream = stream;
    this.seq = 0;
    this.log = [];
  }

  write(kind, id, rev, extra = {}) {
    this.log.push({ kind, id, rev, ...extra });
    return rev;
  }

  makeBatch({ fromRev = 0, limit = 50 } = {}) {
    const pending = this.log
      .filter((r) => SYNCED_KINDS.has(r.kind) && r.rev > fromRev)
      .sort((a, b) => a.rev - b.rev)
      .slice(0, limit);
    this.seq += 1;
    const revs = pending.map((r) => r.rev);
    const watermark = this.log.length ? Math.max(...this.log.map((r) => r.rev)) : 0;
    return {
      protocol: 's7-sync/1',
      id: `sy_${this.stream}_${this.seq}`,
      stream: this.stream,
      seq: this.seq,
      rev_range: {
        from: revs.length ? Math.min(...revs) : fromRev + 1,
        to: revs.length ? Math.max(...revs) : fromRev,
      },
      rev_watermark: watermark,
      records: pending.map((r) => ({
        kind: r.kind,
        id: r.id,
        rev: r.rev,
        target_id: r.target_id,
        epoch: r.epoch,
        state: r.state,
        hash: hashRecord(r),
      })),
    };
  }
}

export class Receiver {
  constructor(stream) {
    this.stream = stream;
    this.ackSeq = 0;
    this.buffer = new Map();
    this.applied = new Map(); // id -> {rev, hash}
    this.retracted = new Set();
    this.ownerAuthEpoch = 0;
    this.grants = new Map(); // grant_id -> {state, grant_epoch}
    this.gaps = [];
    this.acks = [];
    this.errors = [];
    this.conflicts = [];
  }

  receive(msg) {
    const err = this.checkEnvelope(msg);
    if (err) {
      this.errors.push(err);
      return { applied: 0, rejected: err };
    }
    if (msg.seq <= this.ackSeq || this.buffer.has(msg.seq)) {
      return { applied: 0, duplicate: true };
    }
    if (msg.seq > this.ackSeq + 1) {
      this.buffer.set(msg.seq, msg);
      this.gaps.push({ waiting: this.ackSeq + 1, got: msg.seq });
      return { applied: 0, buffered: true, gap: this.ackSeq + 1 };
    }
    let applied = this.applyOne(msg);
    while (this.buffer.has(this.ackSeq + 1)) {
      const next = this.buffer.get(this.ackSeq + 1);
      this.buffer.delete(this.ackSeq + 1);
      applied += this.applyOne(next);
    }
    return { applied, ack: this.ackSeq };
  }

  checkEnvelope(msg) {
    if (msg.protocol !== 's7-sync/1') return 'protocol mismatch';
    if (msg.stream !== this.stream) return 'stream mismatch';
    for (const r of msg.records) {
      if (!SYNCED_KINDS.has(r.kind)) return `kind ${r.kind} not syncable`;
      if (r.rev < msg.rev_range.from || r.rev > msg.rev_range.to) return 'rev outside range';
      if (hashRecord(r) !== r.hash) return `hash mismatch ${r.id}`;
    }
    return null;
  }

  applyOne(msg) {
    let applied = 0;
    let conflicts = 0;
    for (const r of msg.records) {
      if (!this.applyRecord(r)) conflicts++;
      else applied++;
    }
    this.ackSeq = msg.seq;
    let appliedRev = 0;
    for (const v of this.applied.values()) if (v.rev > appliedRev) appliedRev = v.rev;
    this.acks.push({
      stream: msg.stream,
      ack_seq: msg.seq,
      rev_watermark: msg.rev_watermark,
      applied_rev: appliedRev,
      conflicts,
      hash: hashRecord(msg),
    });
    return applied;
  }

  /** 返回 true=应用/幂等跳过；false=冲突（不覆盖） */
  applyRecord(r) {
    const prev = this.applied.get(r.id);
    if (prev) {
      if (r.rev < prev.rev) {
        this.conflicts.push({ id: r.id, reason: 'stale-rev' });
        return false; // 迟到的旧版本
      }
      if (r.rev === prev.rev) {
        if (prev.hash !== r.hash) {
          this.conflicts.push({ id: r.id, reason: 'same-rev-different-content' });
          return false; // 同版本不同内容
        }
        return true; // 完全重复，幂等
      }
      // r.rev > prev.rev：同一条记录的新版本，继续按 kind 规则判断
    }
    if (r.kind === 'retraction') {
      this.retracted.add(r.target_id);
    }
    if (r.kind === 'authorization') {
      const incoming = { state: r.state, grant_epoch: r.epoch ?? 0 };
      const stored = this.grants.get(r.id);
      if (!stored) {
        this.grants.set(r.id, incoming);
      } else if (incoming.grant_epoch < stored.grant_epoch) {
        this.conflicts.push({ id: r.id, reason: 'stale-grant-epoch' });
        return false; // 迟到旧授权，丢弃
      } else if (incoming.grant_epoch === stored.grant_epoch) {
        if (incoming.state !== stored.state) {
          this.conflicts.push({ id: r.id, reason: 'same-epoch-different-state' });
          return false; // 同 epoch 不同内容：冲突，禁止静默覆盖
        }
      } else {
        this.grants.set(r.id, incoming);
      }
    }
    this.applied.set(r.id, { rev: r.rev, hash: r.hash });
    return true;
  }

  canRead(id) {
    return this.applied.has(id) && !this.retracted.has(id);
  }

  /**
   * 写权限：presented 必须严格等于本地已知版本。
   * 小于 → 陈旧；大于 → 伪造；等于 → 再看 grant 状态。
   */
  canWrite(grantId, presented) {
    const { owner_auth_epoch: oe, grant_epoch: ge } = presented;
    if (oe < this.ownerAuthEpoch) return { ok: false, reason: 'stale-auth-epoch' };
    if (oe > this.ownerAuthEpoch) return { ok: false, reason: 'forged-auth-epoch' };
    const g = this.grants.get(grantId);
    if (!g) return { ok: false, reason: 'no-grant' };
    if (ge < g.grant_epoch) return { ok: false, reason: 'stale-grant-epoch' };
    if (ge > g.grant_epoch) return { ok: false, reason: 'forged-grant-epoch' };
    if (g.state !== 'active') return { ok: false, reason: `grant-${g.state}` };
    return { ok: true };
  }
}
