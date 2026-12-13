// 第五阶段实验层：撤回事务状态机（崩溃可恢复）、授权持久化、并发幂等。
// 只在本目录内工作，可整目录删除回退。
//
// 撤回状态机：
//   intent --(清理密钥/密文, 可重复)--> done
//   intent --(清理失败)--> failed --(下次启动重试)--> done
// 读端只要看到 intent（pending/revoking）就拒绝返回正文，不等清理完成。
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ShardedStore, withLock } from './store2.mjs';

export class StateError extends Error {}
export class PermissionError extends Error {}
export class LeaseLost extends Error {}
export class StaleRead extends Error {}

const NOW = () => Date.now();
const hashId = (...parts) => createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const contentHash = (text) => createHash('sha256').update(text).digest('hex');

/** 故障注入点：SC_CRASH_AT=<point> 时在该点强制终止进程。 */
export const CRASH_POINTS = new Set([
  'before-intent',
  'after-intent',
  'after-rev',
  'before-key-delete',
  'after-key-delete',
  'after-mat-delete',
  'before-done',
]);

function crash(point) {
  if (process.env.SC_CRASH_AT !== point) return;
  try {
    process.kill(process.pid, 'SIGKILL');
  } catch {
    process.exit(137);
  }
  process.exit(137);
}

export class SharedConfirmationLayer2 {
  constructor({ dir, actor, grant }) {
    this.dir = dir;
    this.actor = actor;
    this.metaPath = join(dir, 'meta.json');
    this.authPath = join(dir, 'auth.json');
    this._store = new ShardedStore(dir);
    this._state = this.#buildState(this._store);
    this._externals = new Map();
    if (grant && typeof grant.epoch === 'number' && grant.epoch > this.auth().epoch) {
      // 显式 grant 只允许不低于磁盘版本；低版本忽略，防止旧授权覆盖撤销
      this.#writeAuth({ epoch: grant.epoch, revoked: !!grant.revoked, at: NOW() });
    }
    this.#recoverPending();
  }

  // ---------- 基础 ----------

