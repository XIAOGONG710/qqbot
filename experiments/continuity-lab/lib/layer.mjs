// 共享确认层（最小可运行实现，仅实验用）
// 目标：多实例可以各自提炼、各有各的解释；只有用户确认的才进共同记忆；
// 撤回是终态且会沿证据链传播；冲突不自动消解；写入有事务边界。
import { createHash } from 'node:crypto';
import { Journal } from './store.mjs';

export const STATUS = Object.freeze({
  extracted: 'extracted',
  candidate: 'candidate',
  confirmed: 'confirmed',
  disputed: 'disputed',
  superseded: 'superseded',
  withdrawn: 'withdrawn',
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

  // 所有写操作都在跨实例锁里做「读-改-写」，避免 TOCTOU。
  _write(fn) {
    return this.journal.mutate((append) => {
      this._assertActor();
      return fn(append);
    });
  }

  _assertActor() {
    if (this.actor === 'user') return;
    if (this._revoked().has(this.actor)) {
      throw new PermissionError(`actor revoked: ${this.actor}`);
    }
  }

  _canSee(event) {
    if (this.actor === 'user') return true;
    return event.audience === 'shared' || event.owner === this.actor;
  }

  // ---- 写入 ----

  appendEvent({ source, text, owner = this.actor, audience = 'shared' }) {
    return this._write((append) => {
      const at = this.clock();
      const eventId = id('event', owner, at, source, text);
      append({ type: 'event', id: eventId, source, text, owner, audience, at });
      return eventId;
    });
  }

  extract({ eventId, claim, confidence = 0.5, key }) {
    return this._write((append) => {
      const event = this._event(eventId);
      if (!event) throw new StateError(`unknown event: ${eventId}`);
      if (!this._canSee(event)) throw new PermissionError(`event not visible: ${eventId}`);
      const memoryId = id('extract', this.actor, eventId, claim);
      if (this._memory(memoryId)) return memoryId;
      append({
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
    });
  }

  propose({ key, value, evidence, audience = 'shared', reason }) {
    return this._write((append) => {
      if (!Array.isArray(evidence) || evidence.length === 0) {
        throw new StateError('candidate requires at least one evidence event');
      }
      for (const e of evidence) {
        const event = this._event(e);
        if (!event) throw new StateError(`evidence not found or withdrawn: ${e}`);
        if (!this._canSee(event)) throw new PermissionError(`evidence not visible: ${e}`);
      }
      if (this._withdrawnKeys().has(key)) {
        throw new StateError(`key withdrawn, cannot propose: ${key}`);
      }
      const memoryId = id('propose', this.actor, key, value, evidence.join(','));
      if (this._memory(memoryId)) return memoryId;
      const confirmed = this._currentConfirmed(key);
      const status = confirmed && confirmed.value !== value ? STATUS.disputed : STATUS.candidate;
      append({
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
    });
  }

  confirm({ key, value, evidence = [], reason, audience = 'shared' }) {
    return this._write((append) => {
      if (this.actor !== 'user') throw new PermissionError('only user may confirm shared memory');
      const current = this._currentConfirmed(key);
      if (current && current.status === STATUS.withdrawn) {
        throw new StateError(`key withdrawn, cannot confirm: ${key}`);
      }
      if (this._withdrawnKeys().has(key)) {
        throw new StateError(`key withdrawn, cannot confirm: ${key}`);
      }
      if (current && current.status === STATUS.confirmed && current.value === value) return current.id;
      const memoryId = id('confirm', this.actor, key, value, String(this._confirms(key).length));
      append({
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
    });
  }

  withdraw({ target, reason = '' }) {
    return this._write((append) => {
      const memory = this._memory(target);
      const event = this._event(target);
      if (!memory && !event) throw new StateError(`unknown memory or event: ${target}`);
      if (this.actor !== 'user' && memory?.actor !== this.actor) {
        throw new PermissionError('only owner or user may withdraw');
      }
      const w = id('withdraw', target, String(this._withdrawals().length));
      append({ type: 'withdraw', id: w, target, actor: this.actor, reason, at: this.clock() });
      return w;
    });
  }

  // ---- 任务层（最小租约，验证「同一任务不会被两个实例同时领走」）----

  claimTask({ taskId, ttlMs = 60_000 }) {
    return this._write((append) => {
      const active = this._activeClaim(taskId);
      if (active) throw new StateError(`task already claimed by ${active.actor}`);
      append({ type: 'claim', taskId, actor: this.actor, at: this.clock(), ttlMs });
      return true;
    });
  }

  releaseClaim(taskId) {
    return this._write((append) => {
      append({ type: 'release', taskId, actor: this.actor, at: this.clock() });
      return true;
    });
  }

  // ---- 权限撤销：被撤销的实例不能再写任何东西 ----

  revokeActor(actor, reason = '') {
    return this._write((append) => {
      if (this.actor !== 'user') throw new PermissionError('only user may revoke');
      append({ type: 'revoke', actor, reason, at: this.clock() });
      return true;
    });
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

  shared({ key = null } = {}) {
    return this.read({ as: 'user', key, include: [STATUS.confirmed] }).entries;
  }

  // 旧格式（没有 op 字段）兼容：status 就是操作类型。
  _opOf(m) {
    if (m.op) return m.op;
    if (m.status === STATUS.confirmed) return 'confirm';
    if (m.status === STATUS.candidate || m.status === STATUS.disputed) return 'propose';
    return 'extract';
  }

  // ---- 内部重放 ----

  _replay() {
    const { committed, abandoned } = this.journal.read();
    const withdrawnTargets = new Set();
    for (const rec of committed) if (rec.type === 'withdraw') withdrawnTargets.add(rec.target);

    const events = new Map();
    const memories = [];
    const withdrawn = [];
    const revoked = new Set();
    for (const rec of committed) {
      if (rec.type === 'event') {
        if (!withdrawnTargets.has(rec.id)) events.set(rec.id, rec);
      } else if (rec.type === 'memory') {
        memories.push(rec);
      } else if (rec.type === 'withdraw') {
        withdrawn.push(rec);
      } else if (rec.type === 'revoke') {
        revoked.add(rec.actor);
      }
    }
    const superseded = new Set(memories.map((m) => m.supersedes).filter(Boolean));
    const marked = memories.map((m) => {
      if (withdrawnTargets.has(m.id)) return { ...m, status: STATUS.withdrawn };
      if (superseded.has(m.id)) return { ...m, status: STATUS.superseded };
      if (m.status === STATUS.disputed) return m;
      return m;
    });
    return { events, memories: marked, withdrawn, revoked, abandoned };
  }

  _event(eventId) {
    return this._replay().events.get(eventId);
  }

  _memory(memoryId) {
    return this._replay().memories.find((m) => m.id === memoryId);
  }

  _withdrawals() {
    return this._replay().withdrawn;
  }

  _revoked() {
    return this._replay().revoked;
  }

  _withdrawnKeys() {
    const ids = new Set(this._withdrawals().map((w) => w.target));
    const keys = new Set();
    for (const m of this._replay().memories) {
      if (ids.has(m.id)) keys.add(m.key);
    }
    return keys;
  }

  _confirms(key) {
    return this._replay().memories.filter((m) => m.key === key && this._opOf(m) === 'confirm');
  }

  _currentConfirmed(key) {
    const arr = this._confirms(key);
    return arr[arr.length - 1];
  }

  _versionOf(key) {
    return this._confirms(key).length;
  }

  _activeClaim(taskId) {
    const { committed } = this.journal.read();
    let claim = null;
    for (const rec of committed) {
      if (rec.taskId !== taskId) continue;
      if (rec.type === 'claim') claim = rec;
      if (rec.type === 'release') claim = null;
    }
    if (!claim) return null;
    const expired = Date.parse(claim.at) + claim.ttlMs < Date.parse(this.clock());
    return expired ? null : claim;
  }
}
