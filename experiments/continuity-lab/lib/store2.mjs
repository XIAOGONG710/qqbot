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

/** 跨进程文件锁：wx 独占 + 短退避。只管同一文件系统。 */
export function withLock(dir, fn) {
  const lockPath = join(dir, 'lock');
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  let fd;
  for (;;) {
    try {
      fd = writeLockFile(lockPath);
      break;
    } catch {
      if (Date.now() - started > LOCK_WAIT_MS) throw new LockTimeout('拿不到账本锁');
      Atomics.wait(sleepCell, 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (fd) closeFd(fd);
      unlinkSync(lockPath);
    } catch {}
  }
}

function writeLockFile(lockPath) {
  // 用 fs.openSync 的 'wx' 语义；这里走 writeFileSync 的 flag
  writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
  return null;
}

function closeFd() {}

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

  maybeSnapshot() {
    if (this._dirty >= 256) this.snapshot();
  }

  snapshot() {
    this._load();
    const entries = this._entries;
    const sha = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
    const snap = { sha256: sha, shard: this._shard, count: this._count, entries };
    writeFileSync(`${this.snapshotPath}.tmp`, JSON.stringify(snap));
    renameSync(`${this.snapshotPath}.tmp`, this.snapshotPath);
    this._dirty = 0;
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