  #meta() {
    if (!existsSync(this.metaPath)) return { rev: 0 };
    try {
      return JSON.parse(readFileSync(this.metaPath, 'utf8'));
    } catch {
      // 读到半截：返回一个不可能相等的 rev，逼 #sync 重建，不把旧状态当最新
      return { rev: -1 };
    }
  }

  #writeMeta(rev) {
    // 写 meta 时所有写者都在锁内，不会互相覆盖；读端可能读到半截，
    // #meta() 会把解析失败当成「版本未知」并强制重建，不会拿旧状态当最新。
    // 不用 tmp+rename：Windows 下 rename 覆盖正被别的进程读取的文件会间歇 EPERM。
    writeFileSync(this.metaPath, JSON.stringify({ rev }));
  }

  // ---------- 状态重放 ----------

  #buildState(store) {
    const items = new Map();
    for (const e of store.entries()) this.#apply(e, items);
    const meta = this.#meta();
    return { items, rev: Number.isFinite(meta.rev) && meta.rev >= 0 ? meta.rev : 0 };
  }

  #apply(e, items) {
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
    if (e.kind === 'withdraw-intent') {
      const target = items.get(e.target);
      if (!target) return;
      target.status = 'revoking';
      target.version += 1;
      target.withdrawnAt = e.at;
      target.withdrawTx = e.txid;
      return;
    }
    if (e.kind === 'withdraw-done') {
      const target = items.get(e.target);
      if (!target) return;
      target.status = 'withdrawn';
      target.contentDestroyed = true;
      target.destroyedAt = e.at;
      return;
    }
    if (e.kind === 'withdraw-failed') {
      const target = items.get(e.target);
      if (!target) return;
      target.withdrawError = e.error;
    }
  }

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
      // 进锁后无条件从磁盘重建：写路径只信磁盘，不依赖 rev 相等做早退。
      // 快照保证尾部重放量 ≤ 一个分片，代价可控；换来并发下 n 永远取自磁盘真值。
      this._store = new ShardedStore(this.dir);
      this._state = this.#buildState(this._store);
      const result = fn();
      this.#bump();
      return result;
    });
  }

  // ---------- 授权（持久化、单调版本） ----------

  #readAuthFile() {
    if (!existsSync(this.authPath)) return null;
    try {
      return JSON.parse(readFileSync(this.authPath, 'utf8'));
    } catch {
      return null;
    }
  }

  #writeAuth(auth) {
    writeFileSync(this.authPath, JSON.stringify(auth));
  }

  /** 合并磁盘授权与日志里的授权记录，取最高版本；同一版本以 revoked 为准。 */
  auth() {
    const file = this.#readAuthFile();
    let epoch = file?.epoch ?? 0;
    let revoked = !!file?.revoked;
    for (const e of this._store.entries()) {
      if (e.kind !== 'auth') continue;
      if (e.epoch > epoch) {
        epoch = e.epoch;
        revoked = !!e.revoked;
      } else if (e.epoch === epoch && e.revoked) {
        revoked = true;
      }
    }
    return { epoch, revoked };
  }

  #assertActive() {
    if (this.auth().revoked) throw new PermissionError(`${this.actor} 的授权已撤销`);
  }

  /** 迟到的旧授权消息：版本不高于当前版本一律拒绝。 */
  acceptGrant({ epoch, revoked = false }) {
    const current = this.auth();
    if (epoch <= current.epoch) return { accepted: false, current };
    this.#writeAuth({ epoch, revoked, at: NOW() });
    return { accepted: true, current: { epoch, revoked } };
  }

  revokeActor() {
    return withLock(this.dir, () => {
      this._store = new ShardedStore(this.dir);
      this._state = this.#buildState(this._store);
      const current = this.auth();
      const next = { epoch: current.epoch + 1, revoked: true, at: NOW() };
      this.#writeAuth(next);
      this._store.append({
        id: hashId('auth', next.epoch, this.actor, this._state.items.size),
        kind: 'auth',
        at: next.at,
        epoch: next.epoch,
        revoked: true,
        by: this.actor,
      });
      for (const action of this._externals.values()) action.cancelled = true;
      this.#bump();
      return { revoked: true, epoch: next.epoch };
    });
  }

  // ---------- 事件与记忆 ----------

  appendEvent({ source, text, private: isPrivate = false, actor = this.actor }) {
    this.#assertActive();
    return this.#mutate(() => {
      const id = hashId('event', source, text, actor, this._state.items.size);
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

  /** 幂等写入：查重与写入在同一个锁里，并发调用也只会落一条。 */
  ensureEvent({ source, text, private: isPrivate = false, actor = this.actor }) {
    this.#assertActive();
    return this.#mutate(() => {
      const wanted = contentHash(text);
      const existing = this._store
        .entries()
        .find((e) => e.kind === 'event' && e.source === source && e.actor === actor && e.contentHash === wanted);
      if (existing) return existing;
      const id = hashId('event', source, text, actor, this._store.entries().length);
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

  propose({ key, text, evidence = [], visibility = 'shared' }) {
    this.#assertActive();
    return this.#mutate(() => {
      for (const item of this._state.items.values()) {
        if (item.key === key && item.status !== 'candidate' && item.status !== 'confirmed' && item.status !== 'disputed') {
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
      this.#apply(entry, this._state.items);
      return this._state.items.get(id);
    });
  }

  confirm(id, { evidence = [] } = {}) {
    this.#assertActive();
    return this.#mutate(() => {
      const item = this._state.items.get(id);
      if (!item) throw new StateError('没有这条记忆');
      if (item.status === 'revoking' || item.status === 'withdrawn') throw new StateError('已撤回，不能再确认');
      const entry = this._store.append({
        id: hashId('confirm', id, this._state.items.size),
        kind: 'confirm',
        target: id,
        by: this.actor,
        at: NOW(),
        evidence,
      });
      this.#apply(entry, this._state.items);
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
      this.#apply(entry, this._state.items);
      return item;
    });
  }

  // ---------- D3：撤回事务 ----------

  /**
   * 撤回事务：intent 先落盘并推进 revision（读端立即不可见），再幂等删正文，
   * 最后写 done。任意一步崩溃，下次启动 #recoverPending 续做。
   */
  withdraw(target, { reason = '' } = {}) {
    this.#assertActive();
    crash('before-intent');
    const txid = hashId('tx', target, this._state.items.get(target)?.version ?? 0, NOW());
    this.#mutate(() => {
      const item = this._state.items.get(target);
      const event = this._store.byId(target);
      if (!item && !event) throw new StateError('没有这条记忆');
      const entry = this._store.append({
        id: hashId('intent', txid),
        kind: 'withdraw-intent',
        txid,
        target,
        by: this.actor,
        at: NOW(),
        reason,
        targetHash: item?.contentHash ?? event?.contentHash,
      });
      this.#apply(entry, this._state.items);
    });
    crash('after-intent');
    crash('after-rev');
    this.#destroy(target);
    crash('before-done');
    this.#mutate(() => {
      const entry = this._store.append({
        id: hashId('done', txid),
        kind: 'withdraw-done',
        txid,
        target,
        at: NOW(),
      });
      this.#apply(entry, this._state.items);
    });
    return { target, txid, at: NOW() };
  }

  /** 幂等销毁：密钥与密文都可以重复删。 */
  #destroy(target) {
    const item = this._state.items.get(target);
    const event = this._store.byId(target);
    const keyId = (item?.contentRef ?? event?.contentRef)?.split('/')[1]?.replace('.enc', '') ?? target;
    crash('before-key-delete');
    this._store.destroyContent(keyId);
    crash('after-key-delete');
    crash('after-mat-delete');
  }

  /** 启动时扫描：intent 没有对应 done 的，继续清理并补 done。 */
  #recoverPending() {
    const entries = this._store.entries();
    const done = new Set(entries.filter((e) => e.kind === 'withdraw-done').map((e) => e.txid));
    const pending = entries.filter((e) => e.kind === 'withdraw-intent' && !done.has(e.txid));
    if (pending.length === 0) return;
    for (const intent of pending) {
      try {
        this.#destroy(intent.target);
        this.#mutate(() => {
          const entry = this._store.append({
            id: hashId('done', intent.txid),
            kind: 'withdraw-done',
            txid: intent.txid,
            target: intent.target,
            at: NOW(),
          });
          this.#apply(entry, this._state.items);
        });
      } catch (error) {
        this.#mutate(() => {
          this._store.append({
            id: hashId('failed', intent.txid, Date.now()),
            kind: 'withdraw-failed',
            txid: intent.txid,
            target: intent.target,
            at: NOW(),
            error: String(error?.message ?? error),
          });
        });
      }
    }
  }

  pendingWithdrawals() {
    const entries = this._store.entries();
    const done = new Set(entries.filter((e) => e.kind === 'withdraw-done').map((e) => e.txid));
    return [...new Set(entries.filter((e) => e.kind === 'withdraw-intent' && !done.has(e.txid)).map((e) => e.txid))];
  }

  // ---------- 读取 ----------

  revision() {
    if (!existsSync(this.metaPath)) return 0;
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
      if (item.status === 'revoking' || item.status === 'withdrawn') continue;
      if (item.status === 'disputed') {
        out.push({ ...item, status: 'disputed', ambiguous: true });
        continue;
      }
      out.push({ ...item });
    }
    return out;
  }

  reader() {
    return new RevisionReader(this);
  }

  // ---------- 任务租约 ----------

  claimTask({ taskId, ttlMs = 60_000, holder = this.actor }) {
    this.#assertActive();
    return this.#mutate(() => {
      const current = this.#tasks().get(taskId);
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
    this.#assertActive();
    return this.#mutate(() => {
      const current = this.#tasks().get(taskId);
      if (!current) throw new LeaseLost('没有这个任务');
      if (current.token !== token || current.fencing !== fencing) throw new LeaseLost('fencing token 不匹配，结果作废');
      if (current.until <= NOW()) throw new LeaseLost('租约已过期');
      return this._store.append({
        id: hashId('result', taskId, fencing, value, this._state.items.size),
        kind: 'result',
        at: NOW(),
        taskId,
        fencing,
        value,
      });
    });
  }

  #tasks() {
    const tasks = new Map();
    for (const e of this._store.entries()) {
      if (e.kind === 'lease') tasks.set(e.taskId, { holder: e.holder, token: e.token, fencing: e.fencing, until: e.until });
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
      for (const t of this.#tasks().values()) if (t.until <= at) released.push(t.taskId);
      return released;
    });
  }

  // ---------- 外部动作 ----------

  beginExternal({ tool, summary = '' }) {
    this.#assertActive();
    const handle = hashId('external', tool, this._state.items.size, NOW());
    this._externals.set(handle, { handle, tool, summary, cancelled: false, startedAt: NOW() });
    return handle;
  }

  commitExternal(handle, { outcome = 'done' } = {}) {
    const action = this._externals.get(handle);
    if (!action) throw new StateError('没有这个动作');
    if (this.auth().revoked || action.cancelled) {
      this.#mutate(() => {
        this._store.append({
          id: hashId('irreversible', handle, outcome),
          kind: 'irreversible',
          at: NOW(),
          handle,
          tool: action.tool,
          outcome,
          state: 'may-have-executed',
        });
      });
      throw new PermissionError('授权已撤销，动作可能已发生，已记录审计');
    }
    return this._store.append({
      id: hashId('external-done', handle, outcome),
      kind: 'external-done',
      at: NOW(),
      handle,
      tool: action.tool,
      outcome,
    });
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
