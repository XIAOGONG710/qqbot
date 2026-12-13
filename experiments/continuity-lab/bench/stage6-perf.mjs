// 第六阶段性能回归：1万/3万/10万条记录。
// 造数据直接写账本（跳过加密），测的是层本身的加载/读/写/revision/快照成本。
// 用法：node bench/stage6-perf.mjs [10000,30000,100000]
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SharedConfirmationLayer2 } from '../lib/layer2.mjs';
import { ShardedStore } from '../lib/store2.mjs';

const sizes = process.argv[2] ? process.argv[2].split(',').map(Number) : [10000, 30000, 100000];

function dirSize(root) {
  let total = 0;
  const walk = (p) => {
    let list = [];
    try {
      list = readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      const full = join(p, e.name);
      if (e.isDirectory()) walk(full);
      else {
        try {
          total += statSync(full).size;
        } catch {}
      }
    }
  };
  walk(root);
  return total;
}

function seed(dir, n) {
  const store = new ShardedStore(dir);
  for (let i = 0; i < n; i += 1) {
    store.append({
      id: `seed-${i}`,
      kind: 'event',
      at: Date.now(),
      source: 'chat',
      actor: 'user',
      private: false,
      contentHash: `h${i}`,
    });
  }
}

for (const n of sizes) {
  const dir = mkdtempSync(join(tmpdir(), `s6-perf-${n}-`));
  const seedStart = performance.now();
  seed(dir, n);
  const seedMs = performance.now() - seedStart;

  const t1 = performance.now();
  const layer = new SharedConfirmationLayer2({ dir, actor: 'user' });
  const rev = layer.revision();
  const firstLoadMs = performance.now() - t1;

  const reads = [];
  for (let i = 0; i < 30; i += 1) {
    const s = performance.now();
    layer.read();
    reads.push(performance.now() - s);
  }
  reads.sort((a, b) => a - b);

  const revs = [];
  for (let i = 0; i < 30; i += 1) {
    const s = performance.now();
    layer.revision();
    revs.push(performance.now() - s);
  }
  revs.sort((a, b) => a - b);

  const single = [];
  for (let i = 0; i < 10; i += 1) {
    const s = performance.now();
    layer.appendEvent({ source: 'chat', text: `单条写 ${i}` });
    single.push(performance.now() - s);
  }
  single.sort((a, b) => a - b);

  const batchStart = performance.now();
  for (let i = 0; i < 100; i += 1) layer.appendEvent({ source: 'batch', text: `批 ${i}` });
  const batch100Ms = performance.now() - batchStart;

  const snapStart = performance.now();
  new ShardedStore(dir).snapshot();
  const snapshotMs = performance.now() - snapStart;

  const mem = process.memoryUsage();
  console.log(
    JSON.stringify({
      n,
      seedMs: Math.round(seedMs),
      firstLoadMs: Math.round(firstLoadMs),
      revision: rev,
      readP50Ms: +reads[Math.floor(reads.length / 2)].toFixed(3),
      readP95Ms: +reads[Math.floor(reads.length * 0.95)].toFixed(3),
      revisionP50Ms: +revs[Math.floor(revs.length / 2)].toFixed(3),
      singleWriteP50Ms: +single[Math.floor(single.length / 2)].toFixed(3),
      batch100Ms: Math.round(batch100Ms),
      perWriteInBatchMs: +(batch100Ms / 100).toFixed(2),
      snapshotMs: Math.round(snapshotMs),
      diskMB: +(dirSize(dir) / 1024 / 1024).toFixed(2),
      rssMB: +(mem.rss / 1024 / 1024).toFixed(1),
      heapMB: +(mem.heapUsed / 1024 / 1024).toFixed(1),
    }),
  );
}
