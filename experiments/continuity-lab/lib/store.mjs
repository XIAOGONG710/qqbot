// 追加式日志 + 两阶段提交（intent/commit），用于模拟真实写入的中断与并发。
// 单写者靠 lock 文件（跨实例），进程内靠同步调用本身串行。
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';

const SLEEP = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms) {
  Atomics.wait(SLEEP, 0, 0, ms);
}

export class Journal {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.file = `${dir}/journal.jsonl`;
    this.lockFile = `${dir}/lock`;
  }

  acquire() {
    for (let i = 0; i < 4000; i += 1) {
      try {
        return openSync(this.lockFile, 'wx');
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        sleep(2);
      }
    }
    throw new Error('journal lock timeout');
  }

  // 包住一次「读-改-写」，跨实例互斥。fn 拿到不加锁的 append。
  mutate(fn) {
    const fd = this.acquire();
    const append = (body, { commit = true } = {}) => {
      const txn = body.txn ?? `txn_${Date.now()}_${Math.random().toString(16).slice(2)}`;
      const rec = { ...body, txn };
      appendFileSync(this.file, `${JSON.stringify({ txn, phase: 'intent', body: rec })}\n`);
      if (commit) appendFileSync(this.file, `${JSON.stringify({ txn, phase: 'commit' })}\n`);
      return rec;
    };
    try {
      return fn(append);
    } finally {
      closeSync(fd);
      try {
        unlinkSync(this.lockFile);
      } catch {
        /* 已被别的实例清理 */
      }
    }
  }

  append(body, opts) {
    return this.mutate((append) => append(body, opts));
  }

  // 读取：只有 commit 过的事务算数；只有 intent 的事务是 abandoned（可重放、不可见）。
  read() {
    if (!existsSync(this.file)) return { committed: [], abandoned: [] };
    const intents = new Map();
    const committedTxn = new Set();
    const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue; // 末行撕裂：按未提交处理
      }
      if (rec.phase === 'intent') intents.set(rec.txn, rec.body);
      if (rec.phase === 'commit') committedTxn.add(rec.txn);
    }
    const committed = [];
    const abandoned = [];
    for (const [txn, body] of intents) {
      if (committedTxn.has(txn)) committed.push(body);
      else abandoned.push(body);
    }
    return { committed, abandoned };
  }

  size() {
    if (!existsSync(this.file)) return 0;
    return readFileSync(this.file, 'utf8').length;
  }
}
