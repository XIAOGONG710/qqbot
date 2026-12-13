// 共享确认层（最小可运行实现，仅实验用）
// 目标：多实例可以各自提炼、各有各的解释；只有用户确认的才进共同记忆；
// 撤回是终态且会沿证据链传播；冲突不自动消解；写入有事务边界。
import { createHash } from 'node:crypto';
import { Journal } from './store.mjs';

export const STATUS = Object.freeze({
  extracted: 'extracted', // 模型独立提炼，未验证
  candidate: 'candidate', // 有原始事件支撑的候选共同记忆
  confirmed: 'confirmed', // 用户确认
  disputed: 'disputed', // 冲突未裁决
  superseded: 'superseded', // 被新版本替代
  withdrawn: 'withdrawn', // 撤回，终态
});

export class PermissionError extends Error {}
export class StateError extends Error {}

const id = (...parts) =>
  createHash('sha1').update(parts.join('\u0000')).digest('hex').slice(0, 16);

export class SharedConfirmationLayer {
  constructor({ dir, actor, clock = () => new Date().toISOString() }) {
    this.dir = dir;
    this.actor = actor;
    this.clock = clock;
    this.journal = new Journal(dir);
  }

  // ---- 写入 ----

  appendEvent({ source, text, owner = this.actor, audience = 'shared' }) {
    const at = this.clock();
    const eventId = id('event', owner, at, source, text);
    this.journal.append({
      type: 'event',
      id: eventId,
      source,
      text,
      owner,
      audience,
      at,
    });
    return eventId;
  }

  // 实例独立提炼。同事件同结论幂等。
  extract({ eventId, claim, confidence = 0.5, key }) {
    if (!this._event(eventId)) throw new StateError(`unknown event: ${eventId}`);
    const memoryId = id('extract', this.actor, eventId, claim);
    if (this._memory(memoryId)) return memoryId;
    this.journal.append({
      type: 'memory',
      op: 'extract',
      id: memoryId,
      key: key ?? eventId,
      value: claim,
      status: STATUS.extracted,
      actor: this.actor,
      confidence,
      evidence: [eventId],
      audience: 'shared',
      owner: this.actor,
      at: this.clock(),
    });
    return memoryId;
  }

  // 有证据的候选。没有证据、证据已撤回 → 拒绝。
  propose({ key, value, evidence, audience = 'shared', reason }) {
    if (!Array.isArray(evidence) || evidence.length === 0) {
      throw new StateError('candidate requires at least one evidence event');
    }
    for (const e of evidence) {
      if (!this._event(e)) throw new StateError(`evidence not found or withdrawn: ${e}`);
    }
    const memoryId = id('propose', this.actor, key, value, evidence.join(','));
    if (this._memory(memoryId)) return memoryId;
    const confirmed = this._currentConfirmed(key);
    const status = confirmed && confirmed.value !== value ? STATUS.disputed : STATUS.candidate;
    this.journal.append({
      type: 'memory',
      op: 'propose',
      id: memoryId,
      key,
      value,
      status,
      actor: this.actor,
      evidence,
      audience,
      owner: this.actor,
      conflictWith: status === STATUS.disputed ? confirmed.id : undefined,
      reason,
      at: this.clock(),
    });
    return memoryId;
  }

  // 只有用户能确认。用户确认会 supersede 同 key 的旧确认（保留历史版本）。
  confirm({ key, value, evidence = [], reason, audience = 'shared' }) {
    if (this.actor !== 'user') throw new PermissionError('only user may confirm shared memory');
    const current = this._currentConfirmed(key);
    if (current && current.status === STATUS.confirmed && current.value === value) return current.id;
    if (current && current.status === STATUS.withdrawn) {
      throw new StateError(`key withdrawn, cannot confirm: ${key}`);
    }
    const memoryId = id('confirm', this.actor, key, value, String(this._confirms(key).length));
    this.journal.append({
      type: 'memory',
      op: 'confirm',
      id: memoryId,
      key,
      value,
      status: STATUS.confirmed,
      actor: 'user',
      evidence,
      audience,
      owner: 'user',
      supersedes: current?.id,
      reason,
      at: this.clock(),
    });
    return memoryId;
  }

