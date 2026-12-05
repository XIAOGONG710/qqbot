// Offline acceptance: one independent model per body system, the scoped
// local-signal tests, and the existing day/longitudinal simulations.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const independent = [
  ['神经', 'neural'], ['内分泌', 'endocrine'], ['循环', 'circulation'], ['呼吸', 'respiration'],
  ['消化', 'digestion'], ['泌尿', 'renal-ledger'], ['免疫', 'recovery'],
  ['运动', 'thermal-motion'], ['生殖', 'reproductive'],
];
const cases = [
  ...independent.map(([label, name]) => [label, name, []]),
  ['局部信号 B01–B06', 'local-signals.test', ['--test']],
  ['外部合成场景', 'scenario.test', ['--test']],
  ['跨系统契约反例', 'contracts.test', ['--test']],
  ['全天联验', 'day', []], ['跨日联验', 'longitudinal', []],
];
let passed = 0;
for (const [label, name, flags] of cases) {
  const path = fileURLToPath(new URL('./sim-body-' + name + '.mjs', import.meta.url));
  console.log('\n--- ' + label + ' ---');
  const run = spawnSync(process.execPath, [...flags, path], { stdio: 'inherit' });
  if (run.error || run.status !== 0) {
    console.error(label + ' 未通过：', run.error ?? (run.signal || 'exit ' + run.status));
    process.exitCode = 1;
  } else {
    passed++;
  }
}
console.log('\n独立模型、专项及联验合计 ' + passed + '/' + cases.length + ' 通过。仅离线合成验收。');
