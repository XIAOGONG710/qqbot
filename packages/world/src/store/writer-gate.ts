/**
 * 账本的写闸门：同一台机器上，同一本账同一时刻只许一个进程写。
 *
 * 为什么要它（取证见 ADR 0355）：账本原来只有一个裸 `appendFile`，而
 * `advance()` 与 `markSeen()` 都是「先读全账判重 → 跨 await → 再写」，
 * 两个写者能同时读到「还没写过」，各记一条。上一批双进程实测：2000 行、
 * 0 撕裂、但行级交错（`interleaved=true`）；`markSeen` 并发跑出一个 id 两行。
 *
 * 学的是 bot 那套（`packages/bot/src/platform/lock.ts`），只搬有用的：
 * - 搬：`wx` 原子独占创建、同进程不重入、token 防旧 release 删新租约、接管前原子改名。
 * - 不搬：PID 的「兼容旧诊断」文案层，以及**只有判定式没有写者的心跳**。
 *   bot 的心跳写者在 12c598ea（2026-11-24）删掉了，三个生产调用点
 *   （app.ts:299、memory/archive.ts:71、memory/privacy-forget.ts:118）都不传心跳路径，
 *   于是「PID 活着但卡死就接管」那条分支在线上永远走不到
 *   （`docs/reports/2026-11-24-dead-code.md:79` 挂着这个问题没定，那是 bot 侧的事）。
 *   这里的心跳由闸门自己写，判定式才有意义。
 * - 不引 `node:sqlite`：那是依赖面变更（把 world 绑到内置 sqlite 上），要单独拍板；
 *   `wx` + `rename` 在 NTFS 本地盘上够用（孪生实测强杀可被接管）。
 *
 * 边界（不冒称）：只管同一台机器的多个进程；不管网络盘、跨机时钟漂移；
 * 不提供 fsync，所以不承诺断电持久。墙钟只用于超时判定，绝不调用她自己的时钟模块
 * （docs/ai拟人化/时间模块.md:140 第 7 条：锁的实现不得调用时钟，避免循环）。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';

/** 持锁进程每这么久重写一次心跳 */
export const LEASE_HEARTBEAT_MS = 30_000;
/** 心跳超过这么久没更：认为持有者僵死，可以接管 */
export const LEASE_STALE_MS = 3 * 60_000;
/** 心跳落在未来超过这么久：时钟回拨或没对时，按失效处理，别让锁永久占死 */
export const LEASE_FUTURE_SKEW_MS = 5_000;
/** 拿不到锁时最多等这么久（等对方把这一次操作做完） */
export const LEASE_WAIT_MS = 5_000;
/** 退避步长（毫秒）：争锁、以及 Windows 上 rename/unlink 短暂占用都用它 */
const BACKOFF_MS = [20, 60, 180, 400];

export interface WriterLease {
  /** 每次拿到租约新发一个，写在锁文件里，用来挡「上一任的迟到写入」 */
  readonly token: string;
  /** 第几任持有者 */
  readonly epoch: number;
  readonly lockPath: string;
}

/** 锁被别人持着，或者自己这一份已经失效 */
export class LeaseBusyError extends Error {
  readonly holderPid: number | null;
  constructor(message: string, holderPid: number | null = null) {
    super(message);
    this.name = 'LeaseBusyError';
    this.holderPid = holderPid;
  }
}

export interface WriterGate {
  /**
   * 拿住写租约跑完 fn，返回后释放。fn 里面再调 exclusive 是**复用**同一份租约，
   * 不会再抢一次——CLI 把「advance + now + log」整段罩住就靠这个。
   * 同一进程里另一条独立调用链想同时写：抛 LeaseBusyError，不排队（排队会把读-判-写
   * 的交错藏起来，宁可炸在眼前）。
   */
  exclusive<T>(fn: (lease: WriterLease) => Promise<T>): Promise<T>;
  /** 本进程当前持有的租约（限同一调用链可见）；没拿就是 null */
  held(): WriterLease | null;
  /**
   * 写之前问一句：锁还在我手上吗。
   * 不是摆设——锁被外部删掉、或持有者被接管之后再写，这里就抛，
   * 宁可这一笔不落地，也不让两个进程往同一本账里交错写。
   */
  assertHeld(): WriterLease;
  /** 停心跳并让位；幂等。正常路径由 exclusive 自己释放，这个给「进程要退了」用 */
  close(): void;
  readonly lockPath: string;
}

export interface WriterGateOptions {
  /** 超时与心跳用的墙钟，测试里换成可控的 */
  now?: () => number;
  heartbeatMs?: number;
  staleMs?: number;
  futureSkewMs?: number;
  waitMs?: number;
  /** 判进程活着，测试里替换 */
  isAlive?: (pid: number) => boolean;
  /** 锁文件放哪，默认跟着账本走：<账本>.lock */
  lockPath?: string;
}

interface LockFile {
  pid: number;
  token: string;
  epoch: number;
  acquiredAt: number;
}

