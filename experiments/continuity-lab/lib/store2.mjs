// 第四阶段实验：分片账本 + 加密正文 + 快照 + 锁。
// 全部在本目录内，可整目录删除回退；不接任何运行时。
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const SHARD_SIZE = 512;
const LOCK_WAIT_MS = 4000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

export class LockTimeout extends Error {}

/** 持锁进程被 SIGKILL 时 finally 不会执行，锁文件会留在盘上：按 pid 存活判断回收。 */
function lockIsStale(lockPath) {
  let pid;
  let mtime;
  try {
    pid = Number(readFileSync(lockPath, 'utf8'));
    mtime = statSync(lockPath).mtimeMs;
  } catch {
    return false;
  }
  if (Date.now() - mtime > 30_000) return true; // 超龄锁一律回收
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false; // 还活着
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

/** 跨进程文件锁：wx 独占 + 短退避。只管同一文件系统。 */
export function withLock(dir, fn) {
  const lockPath = join(dir, 'lock');
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      break;
    } catch {
      if (lockIsStale(lockPath)) {
        try {
          unlinkSync(lockPath);
        } catch {}
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) throw new LockTimeout('拿不到账本锁');
      Atomics.wait(sleepCell, 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}

export class ShardedStore {
  constructor(root) {
    this.root = root;
    this.shardDir = join(root, 'shards');
    this.matDir = join(root, 'mat');
    this.keyDir = join(root, 'keys');
    this.snapshotPath = join(root, 'snapshot.json');
    for (const d of [this.shardDir, this.matDir, this.keyDir]) mkdirSync(d, { recursive: true });
    this._loaded = false;
    this._entries = [];
    this._byId = new Map();
    this._shard = -1;
    this._count = 0;
    this._dirty = 0;
  }

  _shardPath(i) {
    return join(this.shardDir, `s${String(i).padStart(6, '0')}.jsonl`);
  }

  _load() {
    if (this._loaded) return;
    this._loaded = true;
    const snap = this.#readSnapshot();
    let from = 0;
    if (snap) {
      this._entries = snap.entries;
      for (const e of this._entries) this._byId.set(e.id, e);
      this._shard = snap.shard;
      this._count = snap.count;
      // 快照只保证「拍下那一刻」的条目。快照之后若仍往同一分片追加，新实例从
      // snap.shard+1 开始会漏掉这些增量（实测 300 条快照后再写 100 条，新实例只读到 300）。
      // 改为从 snap.shard 重放，靠下面的 byId 去重跳过已在快照里的条目，补回同分片增量。
      from = snap.shard;
    }
    for (let i = from; existsSync(this._shardPath(i)); i += 1) {
      const text = readFileSync(this._shardPath(i), 'utf8');
      for (const line of text.split('\n')) {
        if (!line) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue; // 末行撕裂按未提交丢弃
        }
        if (this._byId.has(e.id)) continue;
        this._byId.set(e.id, e);
        this._entries.push(e);
        this._count = Math.max(this._count, e.n + 1);
      }
      this._shard = i;
    }
  }

  #readSnapshot() {
    if (!existsSync(this.snapshotPath)) return null;
    try {
      const raw = readFileSync(this.snapshotPath, 'utf8');
      const snap = JSON.parse(raw);
      const body = JSON.stringify(snap.entries);
      if (createHash('sha256').update(body).digest('hex') !== snap.sha256) throw new Error('快照校验失败');
      return snap;
    } catch {
      try {
        unlinkSync(this.snapshotPath);
      } catch {}
      return null; // 损坏回退全量重放
    }
  }

  /** 写入一条记录，返回落盘后的记录。记录里不放正文，正文走 seal。 */
  append(record) {
    this._load();
    const entry = { ...record, n: this._count };
    this._count += 1;
    const shard = Math.floor(entry.n / SHARD_SIZE);
    appendFileSync(this._shardPath(shard), `${JSON.stringify(entry)}\n`);
    this._entries.push(entry);
    this._byId.set(entry.id, entry);
    this._shard = Math.max(this._shard, shard);
    this._dirty += 1;
    return entry;
  }

  maybeSnapshot(every = 256) {
    if (this._dirty >= every) this.snapshot();
  }

  snapshot() {
    this._load();
    const entries = this._entries;
    const sha = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
    const snap = { sha256: sha, shard: this._shard, count: this._count, entries };
    // 直接覆盖写：tmp+rename 在 Windows 下遇到读端占用会间歇 EPERM。
    // 半截写的快照由 sha256 校验识别并丢弃，回退全量重放。
    writeFileSync(this.snapshotPath, JSON.stringify(snap));
    this._dirty = 0;
  }

  /** 所有分片文件字节数之和。写者都在锁内，字节数变化可当作「磁盘有新增」的廉价判据。 */
  totalBytes() {
    let bytes = 0;
    for (let i = 0; existsSync(this._shardPath(i)); i += 1) bytes += statSync(this._shardPath(i)).size;
    return bytes;
  }

  /** 廉价判据：只有最后一个分片会被追加；新分片出现说明跨过了 512 条边界。 */
  lastShardSize() {
    if (this._shard < 0 || !existsSync(this._shardPath(this._shard))) return 0;
    return statSync(this._shardPath(this._shard)).size;
  }

  hasNewShard() {
    return existsSync(this._shardPath(this._shard + 1));
  }

  entries() {
    this._load();
    return this._entries;
  }

  byId(id) {
    this._load();
    return this._byId.get(id);
  }

  stats() {
    this._load();
    let bytes = 0;
    for (const f of readdirSync(this.shardDir)) bytes += statSync(join(this.shardDir, f)).size;
    return { entries: this._entries.length, shards: this._shard + 1, bytes };
  }

  /** 正文加密落盘，密钥单独存放；撤回删密钥即正文不可恢复。 */
  seal(id, text) {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    writeFileSync(join(this.keyDir, `${id}.key`), key);
    writeFileSync(join(this.matDir, `${id}.enc`), Buffer.concat([iv, tag, enc]));
    return { ref: `mat/${id}.enc`, keyId: id, hash: createHash('sha256').update(text).digest('hex') };
  }

  open(ref, keyId) {
    const keyPath = join(this.keyDir, `${keyId}.key`);
    if (!existsSync(keyPath)) throw new Error('content-destroyed');
    const key = readFileSync(keyPath);
    const blob = readFileSync(join(this.root, ref));
    const iv = blob.subarray(0, 12);
    const tag = blob.subarray(12, 28);
    const cipher = createDecipheriv('aes-256-gcm', key, iv);
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(blob.subarray(28)), cipher.final()]).toString('utf8');
  }

  destroyContent(keyId) {
    try {
      unlinkSync(join(this.keyDir, `${keyId}.key`));
    } catch {}
    try {
      unlinkSync(join(this.matDir, `${keyId}.enc`));
    } catch {}
  }

  destroyAllContent() {
    for (const f of readdirSync(this.keyDir)) unlinkSync(join(this.keyDir, f));
    for (const f of readdirSync(this.matDir)) unlinkSync(join(this.matDir, f));
  }
}
