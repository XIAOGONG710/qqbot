import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const file = fileURLToPath(new URL('../demo/round13/run.mjs', import.meta.url));
const demo = (...args) => promisify(execFile)(process.execPath, [file, ...args],
  { windowsHide: true, timeout: 22000, encoding: 'utf8' });

test('离线演示完成接续、更正、重开、提议和撤回，输出不带凭据、路径或正文', async () => {
  const { stdout, stderr } = await demo();
  assert.equal(stderr, '');
  assert.doesNotMatch(stdout, /token|endpoint|[A-Z]:[\\/]|\/tmp\/|工单号|工作回执|[0-9A-F]{8}/u);
  const record = JSON.parse(stdout);
  assert.equal(record.mode, 'offline-synthetic');
  assert.equal(record.externalCalls, 0);
  assert.deepEqual(record.versions, [1, 2, 3]);
  assert.equal(record.demoDeliveries, 1);
  assert.equal(record.afterRestart, true);
  assert.equal(record.proposalOnly, true);
  assert.deepEqual(record.audit, ['untrusted', 'served', 'empty', 'served', 'empty', 'served', 'empty', 'revoked']);
});
test('演示不接受客户端、路径或其他参数', async () => {
  await assert.rejects(demo('--live'), /offline_only/);
});