interface HeartbeatFile {
  pid: number;
  token: string;
  at: number;
}

interface Holder {
  lease: WriterLease;
  heartbeatPath: string;
  timer: ReturnType<typeof setInterval> | null;
}

/** 同一进程里，同一本账（路径归一后）只允许有一个持有者 */
const ACTIVE_KEY = Symbol.for('qqbot.world.active-writes');
type ActiveMap = Map<string, Holder>;
function activeWrites(): ActiveMap {
  const g = globalThis as Record<string | symbol, unknown>;
  let map = g[ACTIVE_KEY] as ActiveMap | undefined;
  if (!map) {
    map = new Map();
    g[ACTIVE_KEY] = map;
  }
  return map;
}

/** 调用链可见性：只有从 exclusive 的 fn 里面才看得到租约 */
const scope = new AsyncLocalStorage<WriterLease>();

function canonicalPath(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/** 同步小睡：接管退避用，别为了这个把闸门做成异步状态机 */
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** 只认 EEXIST（已被占）；其它错误照抛，别把权限/磁盘问题当成「有人持锁」 */
function isExistsError(e: unknown): boolean {
  return (e as NodeJS.ErrnoException | null)?.code === 'EEXIST';
}

/** Windows 上句柄没释放、杀毒扫盘会让 rename/unlink 短暂失败（实测复现过一次 EPERM） */
function isTransientError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM：进程存在，只是不归我管，也算活着
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 心跳还算不算「持有者活着」 */
export function heartbeatFresh(
  beat: HeartbeatFile | null,
  now: number,
  staleMs: number,
  futureSkewMs: number,
): 'fresh' | 'stale' | 'future' | 'absent' {
  if (!beat || !Number.isFinite(beat.at)) return 'absent';
  if (beat.at - now > futureSkewMs) return 'future';
  if (now - beat.at > staleMs) return 'stale';
  return 'fresh';
}

/**
 * 锁已被人占着，能不能接管。判据只有进程活性与心跳，不碰账本内容。
 * 保守方向是「宁可慢，不双写」：没有心跳文件时按持有者还活着处理。
 */
export function decideTakeover(input: {
  holderAlive: boolean;
  beat: HeartbeatFile | null;
  now: number;
  staleMs: number;
  futureSkewMs: number;
}): boolean {
  const state = heartbeatFresh(input.beat, input.now, input.staleMs, input.futureSkewMs);
  if (state === 'fresh') return false;
  if (state === 'stale' || state === 'future') return true;
  return !input.holderAlive;
}

export function fileWriterGate(journalPath: string, opts: WriterGateOptions = {}): WriterGate {
  const key = canonicalPath(journalPath);
  const lockPath = opts.lockPath ? resolve(opts.lockPath) : resolve(`${journalPath}.lock`);
  const heartbeatPath = `${lockPath}.hb`;
  const now = opts.now ?? Date.now;
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const heartbeatMs = opts.heartbeatMs ?? LEASE_HEARTBEAT_MS;
  const staleMs = opts.staleMs ?? LEASE_STALE_MS;
  const futureSkewMs = opts.futureSkewMs ?? LEASE_FUTURE_SKEW_MS;
  const waitMs = opts.waitMs ?? LEASE_WAIT_MS;
  const map = activeWrites();

  function beatPath(): string {
    return map.get(key)?.heartbeatPath ?? heartbeatPath;
  }

  function writeBeat(token: string): void {
    try {
      writeFileSync(beatPath(), JSON.stringify({ pid: process.pid, token, at: now() } satisfies HeartbeatFile), 'utf8');
    } catch {
      // 心跳写不进去不影响互斥本身，只是接管会慢一点；不拿它当写失败
    }
  }

  /** 原子改名让位，不直接 unlink：unlink 到 create 之间有窗口，且旧锁内容要留得下来查 */
  function retireHolder(): void {
    for (const wait of BACKOFF_MS) {
      try {
        renameSync(lockPath, `${lockPath}.retired.${now()}.${randomUUID()}`);
        return;
      } catch (e) {
        if (!isTransientError(e)) throw e;
        sleepSync(wait);
      }
    }
    // 退避完还是占用：那就不接管。抢一把半成的锁比慢一步危险得多
    throw new LeaseBusyError(`写闸门让位失败（锁文件被短暂占用）：${lockPath}`, readJson<LockFile>(lockPath)?.pid ?? null);
  }

  /** 真去抢一次。拿到返回租约；确认拿不到返回 null */
  function tryAcquire(): WriterLease | null {
    mkdirSync(dirname(lockPath), { recursive: true });
    // let：接管死锁时 epoch 要跟着上一任递增，token 仍是新发的
    let lease: WriterLease = { token: randomUUID(), epoch: 1, lockPath };
    const body = (epoch: number): LockFile => ({ pid: process.pid, token: lease.token, epoch, acquiredAt: now() });
    const create = (epoch: number): boolean => {
      try {
        writeFileSync(lockPath, JSON.stringify(body(epoch)), { flag: 'wx', mode: 0o600 });
        return true;
      } catch (e) {
        if (isExistsError(e)) return false;
        throw e;
      }
    };
    if (create(1)) return lease;

    const owner = readJson<LockFile>(lockPath);
    if (!owner) return null; // 刚被人释放，回去等一轮
    lease = { ...lease, epoch: owner.epoch + 1 };
    // 同 pid：要么是这一进程里另一条链还持着（表里有），要么是上次崩在这个进程留下的死锁（表里没有）
    const holderAlive =
      owner.pid === process.pid ? map.has(key) : isAlive(owner.pid);
    if (!decideTakeover({ holderAlive, beat: readJson<HeartbeatFile>(beatPath()), now: now(), staleMs, futureSkewMs })) {
      return null;
    }
    retireHolder();
    return create(lease.epoch) ? lease : null; // 别人抢先建好了，回去等
  }

  function stopBeat(entry: Holder): void {
    if (entry.timer) clearInterval(entry.timer);
    entry.timer = null;
  }

  function release(kind: 'normal' | 'lost'): void {
    const entry = map.get(key);
    if (!entry) return;
    stopBeat(entry);
    map.delete(key);
    // token 对不上说明锁已经易主，绝不删别人的锁
    if (readJson<LockFile>(lockPath)?.token === entry.lease.token) {
      for (const wait of BACKOFF_MS) {
        try {
          unlinkSync(lockPath);
          break;
        } catch (e) {
          if (!isTransientError(e)) break;
          sleepSync(wait);
        }
      }
      try {
        if (readJson<HeartbeatFile>(entry.heartbeatPath)?.token === entry.lease.token) unlinkSync(entry.heartbeatPath);
      } catch {
        /* 没了就算了 */
      }
    }
    void kind;
  }

  return {
    lockPath,
    held: () => {
      const entry = map.get(key);
      const cur = scope.getStore();
      return entry && cur && cur.token === entry.lease.token ? entry.lease : null;
    },
    assertHeld() {
      const entry = map.get(key);
      if (!entry) throw new LeaseBusyError(`写账本得先拿闸门，这一笔不落地：${lockPath}`);
      const cur = scope.getStore();
      if (!cur || cur.token !== entry.lease.token) {
        throw new LeaseBusyError(
          `这笔写不在租约调用链里（租约由本进程另一条链持着）：${lockPath}`,
          entry.lease ? readJson<LockFile>(lockPath)?.pid ?? null : null,
        );
      }
      const owner = readJson<LockFile>(lockPath);
      if (owner?.token !== entry.lease.token) {
        // 锁已经不认我们了（被外部删掉/被接管）：就地作废，后续写入一律挡下
        release('lost');
        throw new LeaseBusyError(`写租约已失效，这一笔不落地：${lockPath}`, owner?.pid ?? null);
      }
      return entry.lease;
    },
    async exclusive<T>(fn: (lease: WriterLease) => Promise<T>): Promise<T> {
      const entry = map.get(key);
      const cur = scope.getStore();
      if (entry && cur && cur.token === entry.lease.token) {
        // 已经在自己这条调用链手里：复用，不再抢一次
        return await fn(entry.lease);
      }
      if (entry) {
        throw new LeaseBusyError(
          `这个进程里已经有一路在写这本账，不许并行：${lockPath}`,
          readJson<LockFile>(lockPath)?.pid ?? process.pid,
        );
      }
      const deadline = now() + waitMs;
      let round = 0;
      let lease: WriterLease | null = null;
      for (;;) {
        lease = tryAcquire();
        if (lease) break;
        if (now() >= deadline) {
          const owner = readJson<LockFile>(lockPath);
          throw new LeaseBusyError(
            owner
              ? `这本账正被另一个进程写着（PID ${owner.pid}，锁 ${lockPath}）。等满 ${waitMs}ms 没让出来；确认它已经停了的话，删掉 ${lockPath} 再试`
              : `拿不到写闸门：${lockPath}`,
            owner?.pid ?? null,
          );
        }
        sleepSync(BACKOFF_MS[Math.min(round, BACKOFF_MS.length - 1)] ?? 20);
        round++;
      }
      const mine = lease;
      const holder: Holder = { lease: mine, heartbeatPath, timer: null };
      map.set(key, holder);
      writeBeat(mine.token);
      holder.timer = setInterval(() => {
        if (map.get(key) !== holder) return;
        writeBeat(mine.token);
      }, heartbeatMs);
      holder.timer.unref?.();
      try {
        return await scope.run(mine, () => fn(mine));
      } finally {
        if (map.get(key) === holder) release('normal');
      }
    },
    close() {
      if (map.get(key)) release('lost');
    },
  };
}

/** 锁文件在不在（闸门自己不做这个判断，给 CLI 拼人话用） */
export function lockFileExists(journalPath: string, lockPath?: string): boolean {
  return existsSync(lockPath ?? resolve(`${journalPath}.lock`));
}
