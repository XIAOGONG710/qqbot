// 第六阶段实验层：持锁授权、revision 权威来源（rev.log + meta 校验和）、
// 外部动作事务化。只在本目录内工作，可整目录删除回退。
//
// 撤回状态机：
//   intent --(清理密钥/密文, 可重复)--> done
//   intent --(清理失败)--> failed --(下次启动重试)--> done
// 读端只要看到 intent（pending/revoking）就拒绝返回正文，不等清理完成。
//
// revision 权威：写事务先追加 rev.log（一行一条、带校验和），再写 meta.json。
// 崩溃在两者之间时 rev.log 仍有效；meta 半截/校验失败一律按损坏处理，
// 用 rev.log 重建并回写，绝不把「解析失败」当成 rev=0。
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ShardedStore, withLock } from './store2.mjs';

export class StateError extends Error {}
export class PermissionError extends Error {}
export class LeaseLost extends Error {}
export class StaleRead extends Error {}

const NOW = () => Date.now();
const hashId = (...parts) => createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const contentHash = (text) => createHash('sha256').update(text).digest('hex');
const revSum = (rev) => createHash('sha1').update(`rev:${rev}`).digest('hex').slice(0, 16);
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const SNAPSHOT_EVERY = 1000;

/** 故障注入点：SC_CRASH_AT=<point> 时在该点强制终止进程。 */
export const CRASH_POINTS = new Set([
  'before-intent',
  'after-intent',
  'after-rev',
  'before-key-delete',
  'after-key-delete',
  'after-mat-delete',
  'before-done',
  'before-meta-write',
  'during-meta-write',
  'after-meta-write',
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

/** 确定性竞争窗口：SC_TX_PAUSE=<前缀> 时，取锁前先写 <前缀>.ready 并等 <前缀>.go。 */
function pauseBeforeLock() {
  const prefix = process.env.SC_TX_PAUSE;
  if (!prefix) return;
  writeFileSync(`${prefix}.ready`, String(process.pid));
  const until = Date.now() + 10_000;
  while (!existsSync(`${prefix}.go`)) {
    if (Date.now() > until) break;
    Atomics.wait(sleepCell, 0, 0, 5);
  }
}

export class SharedConfirmationLayer2 {
  constructor({ dir, actor, grant }) {
    this.dir = dir;
    this.actor = actor;
    this.metaPath = join(dir, 'meta.json');
    this.revPath = join(dir, 'rev.log');
    this.authPath = join(dir, 'auth.json');
    this.#loadConsistent();
    if (grant && typeof grant.epoch === 'number' && grant.epoch > this.auth().epoch) {
      // 显式 grant 只允许不低于磁盘版本；低版本忽略，防止旧授权覆盖撤销
      this.#writeAuth({ epoch: grant.epoch, revoked: !!grant.revoked, at: NOW() });
    }
    this.#recoverPending();
  }

  // ---------- revision 权威 ----------

  #metaRev() {
    if (!existsSync(this.metaPath)) return null;
    try {
      const meta = JSON.parse(readFileSync(this.metaPath, 'utf8'));
      if (!Number.isFinite(meta.rev)) return null;
      if (meta.sum === undefined) return meta.rev; // 第五阶段的旧 meta，无校验和
      return meta.sum === revSum(meta.rev) ? meta.rev : null;
    } catch {
      return null; // 半截文件：按损坏处理
    }
  }

  #writeMeta(rev) {
    crash('before-meta-write');
    const body = JSON.stringify({ rev, sum: revSum(rev) });
    if (process.env.SC_CRASH_AT === 'during-meta-write') {
      writeFileSync(this.metaPath, body.slice(0, Math.max(4, Math.floor(body.length / 2))));
      crash('during-meta-write');
    }
    writeFileSync(this.metaPath, body);
    crash('after-meta-write');
  }

  /** rev.log 只追加，尾部读 8KB，按校验和取最后一条有效记录。 */
  #logRev() {
    if (!existsSync(this.revPath)) return -1;
    const size = statSync(this.revPath).size;
    const len = Math.min(size, 8192);
    const buf = Buffer.alloc(len);
    const fd = openSync(this.revPath, 'r');
    try {
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const rec = JSON.parse(lines[i]);
        if (Number.isFinite(rec.rev) && rec.sum === revSum(rec.rev)) return rec.rev;
      } catch {
        // 末行可能被崩溃截断，继续往前找
      }
    }
    return -1;
  }

  #authoritativeRev(entries) {
    const metaRev = this.#metaRev();
    const logRev = this.#logRev();
    if (metaRev !== null) return Math.max(metaRev, logRev);
    if (entries.length === 0 && logRev < 0) return 0; // 空目录就是全新状态
    if (logRev >= 0) return logRev; // meta 损坏/没写上：以 rev.log 为准
    // 第五阶段遗留目录：没有 rev.log，取条目数当下界，只增不减
    return entries.length;
  }

  /** meta 损坏时的重建：从 rev.log 取 rev，回写完整 meta，并重建内存状态。 */
  #repairMeta() {
    this.#loadConsistent();
    this.#writeMeta(this._state.rev);
    this._lastSig = this.#sig(this._store);
    return this._state.rev;
  }

  // ---------- 状态重放 ----------

  #buildState(store) {
    const items = new Map();
    let auth = { epoch: 0, revoked: false };
    for (const e of store.entries()) {
      this.#apply(e, items);
      if (e.kind !== 'auth') continue;
      if (e.epoch > auth.epoch) auth = { epoch: e.epoch, revoked: !!e.revoked };
      else if (e.epoch === auth.epoch && e.revoked) auth.revoked = true;
    }
    return { items, rev: this.#authoritativeRev(store.entries()), auth };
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

  /**
   * 廉价变更判据：只有最后一个分片会被追加，新分片只在跨过 512 条边界时出现。
   * 比「所有分片字节数求和」便宜两个数量级（30k 条时后者要 59 次 stat，约 12ms）。
   */
  #sig(store) {
    return `${store.lastShardSize()}:${store.hasNewShard() ? 1 : 0}`;
  }

  /**
   * 构造时的一致加载：连续读两遍，判据一致才算稳定；
   * 不一致说明读的过程中别的进程又追加了，重来。始终不稳就把判据置空，下次进锁必重建。
   */
  #loadConsistent() {
    let store;
    let state;
    for (let i = 0; i < 6; i += 1) {
      const probe = new ShardedStore(this.dir);
      this.#buildState(probe);
      const before = this.#sig(probe);
      store = new ShardedStore(this.dir);
      state = this.#buildState(store);
      if (this.#sig(store) === before) {
        this._store = store;
        this._state = state;
        this._lastSig = before;
        return;
      }
    }
    this._store = store;
    this._state = state;
    this._lastSig = null;
  }

  /** 进锁后同步：磁盘判据没变就复用内存状态，变了就整份重建。 */
  #syncUnderLock() {
    const sig = this.#sig(this._store);
    if (sig === this._lastSig && this._lastSig !== null) return;
    this._store = new ShardedStore(this.dir);
    this._state = this.#buildState(this._store);
    this._lastSig = this.#sig(this._store);
  }

  #bump() {
    const rev = this._state.rev + 1;
    // 先追加 rev.log：meta 写坏/没写上时，revision 仍以日志为准
    appendFileSync(this.revPath, `${JSON.stringify({ rev, sum: revSum(rev) })}\n`);
    this._state.rev = rev;
    this.#writeMeta(rev);
    this._store.maybeSnapshot(SNAPSHOT_EVERY);
    this._lastSig = this.#sig(this._store);
  }

  /** 写事务：持锁 → 同步 → 授权检查（紧邻写）→ fn → bump。 */
  #writeTx(fn) {
    pauseBeforeLock();
    return withLock(this.dir, () => {
      this.#syncUnderLock();
      this.#assertActive();
      const result = fn();
      this.#bump();
      return result;
    });
  }

  /** 不做授权检查的事务，只给启动恢复和撤销本身用。 */
  #uncheckedTx(fn) {
    return withLock(this.dir, () => {
      this.#syncUnderLock();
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
    const cached = this._state.auth ?? { epoch: 0, revoked: false };
    const epoch = Math.max(cached.epoch, file?.epoch ?? 0);
    const revoked =
      (cached.epoch === epoch && cached.revoked) || ((file?.epoch ?? -1) === epoch && !!file?.revoked);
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
    return this.#uncheckedTx(() => {
      const current = this.auth();
      const next = { epoch: current.epoch + 1, revoked: true, at: NOW() };
      this.#writeAuth(next);
      this._store.append({
        id: hashId('auth', next.epoch, this.actor, this._store.entries().length),
        kind: 'auth',
        at: next.at,
        epoch: next.epoch,
        revoked: true,
        by: this.actor,
      });
      this._state.auth = { epoch: next.epoch, revoked: true };
      // 已经发出、无法撤回的外部动作：如实记 irreversible，不伪装成已取消
      const settled = new Set(
        this._store
          .entries()
          .filter((e) => e.kind === 'external-done' || e.kind === 'irreversible')
          .map((e) => e.handle),
      );
      for (const begin of this._store.entries()) {
        if (begin.kind !== 'external-begin' || settled.has(begin.handle)) continue;
        this._store.append({
          id: hashId('irreversible', begin.handle),
          kind: 'irreversible',
          at: next.at,
          handle: begin.handle,
          tool: begin.tool,
          state: 'may-have-executed',
        });
      }
      return { revoked: true, epoch: next.epoch };
    });
  }

  // ---------- 事件与记忆 ----------

  appendEvent({ source, text, private: isPrivate = false, actor = this.actor }) {
    return this.#writeTx(() => {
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

  /** 幂等写入：查重与写入在同一个锁里，并发调用也只会落一条。 */
  ensureEvent({ source, text, private: isPrivate = false, actor = this.actor }) {
    return this.#writeTx(() => {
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
    return this.#writeTx(() => {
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
    return this.#writeTx(() => {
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
    return this.#writeTx(() => {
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
    crash('before-intent');
    const known = this._state.items.get(target);
    if (known?.status === 'withdrawn') {
      // 重复撤回：不新建事务，直接返回原事务
      return { target, txid: known.withdrawTx, at: known.destroyedAt, already: true };
    }
    const txid = hashId('tx', target, known?.version ?? 0, NOW());
    this.#writeTx(() => {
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
    this.#writeTx(() => {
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

  #destroy(target) {
    const item = this._state.items.get(target);
    const entry = this._store.byId(target);
    const ref = item?.contentRef ?? entry?.contentRef;
    if (!ref) return;
    const keyId = ref.split('/')[1].replace('.enc', '');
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
        this.#uncheckedTx(() => {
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
        this.#uncheckedTx(() => {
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
    const metaRev = this.#metaRev();
    if (metaRev !== null) return Math.max(metaRev, this._state.rev);
    return this.#repairMeta();
  }

  read() {
    return withLock(this.dir, () => {
      this.#syncUnderLock();
      return { items: this.#visible(), rev: this._state.rev };
    });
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
    return this.#writeTx(() => {
      const current = this.#tasks().get(taskId);
      const at = NOW();
      if (current && current.until > at && current.holder !== holder) {
        throw new LeaseLost(`任务 ${taskId} 还在 ${current.holder} 手里`);
      }
      return this.#issue(taskId, holder, ttlMs, (current?.fencing ?? 0) + 1);
    });
  }

  renew({ taskId, token, ttlMs = 60_000 }) {
    return this.#writeTx(() => {
      const current = this.#tasks().get(taskId);
      if (!current || current.token !== token) throw new LeaseLost('租约已易主');
      if (current.until <= NOW()) throw new LeaseLost('租约已过期');
      return this.#issue(taskId, current.holder, ttlMs, current.fencing);
    });
  }

  submitResult({ taskId, token, fencing, value }) {
    return this.#writeTx(() => {
      const current = this.#tasks().get(taskId);
      if (!current) throw new LeaseLost('没有这个任务');
      if (current.token !== token || current.fencing !== fencing) throw new LeaseLost('fencing token 不匹配，结果作废');
      if (current.until <= NOW()) throw new LeaseLost('租约已过期');
      return this._store.append({
        id: hashId('result', taskId, fencing, value, this._store.entries().length),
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
    return this.#writeTx(() => {
      const released = [];
      const at = NOW();
      for (const t of this.#tasks().values()) if (t.until <= at) released.push(t.taskId);
      return released;
    });
  }

  // ---------- 外部动作 ----------

  /** 外部动作的开始必须持久化：进程重启后仍能识别未完成的动作。 */
  beginExternal({ tool, summary = '' }) {
    return this.#writeTx(() => {
      const handle = hashId('ext', tool, summary, NOW(), this._store.entries().length);
      const existing = this._store.byId(hashId('ext-begin', handle));
      if (existing) return handle;
      this._store.append({
        id: hashId('ext-begin', handle),
        kind: 'external-begin',
        at: NOW(),
        handle,
        tool,
        summary,
      });
      return handle;
    });
  }

  /**
   * 外部动作提交：持锁重新检查授权。撤销后不写成功记录，只记 irreversible。
   * 重复提交幂等：同一个 handle 已经成功，直接返回旧记录，不再推进 revision。
   */
  commitExternal(handle, { outcome = 'done' } = {}) {
    return withLock(this.dir, () => {
      this.#syncUnderLock();
      const entries = this._store.entries();
      const done = entries.find((e) => e.kind === 'external-done' && e.handle === handle);
      if (done) return done; // 幂等：重复提交不再落新记录
      const begin = entries.find((e) => e.kind === 'external-begin' && e.handle === handle);
      if (!begin) throw new StateError('没有这个动作');
      if (this.auth().revoked) {
        const already = entries.some((e) => e.kind === 'irreversible' && e.handle === handle);
        if (!already) {
          this._store.append({
            id: hashId('irreversible', handle),
            kind: 'irreversible',
            at: NOW(),
            handle,
            tool: begin.tool,
            state: 'may-have-executed',
          });
          this.#bump();
        }
        throw new PermissionError('授权已撤销，动作可能已执行，已记录 irreversible 审计');
      }
      const record = this._store.append({
        id: hashId('external-done', handle, outcome),
        kind: 'external-done',
        at: NOW(),
        handle,
        tool: begin.tool,
        outcome,
      });
      this.#bump();
      return record;
    });
  }

  /** 未完成的外部动作（重启后也看得到）。 */
  pendingExternals() {
    const entries = this._store.entries();
    const settled = new Set(
      entries.filter((e) => e.kind === 'external-done' || e.kind === 'irreversible').map((e) => e.handle),
    );
    return entries
      .filter((e) => e.kind === 'external-begin' && !settled.has(e.handle))
      .map((e) => ({ handle: e.handle, tool: e.tool, summary: e.summary, startedAt: e.at }));
  }

  externalActions() {
    const entries = this._store.entries();
    const out = [];
    for (const e of entries) {
      if (e.kind === 'external-begin') out.push({ handle: e.handle, tool: e.tool, summary: e.summary, state: 'pending' });
      if (e.kind === 'external-done') out.push({ handle: e.handle, tool: e.tool, state: 'done', outcome: e.outcome });
      if (e.kind === 'irreversible') out.push({ handle: e.handle, tool: e.tool, state: 'may-have-executed' });
    }
    return out;
  }

  diagnostics() {
    const stats = this._store.stats();
    return { rev: this._state.rev, entries: stats.entries, shards: stats.shards, bytes: stats.bytes };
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
