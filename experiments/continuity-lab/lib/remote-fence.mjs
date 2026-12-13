// 跨机一致性的进程内模拟原型：租约 + fencing token。
// 只证明协议逻辑自洽，不证明真实网络、时钟漂移、分区下的行为。
import { createHash } from 'node:crypto';

const now = () => Date.now();

export class Coordinator {
  constructor() {
    this.lease = null;
    this.epoch = 0;
    this.writes = [];
  }

  acquire(node, ttlMs = 1000) {
    const at = now();
    if (this.lease && this.lease.until > at) return null;
    this.epoch += 1;
    this.lease = { node, epoch: this.epoch, until: at + ttlMs, rev: this.rev ?? 0 };
    return { ...this.lease };
  }

  renew(node, epoch, ttlMs = 1000) {
    if (!this.lease || this.lease.node !== node || this.lease.epoch !== epoch) return false;
    if (this.lease.until <= now()) return false;
    this.lease.until = now() + ttlMs;
    return true;
  }

  /** 写端提交：epoch 必须是当前持有者，rev 必须等于本地已知值。 */
  commit(node, epoch, rev, payload) {
    if (!this.lease || this.lease.node !== node || this.lease.epoch !== epoch) {
      return { ok: false, reason: 'fencing' };
    }
    if (this.lease.until <= now()) return { ok: false, reason: 'expired' };
    if (rev !== (this.rev ?? 0)) return { ok: false, reason: 'rev-conflict', expected: this.rev ?? 0 };
    this.rev = rev + 1;
    this.writes.push({ node, epoch, rev, payload, at: now() });
    return { ok: true, rev: this.rev };
  }
}

export class FencedWriter {
  constructor(coord, node) {
    this.coord = coord;
    this.node = node;
    this.epoch = 0;
    this.rev = 0;
  }

  tryAcquire(ttlMs) {
    const lease = this.coord.acquire(this.node, ttlMs);
    if (!lease) return false;
    this.epoch = lease.epoch;
    this.rev = lease.rev;
    return true;
  }

  write(payload) {
    const result = this.coord.commit(this.node, this.epoch, this.rev, payload);
    if (result.ok) this.rev = result.rev;
    return result;
  }
}

export const fingerprint = (payload) => createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
