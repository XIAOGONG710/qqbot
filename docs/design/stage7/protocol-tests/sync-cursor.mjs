// 同步游标参考实现（第七阶段第二轮）
//
// 解决的问题：记录按 kind 过滤后，revision 会出现「洞」（例如 episode 占用了 rev 2、4，
// 但同步只搬 raw_event / retraction / authorization）。如果拿 revision 当同步游标，
// 接收方永远等不到 rev 2，会误判为断档并无限重传。
//
// 本实现把三个数分开：
//   local_rev      每个 owner 内单调，覆盖所有 kind，允许有洞（洞由未同步的 kind 解释）
//   sync_seq       每个发送流（sender → receiver）内连续，从 1 开始，不允许有洞
//   ack_cursor     接收方已连续应用的 sync_seq + 该批次 watermark + 最后一条消息哈希
//
// 断档只按 sync_seq 判断；revision 只用于排序与幂等，不用于连续性。
//
// 另含两条权威规则：
//   - retraction 迟到仍然生效：撤回记录一旦被接收，目标记录立即不可读，与 rev 先后无关
//   - authorization 按 epoch 单调：低 epoch 的授权/撤销消息一律丢弃，高 epoch 的撤销立即生效
//
// 这不是生产实现：没有网络、没有签名、没有持久化，只把游标与幂等规则跑通。

export const SYNCED_KINDS = new Set(['raw_event', 'retraction', 'authorization']);

export function hashRecord(rec) {
  const s = JSON.stringify(rec, Object.keys(rec).sort());
  // 简化哈希：真实实现用 sha256；这里只要能比对即可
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
    this.log = []; // {kind, id, rev}
  }

  /** 本地写入：所有 kind 都推进 local_rev，但只有 SYNCED_KINDS 进同步日志 */
  write(kind, id, rev, extra = {}) {
    this.log.push({ kind, id, rev, ...extra });
    return rev;
  }

  /** 生成一批消息：只取 rev > fromRev 的可同步记录 */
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
        hash: hashRecord({ kind: r.kind, id: r.id, rev: r.rev }),
      })),
    };
  }
}

export class Receiver {
  constructor(stream) {
    this.stream = stream;
    this.ackSeq = 0;
    this.buffer = new Map(); // seq -> message
    this.applied = new Map(); // id -> rev
    this.retracted = new Set();
    this.authEpoch = 0;
    this.authRevoked = false;
    this.gaps = [];
    this.acks = [];
    this.errors = [];
  }

  /** 接收一条消息；幂等，可乱序（先缓存，等前面的序号到了再连续应用） */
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
      if (hashRecord({ kind: r.kind, id: r.id, rev: r.rev }) !== r.hash) return `hash mismatch ${r.id}`;
    }
    return null;
  }

  applyOne(msg) {
    let applied = 0;
    for (const r of msg.records) {
      if (this.applied.has(r.id)) continue; // 幂等：同 id 只应用一次
      if (r.kind === 'retraction') {
        this.retracted.add(r.target_id);
      }
      if (r.kind === 'authorization') {
        const epoch = r.epoch ?? 0;
        if (epoch < this.authEpoch) continue; // 迟到旧消息，丢弃（不推进 ack 之外的状态）
        this.authEpoch = epoch;
        this.authRevoked = r.state === 'revoked';
      }
      this.applied.set(r.id, r.rev);
      applied++;
    }
    this.ackSeq = msg.seq;
    let appliedRev = 0;
    for (const [id, rev] of this.applied) {
      if (rev > appliedRev) appliedRev = rev;
    }
    this.acks.push({
      stream: msg.stream,
      ack_seq: msg.seq,
      rev_watermark: msg.rev_watermark,
      applied_rev: appliedRev,
      hash: hashRecord(msg),
    });
    return applied;
  }

  canRead(id) {
    return this.applied.has(id) && !this.retracted.has(id);
  }

  canWrite(epoch) {
    return !this.authRevoked && epoch >= this.authEpoch;
  }
}
