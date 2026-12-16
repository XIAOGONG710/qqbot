// 离线合成演示：不接模型、不碰原生客户端、不发消息、不打印 token。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { samplePage } from '../round10/sample.mjs';
import { createLab } from '../round11/lab.mjs';
import { createHookHost } from './host.mjs';

if (process.argv.length !== 2) throw new Error('offline_only');

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = path.join(here, 'bridge.mjs');
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => /^(SystemRoot|WINDIR|PATH|TMP|TEMP|TMPDIR|LANG|TZ)$/i.test(name)));

function code(n, avoid = '') {
  let value;
  do { value = randomBytes(n).toString('hex').toUpperCase(); } while (avoid.includes(value));
  return value;
}

function callBridge(endpointFile, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bridgePath, '--endpoint', endpointFile], {
      env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', () => { /* bridge 永不输出错误文本 */ });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 5000);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(stdout.trim() || '{}')); }
      catch { resolve({}); }
    });
    child.stdin.end(JSON.stringify(input) + '\n');
  });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-round12-'));
const endpointFile = path.join(dir, 'endpoint.json');
const trustFile = path.join(dir, 'trust.json');
const key = code(6);
const other = code(6, key);
const source = samplePage([
  `溪桥展|${key}|配色|挂画|周一|竹桥展|${other}|建档|装箱|周二`,
  `溪桥展|${key}|周一改周四|设备晚到|撤回交期`,
], 'chatgpt', 'DEMO-HOOK');
const session = 'HOOK-SESSION';
const cwd = 'hook-cwd';
const hookInput = turn_id => ({ hook_event_name: 'UserPromptSubmit', session_id: session,
  turn_id, prompt: '溪桥展进度怎么样？', cwd, agent_id: null });

const steps = [];
let bridgeSubprocesses = 0;
let auditReasons = [];
let lab, host;

async function step(name, turnId, expectContext) {
  const output = await callBridge(endpointFile, hookInput(turnId));
  bridgeSubprocesses += 1;
  const context = output?.hookSpecificOutput?.additionalContext;
  const hasContext = typeof context === 'string' && !!context.trim();
  let facts = null;
  if (hasContext) {
    try { facts = JSON.parse(context); } catch { /* 下面会暴露 bad_context */ }
    if (!facts) throw new Error('bad_context');
  }
  const last = host.inspectAudit().at(-1);
  steps.push({ step: name, output: hasContext ? 'context' : '{}', ...(last ? { reason: last.reason } : {}) });
  if (hasContext !== expectContext) throw new Error('step_failed:' + name);
  return facts;
}

try {
  lab = await createLab(source);
  host = await createHookHost({ lab, endpointFile, trustFile, hookKey: 'round12-offline-hook' });
  host.bind({ session, cwd });

  const h1 = 'sha256:' + code(32).toLowerCase();
  const h2 = 'sha256:' + code(32).toLowerCase();

  await step('no_report', 't1', false);
  host.reportHook({ currentHash: h1 });
  await step('unapproved', 't2', false);
  host.approve();
  const facts = await step('approved', 't3', true);
  if (!JSON.stringify(facts).includes(key) || JSON.stringify(facts).includes(other)) throw new Error('wrong_context');

  host.reportHook({ currentHash: h2 });
  await step('modified', 't4', false);
  host.approve();
  await step('reapproved', 't5', true);
  host.revoke();
  await step('revoked', 't6', false);

  host.approve();
  await lab.restart();
  await step('after_restart', 't7', true);

  auditReasons = host.inspectAudit().map(e => e.reason);
} finally {
  try { await host?.close(); } catch { /* ignore */ }
  try { await lab?.close(); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

console.log(JSON.stringify({
  mode: 'offline-hook-lab',
  nativeCalls: 0,
  bridgeSubprocesses,
  steps,
  auditReasons,
  passed: true,
}));
