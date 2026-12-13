// 第四阶段实验层：撤回（密钥销毁 + 审计元数据）、revision、租约 fencing、授权撤销。
// 只在本目录内工作，可整目录删除回退。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ShardedStore, withLock } from './store2.mjs';

export class StateError extends Error {}
export class PermissionError extends Error {}
export class LeaseLost extends Error {}
export class StaleRead extends Error {}

const NOW = () => Date.now();
const hashId = (...parts) => createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const contentHash = (text) => createHash('sha256').update(text).digest('hex');

export class SharedConfirmationLayer2 {
  constructor({ dir, actor, grant = { epoch: 0, revoked: false } }) {
    this.dir = dir;
    this.actor = actor;
    this.grant = { ...grant };
    this.metaPath = join(dir, 'meta.json');
    this._store = new ShardedStore(dir);
    this._state = this.#buildState(this._store);
    this._externals = new Map();
  }

  // ---------- 状态 ----------

  #meta() {
    if (!existsSync(this.metaPath)) return { rev: 0 };
    try {
      return JSON.parse(readFileSync(this.metaPath, 'utf8'));
    } catch {
      return { rev: 0 };
    }
  }

  #writeMeta(rev) {
    writeFileSync(this.metaPath, JSON.stringify({ rev }));
  }

  #buildState(store) {
    const items = new Map();
    const byId = new Map();
    for (const e of store.entries()) {
      byId.set(e.id, e);
      this.#apply(e, items, byId);
    }
    return { items, rev: this.#meta().rev };
  }

  #apply(e, items, byId) {
    if (e.kind === 'memory') {
      items.set(e.id, {
        id: e.id,
        key: e.key,
        status: 'candidate',
        version: 1,
        originActor: e.actor,
        evidence: e.evidence ?? [],
        contentRef: e.contentRef,
        contentHash: e.contentHash,
        at: e.at,
      });
      return;
    }
    if (e.kind === 'confirm' || e.kind === 'dispute' || e.kind === 'supersede') {
      const target = items.get(e.target);
      if (!target) return;
      if (e.kind === 'confirm') {
        if (e.by !== 'user') throw new StateError('只有 user 能确认');
        target.status = 'confirmed';
      } else if (e.kind === 'dispute') {
        target.status = 'disputed';
      } else {
        target.status = 'superseded';
      }
      target.version += 1;
      return;
    }
    if (e.kind === 'withdraw') {
      const target = items.get(e.target);
      if (!target) return;
      target.status = 'withdrawn';
      target.version += 1;
      target.withdrawnAt = e.at;
      target.contentDestroyed = true;
    }
  }

  /** 与磁盘一致：rev 变了就整体重放（快照在，代价是尾部）。 */
  #sync() {
    const rev = this.#meta().rev;
    if (rev !== this._state.rev) {
      this._store = new ShardedStore(this.dir);
      this._state = this.#buildState(this._store);
    }
  }

  #bump() {
    this._state.rev += 1;
    this.#writeMeta(this._state.rev);
    this._store.maybeSnapshot();
  }

  #mutate(fn) {
    return withLock(this.dir, () => {
      this.#sync();
      const result = fn();
      this.#bump();
      return result;
    });
  }

  #assertActive() {
    if (this.grant.revoked) throw new PermissionError(`${this.actor} 的授权已撤销`);
  }

  // ---------- 事件与记忆 ----------

  appendEvent({ source, text, private: isPrivate = false, actor = this.actor }) {
    this.#assertActive();
    return this.#mutate(() => {
      const id = hashId('event', source, text, actor, this._store.stats().entries);
      const sealed = this._store.seal(id, text);
      return this._store.append({
        id,
        kind: 'event',
        at: NOW(),
        source,
        actor,
        private: isPrivate,
        contentRef: sealed.ref,
        contentHash: sealed.hash,
      });
    });
  }

  /** 幂等写入：同内容同来源同 actor 只落一条（D6 修复）。 */
  ensureEvent({ source, text, private: isPrivate = false, actor = this.actor }) {
    const wanted = contentHash(text);
    const existing = this._store
      .entries()
      .find((e) => e.kind === 'event' && e.source === source && e.actor === actor && e.contentHash === wanted);
    if (existing) return existing;
    return this.appendEvent({ source, text, private: isPrivate, actor });
  }

  propose({ key, text, evidence = [], visibility = 'shared' }) {
    this.#assertActive();
    return this.#mutate(() => {
      for (const item of this._state.items.values()) {
        if (item.key === key && item.status === 'withdrawn') {
          throw new StateError('这个 key 已撤回，不能再提');
        }
      }
      const id = hashId('memory', key, text, this.actor, this._state.items.size);
      const sealed = this._store.seal(id, text);
      const entry = this._store.append({
        id,
        kind: 'memory',
        at: NOW(),
        key,
        actor: this.actor,
        visibility,
        evidence,
        contentRef: sealed.ref,
        contentHash: sealed.hash,
      });
      this.#apply(entry, this._state.items, null);
      return this._state.items.get(id);
    });
  }

  confirm(id, { evidence = [] } = {}) {
    this.#assertActive();
    return this.#mutate(() => {
      const item = this._state.items.get(id);
      if (!item) throw new StateError('没有这条记忆');
      if (item.status === 'withdrawn') throw new StateError('已撤回，不能再确认');
      const entry = this._store.append({
        id: hashId('confirm', id, this._state.items.size),
        kind: 'confirm',
        target: id,
        by: this.actor,
        at: NOW(),
        evidence,
      });
      this.#apply(entry, this._state.items, null);
      return this._state.items.get(id);
    });
  }

  dispute(id) {
    this.#assertActive();
    return this.#mutate(() => {
      const item = this._state.items.get(id);
      if (!item) throw new StateError('没有这条记忆');
      const entry = this._store.append({
        id: hashId('dispute', id, this._state.items.size),
        kind: 'dispute',
        target: id,
        by: this.actor,
        at: NOW(),
      });
      this.#apply(entry, this._state.items, null);
      return item;
    });
  }

  /**
   * 撤回：写审计元数据（id、hash、时间、原因），销毁该条正文密钥。
   * 撤回后：当前视图不可见、所有实例按 revision 失效缓存、正文不可恢复。
   */
  withdraw(target, { reason = '' } = {}) {
    this.#assertActive();
    return this.#mutate(() => {
      const item = this._state.items.get(target);
      const event = this._store.byId(target);
      if (!item && !event) throw new StateError('没有这条记忆');
      const entry = this._store.append({
        id: hashId('withdraw', target, item?.version ?? 0, reason),
        kind: 'withdraw',
        target,
        by: this.actor,
        at: NOW(),
        reason,
        targetHash: item?.contentHash ?? event?.contentHash,
      });
      const keyId = (item?.contentRef ?? event?.contentRef)?.split('/')[1]?.replace('.enc', '') ?? target;
      this._store.destroyContent(keyId);
      this.#apply(entry, this._state.items, null);
      return { target, at: entry.at, auditId: entry.id };
    });
  }

  // ---------- 读取与 revision ----------

  revision() {
    // 读不到 meta 就报错，绝不把过期值当最新
    const meta = JSON.parse(readFileSync(this.metaPath, 'utf8'));
    return meta.rev;
  }

  read() {
    this.#sync();
    return { items: this.#visible(), rev: this._state.rev };
  }

  #visible() {
    const out = [];
    for (const item of this._state.items.values()) {
      if (item.status === 'withdrawn') continue;
      if (item.status === 'disputed') {
        out.push({ ...item, status: 'disputed', ambiguous: true });
        continue;
      }
      out.push({ ...item });
    }
    return out;
  }

  /** 带缓存的读端：版本不一致必须重读；读失败直接抛，不返回旧值。 */
  reader() {
    return new RevisionReader(this);
  }

  // ---------- 任务租约（fencing） ----------

  claimTask({ taskId, ttlMs = 60_000, holder = this.actor }) {
    this.#assertActive();
    return this.#mutate(() => {
      const tasks = this.#tasks();
      const current = tasks.get(taskId);
      const at = NOW();
      if (current && current.until > at && current.holder !== holder) {
        throw new LeaseLost(`任务 ${taskId} 还在 ${current.holder} 手里`);
      }
      return this.#issue(taskId, holder, ttlMs, (current?.fencing ?? 0) + 1);
    });
  }

  renew({ taskId, token, ttlMs = 60_000 }) {
    return this.#mutate(() => {
      const current = this.#tasks().get(taskId);
      if (!current || current.token !== token) throw new LeaseLost('租约已易主');
      if (current.until <= NOW()) throw new LeaseLost('租约已过期');
      return this.#issue(taskId, current.holder, ttlMs, current.fencing);
    });
  }

  submitResult({ taskId, token, fencing, value }) {
    return this.#mutate(() => {
      const current = this.#tasks().get(taskId);
      if (!current) throw new LeaseLost('没有这个任务');
      if (current.token !== token || current.fencing !== fencing) {
        throw new LeaseLost('fencing token 不匹配，结果作废');
      }
      if (current.until <= NOW()) throw new LeaseLost('租约已过期');
      const entry = this._store.append({
        id: hashId('result', taskId, fencing, value, this._state.items.size),
        kind: 'result',
        at: NOW(),
        taskId,
        fencing,
        value,
      });
      return entry;
    });
  }

  #tasks() {
    const tasks = new Map();
    for (const e of this._store.entries()) {
      if (e.kind === 'lease') {
        tasks.set(e.taskId, { holder: e.holder, token: e.token, fencing: e.fencing, until: e.until });
      }
      if (e.kind === 'result') tasks.get(e.taskId)?.results?.push(e);
    }
    return tasks;
  }

  #issue(taskId, holder, ttlMs, fencing) {
    const token = hashId('lease', taskId, holder, fencing, NOW());
    const lease = { taskId, holder, token, fencing, until: NOW() + ttlMs };
    this._store.append({ id: hashId('lease-entry', taskId, token), kind: 'lease', at: NOW(), ...lease });
    return lease;
  }

  sweepExpired() {
    return this.#mutate(() => {
      const released = [];
      const at = NOW();
      for (const t of this.#tasks().values()) {
        if (t.until <= at) released.push(t.taskId);
      }
      return released;
    });
  }

  // ---------- 权限撤销与外部动作（D9） ----------

  revokeActor() {
    return this.#mutate(() => {
      this.grant.revoked = true;
      this.grant.epoch += 1;
      for (const [handle, action] of this._externals) {
        action.cancelled = true;
      }
      return { revoked: true, epoch: this.grant.epoch };
    });
  }

  beginExternal({ tool, summary = '' }) {
    this.#assertActive();
    const handle = hashId('external', tool, this._state.items.size, NOW());
    this._externals.set(handle, { handle, tool, summary, cancelled: false, startedAt: NOW() });
    return handle;
  }

  /** 外部动作提交前再验一次授权；已撤则记「可能已发生」，不假装撤销。 */
  commitExternal(handle, { outcome = 'done' } = {}) {
    const action = this._externals.get(handle);
    if (!action) throw new StateError('没有这个动作');
    if (this.grant.revoked || action.cancelled) {
      const entry = this._store.append({
        id: hashId('irreversible', handle, outcome),
        kind: 'irreversible',
        at: NOW(),
        handle,
        tool: action.tool,
        outcome,
        state: 'may-have-executed',
      });
      throw new PermissionError('授权已撤销，动作可能已发生，已记录审计');
    }
    const entry = this._store.append({
      id: hashId('external-done', handle, outcome),
      kind: 'external-done',
      at: NOW(),
      handle,
      tool: action.tool,
      outcome,
    });
    return entry;
  }

  externalActions() {
    return [...this._externals.values()];
  }
}

export class RevisionReader {
  constructor(layer) {
    this.layer = layer;
    this.cache = null;
  }

  read() {
    let latest;
    try {
      latest = this.layer.revision();
    } catch {
      throw new StaleRead('读不到最新 revision，拒绝返回缓存');
    }
    if (this.cache && this.cache.rev === latest) return this.cache;
    if (this.cache && latest < this.cache.rev) throw new StaleRead('revision 倒退');
    const fresh = this.layer.read();
    this.cache = fresh;
    return fresh;
  }
}