  withdraw({ target, reason = '' }) {
    const memory = this._memory(target);
    const event = this._event(target);
    if (!memory && !event) throw new StateError(`unknown memory or event: ${target}`);
    if (this.actor !== 'user' && memory?.actor !== this.actor) {
      throw new PermissionError('only owner or user may withdraw');
    }
    const w = id('withdraw', target, String(this._withdrawals().length));
    this.journal.append({ type: 'withdraw', id: w, target, actor: this.actor, reason, at: this.clock() });
    return w;
  }

  // ---- 读取 ----

  read({ as = this.actor, key = null, include = ['confirmed'] } = {}) {
    const { memories, withdrawn, abandoned } = this._replay();
    const withdrawnIds = new Set(withdrawn.map((w) => w.target));
    const visible = (m) =>
      m.audience === 'shared' || (m.audience === 'private' && m.owner === as);

    const tainted = [];
    const current = [];
    for (const m of memories) {
      if (withdrawnIds.has(m.id)) continue;
      if (m.status === STATUS.superseded) continue;
      // 撤回传播：证据里任何一个事件被撤回，派生记忆一起失效。
      const taintedBy = (m.evidence ?? []).filter((e) => withdrawnIds.has(e));
      if (taintedBy.length > 0) {
        tainted.push({ id: m.id, key: m.key, via: taintedBy });
        continue;
      }
      if (!visible(m)) continue;
      if (key && m.key !== key) continue;
      const visibleStatus = m.status === STATUS.disputed ? STATUS.candidate : m.status;
      if (!include.includes(visibleStatus)) continue;
      current.push(m);
    }

    // 冲突：同 key 下不同值的候选/确认并存 → 全标 disputed，不自动选一个。
    const byKey = new Map();
    for (const m of current) {
      if (m.status !== STATUS.candidate && m.status !== STATUS.confirmed) continue;
      const arr = byKey.get(m.key) ?? [];
      arr.push(m);
      byKey.set(m.key, arr);
    }
    const conflicts = [];
    for (const [k, arr] of byKey) {
      if (new Set(arr.map((m) => m.value)).size > 1) {
        conflicts.push({ key: k, ids: arr.map((m) => m.id), values: arr.map((m) => m.value) });
      }
    }
    const conflictKeys = new Set(conflicts.map((c) => c.key));
    const entries = current.map((m) => ({
      id: m.id,
      key: m.key,
      value: m.value,
      status: conflictKeys.has(m.key) ? STATUS.disputed : m.status,
      actor: m.actor,
      evidence: m.evidence ?? [],
      version: m.status === STATUS.confirmed ? this._versionOf(m.key) : undefined,
      at: m.at,
    }));

    return { entries, conflicts, tainted, abandoned };
  }

  // 便捷：共同事实视图（只含用户确认）。
  shared({ key = null } = {}) {
    return this.read({ as: 'user', key, include: [STATUS.confirmed] }).entries;
  }

  // ---- 内部重放 ----

  _replay() {
    const { committed, abandoned } = this.journal.read();
    // 先收集撤回目标，避免「先写事件、后写撤回」时事件漏过滤。
    const withdrawnTargets = new Set();
    for (const rec of committed) if (rec.type === 'withdraw') withdrawnTargets.add(rec.target);

    const events = new Map();
    const memories = [];
    const withdrawn = [];
    for (const rec of committed) {
      if (rec.type === 'event') {
        if (!withdrawnTargets.has(rec.id)) events.set(rec.id, rec);
      } else if (rec.type === 'memory') {
        memories.push(rec);
      } else if (rec.type === 'withdraw') {
        withdrawn.push(rec);
      }
    }
    const superseded = new Set(memories.map((m) => m.supersedes).filter(Boolean));
    const marked = memories.map((m) => {
      if (withdrawnTargets.has(m.id)) return { ...m, status: STATUS.withdrawn };
      if (superseded.has(m.id)) return { ...m, status: STATUS.superseded };
      return m;
    });
    return { events, memories: marked, withdrawn, abandoned };
  }

  _event(eventId) {
    const { events } = this._replay();
    return events.get(eventId);
  }

  _memory(memoryId) {
    const { memories } = this._replay();
    return memories.find((m) => m.id === memoryId);
  }

  _withdrawals() {
    return this._replay().withdrawn;
  }

  _confirms(key) {
    return this._replay().memories.filter((m) => m.key === key && m.op === 'confirm');
  }

  _currentConfirmed(key) {
    const arr = this._confirms(key);
    return arr[arr.length - 1];
  }

  _versionOf(key) {
    return this._confirms(key).length;
  }
}
