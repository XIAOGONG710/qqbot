// 本地性能基准：不调外部模型，不读真实资料。数字只代表本机、本实现。
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SharedConfirmationLayer } from '../lib/layer.mjs';

const N = Number(process.argv[2] ?? 300);
const dir = mkdtempSync(join(tmpdir(), 'sc-perf-'));
const inst = new SharedConfirmationLayer({ dir, actor: 'user' });

const events = [];
let t = performance.now();
for (let i = 0; i < N; i += 1) {
  events.push(inst.appendEvent({ source: 'bench', text: `事件 ${i}` }));
}
const appendMs = performance.now() - t;

t = performance.now();
for (let i = 0; i < N; i += 1) {
  inst.confirm({ key: `k${i}`, value: `v${i}`, evidence: [events[i]] });
}
const confirmMs = performance.now() - t;

const reads = [];
for (let i = 0; i < 5; i += 1) {
  t = performance.now();
  inst.read();
  reads.push(performance.now() - t);
}
reads.sort((a, b) => a - b);

t = performance.now();
const fresh = new SharedConfirmationLayer({ dir, actor: 'user' });
fresh.read();
const restoreMs = performance.now() - t;

const bytes = statSync(join(dir, 'journal.jsonl')).size;
const report = {
  n: N,
  appendMs: +appendMs.toFixed(1),
  appendAvgMs: +(appendMs / N).toFixed(2),
  confirmMs: +confirmMs.toFixed(1),
  confirmAvgMs: +(confirmMs / N).toFixed(2),
  readMedianMs: +reads[2].toFixed(1),
  restoreFirstReadMs: +restoreMs.toFixed(1),
  journalBytes: bytes,
  bytesPerRecord: Math.round(bytes / (N * 2)),
};
console.log(JSON.stringify(report, null, 2));
