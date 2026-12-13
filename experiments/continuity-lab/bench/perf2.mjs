// 第四阶段性能基准：分片账本 + 快照 + 加密正文。全合成数据，不读真实资料，不重跑旧实现。
// 跑法：node experiments/continuity-lab/bench/perf2.mjs
// 需要精确堆增量时可用 --expose-gc；默认 global.gc 缺失时按可选调用跳过，并在报告里标注。
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ShardedStore } from '../lib/store2.mjs';
import { SharedConfirmationLayer2 } from '../lib/layer2.mjs';

const NS = [150, 300, 600, 1000, 3000, 10000];

// 阶段三旧报告数字，仅引用不重跑：docs/design/2026-12-13-continuity-audit-staging3.md §六
// 口径不同（单文件 JSONL + 每次全量重放），只能看量级，字段不可直接一一相比。
const STAGE3_REFERENCE = [
  { n: 150, appendMs: 303, confirmMs: 1590, confirmAvgMs: 10.6, readMedianMs: 381, restoreFirstReadMs: 360, journalKB: 104 },
  { n: 300, appendMs: 607, confirmMs: 4136, confirmAvgMs: 13.8, readMedianMs: 1088, restoreFirstReadMs: 1691, journalKB: 209 },
  { n: 600, appendMs: 1197, confirmMs: 15533, confirmAvgMs: 25.9, readMedianMs: 4706, restoreFirstReadMs: 4874, journalKB: 418 },
];

function dirSizeMB(dir) {
  let bytes = 0;
  const walk = (p) => {
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, entry.name);
      if (entry.isDirectory()) walk(full);
      else bytes += statSync(full).size;
    }
  };
  walk(dir);
  return +(bytes / 1048576).toFixed(2);
}

const gcAvailable = typeof global.gc === 'function';
const rows = [];

for (const N of NS) {
  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const dir = mkdtempSync(join(tmpdir(), 's4-perf-'));
  const layer = new SharedConfirmationLayer2({ dir, actor: 'user' });

  // 写 N 条事件 + N 条记忆
  for (let i = 0; i < N; i += 1) layer.appendEvent({ source: 'bench', text: `事件 ${i}` });
  const ids = [];
  for (let i = 0; i < N; i += 1) ids.push(layer.propose({ key: `k${i}`, text: `记忆 ${i}` }).id);

  // 确认前先 snapshot 一次，减少新实例首次重放
  new ShardedStore(dir).snapshot();
  for (const id of ids) layer.confirm(id);

  // firstLoadMs：新实例构建 + 首次 read()（真正的首次加载成本在构造里）
  let t = performance.now();
  const fresh = new SharedConfirmationLayer2({ dir, actor: 'user' });
  fresh.read();
  const firstLoadMs = performance.now() - t;

  // readMedianMs：5 次读的中位数
  const reads = [];
  for (let i = 0; i < 5; i += 1) {
    t = performance.now();
    fresh.read();
    reads.push(performance.now() - t);
  }
  reads.sort((a, b) => a - b);
  const readMedianMs = reads[2];

  // confirmAvgMs：该 N 下随机 10 次确认的平均（重复确认合法，仍写一条确认记录）
  const picks = Array.from({ length: 10 }, () => ids[Math.floor(Math.random() * ids.length)]);
  let confirmTotal = 0;
  for (const id of picks) {
    t = performance.now();
    fresh.confirm(id);
    confirmTotal += performance.now() - t;
  }
  const confirmAvgMs = confirmTotal / 10;

  // batchWriteMs：连续写 100 条事件
  t = performance.now();
  for (let i = 0; i < 100; i += 1) fresh.appendEvent({ source: 'bench-batch', text: `批量事件 ${N}-${i}` });
  const batchWriteMs = performance.now() - t;

  global.gc?.();
  const heapAfter = process.memoryUsage().heapUsed;

  const row = {
    n: N,
    firstLoadMs: +firstLoadMs.toFixed(1),
    readMedianMs: +readMedianMs.toFixed(1),
    confirmAvgMs: +confirmAvgMs.toFixed(2),
    batchWriteMs: +batchWriteMs.toFixed(1),
    heapDeltaMB: +((heapAfter - heapBefore) / 1048576).toFixed(2),
    diskMB: dirSizeMB(dir),
  };
  rows.push(row);
  console.log(
    `N=${N}: firstLoad=${row.firstLoadMs}ms readMedian=${row.readMedianMs}ms ` +
      `confirmAvg=${row.confirmAvgMs}ms batchWrite=${row.batchWriteMs}ms ` +
      `heapDelta=${row.heapDeltaMB}MB disk=${row.diskMB}MB`,
  );
}

const header = '| N | firstLoadMs | readMedianMs | confirmAvgMs | batchWriteMs | heapDeltaMB | diskMB |';
const sep = '| --- | --- | --- | --- | --- | --- | --- |';
console.log('\n## 第四阶段性能（本机合成数据）\n');
console.log(header);
console.log(sep);
for (const r of rows) {
  console.log(
    `| ${r.n} | ${r.firstLoadMs} | ${r.readMedianMs} | ${r.confirmAvgMs} | ${r.batchWriteMs} | ${r.heapDeltaMB} | ${r.diskMB} |`,
  );
}
console.log(`\n（global.gc 可用：${gcAvailable}；不可用时 heapDeltaMB 只是普通堆差，非精确回收后增量。）`);

const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  gcAvailable,
  note: '阶段四：分片账本 + 快照 + 加密正文，全合成数据。firstLoadMs 含新实例构造 + 首次 read。stage3Reference 仅引用旧报告数字，未重跑旧实现；口径不同，字段不可直接相比。',
  rows,
  stage3Reference: STAGE3_REFERENCE,
};
writeFileSync(new URL('./results-stage4.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
console.log('\n已写入 bench/results-stage4.json');
