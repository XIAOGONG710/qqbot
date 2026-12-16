// 只跑本机离线合成数据，不读真实会话、不碰真实账号/配置、不调用模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { samplePage } from '../demo/round10/sample.mjs';
import { createLab } from '../demo/round11/lab.mjs';
import { createTrustStore } from '../demo/round12/trust.mjs';
import { pickInput } from '../demo/round12/bridge.mjs';
import { createHookHost } from '../demo/round12/host.mjs';
import { makeTempDir, disposeLab } from './helpers.mjs';

const bridgePath = fileURLToPath(new URL('../demo/round12/bridge.mjs', import.meta.url));
const runPath = fileURLToPath(new URL('../demo/round12/run.mjs', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => /^(SystemRoot|WINDIR|PATH|TMP|TEMP|TMPDIR|LANG|TZ)$/i.test(name)));
const KEY = '18A16E002D2B';
const OTHER = 'FF9A9201C72A';
const H1 = 'sha256:' + 'a'.repeat(64);
const H2 = 'sha256:' + 'b'.repeat(64);
const SESSION = 'HOOK-SESSION';
const CWD = 'hook-cwd';
const source = () => samplePage([
  `溪桥展|${KEY}|配色|挂画|周一|竹桥展|${OTHER}|建档|装箱|周日`,
  `溪桥展|${KEY}|周一改周四|设备晚到|撤回交期`,
], 'chatgpt', 'HOOK-SOURCE');

function hookInput(prompt, turn_id = 't1', extra = {}) {
  return { hook_event_name: 'UserPromptSubmit', session_id: SESSION, turn_id,
    prompt, cwd: CWD, agent_id: null, ...extra };
}

async function mkLab(t) {
  const dir = makeTempDir('g3-r12-');
  const lab = await createLab(source());
  t.after(async () => {
    try { await lab.close(); } catch { /* ignore */ }
    try { disposeLab(dir); } catch { /* ignore */ }
  });
  return { dir, lab };
}

let hostSeq = 0;
async function makeHost(t, lab, dir, { trustFile, endpointFile, now, hookKey } = {}) {
  const id = ++hostSeq;
  const ep = endpointFile ?? path.join(dir, 'endpoint-' + id + '.json');
  const tf = trustFile ?? path.join(dir, 'trust-' + id + '.json');
  const host = await createHookHost({ lab, endpointFile: ep, trustFile: tf,
    hookKey: hookKey ?? 'round12-hook', ...(now ? { now } : {}) });
  t.after(async () => { try { await host.close(); } catch { /* ignore */ } });
  return { host, endpointFile: ep, trustFile: tf };
}

function callBridge(endpointFile, input, { line, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bridgePath, '--endpoint', endpointFile], {
      env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      let output = null;
      try { output = JSON.parse(stdout.trim() || '{}'); } catch { /* leave null */ }
      resolve({ code, signal, stdout, stderr, output });
    });
    try { child.stdin.end(line !== undefined ? line : JSON.stringify(input) + '\n'); }
    catch (e) { clearTimeout(timer); reject(e); }
  });
}

function directRequest(port, token, input, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let buf = '', done = false;
    const finish = (value, err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(null, new Error('direct_timeout')), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({ token, input }) + '\n'));
    socket.on('data', chunk => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      let parsed = null;
      try { parsed = JSON.parse(buf.slice(0, nl)); } catch { /* ignore */ }
      finish(parsed);
    });
    socket.on('error', e => finish(null, e));
    socket.on('close', () => finish(null));
  });
}

// ---------------------------------------------------------------------------
// 1. bridge 子进程路径
// ---------------------------------------------------------------------------

test('bridge 只认合法输入与端点：坏 JSON、缺字段、子代理、超长 stdin、坏端点都 {} 退出 0', async t => {
  const { lab, dir } = await mkLab(t);
  // 对照 host：绑定 + 审批，证明合法输入确实能拿到上下文。
  const control = await makeHost(t, lab, dir);
  control.host.bind({ session: SESSION, cwd: CWD });
  control.host.reportHook({ currentHash: H1 });
  control.host.approve();

  const badLines = [
    '{not-json',
    JSON.stringify({ ...hookInput('溪桥展进度？'), cwd: undefined }),
    JSON.stringify({ ...hookInput('溪桥展进度？'), agent_id: 'child' }),
    JSON.stringify({ ...hookInput('溪桥展进度？'), hook_event_name: 'SessionStart' }),
    JSON.stringify({ ...hookInput('溪桥展进度？'), session_id: '' }),
    JSON.stringify([1, 2, 3]),
  ];
  for (const line of badLines) {
    const r = await callBridge(control.endpointFile, null, { line });
    assert.deepEqual(r.output, {}, line);
    assert.equal(r.code, 0, line);
    assert.equal(r.stderr, '', line);
  }
  const long = await callBridge(control.endpointFile, null, { line: 'x'.repeat(64 * 1024 + 32) });
  assert.deepEqual(long.output, {});
  assert.equal(long.code, 0);

  const missing = await callBridge(path.join(dir, 'no-endpoint.json'), hookInput('溪桥展进度？'));
  assert.deepEqual(missing.output, {});
  assert.equal(missing.code, 0);
  const badFile = path.join(dir, 'bad-endpoint.json');
  fs.writeFileSync(badFile, '{not-json');
  assert.deepEqual((await callBridge(badFile, hookInput('溪桥展进度？'))).output, {});
  fs.writeFileSync(badFile, JSON.stringify({ port: 65000, token: 'x', extra: 1 }));
  assert.deepEqual((await callBridge(badFile, hookInput('溪桥展进度？'))).output, {});
  fs.writeFileSync(badFile, JSON.stringify({ port: 65000, token: 'x' })); // 端口关闭
  const closedPort = await callBridge(badFile, hookInput('溪桥展进度？'));
  assert.deepEqual(closedPort.output, {});
  assert.equal(closedPort.code, 0);

  const ok = await callBridge(control.endpointFile, hookInput('溪桥展进度？', 'ok1'));
  assert.equal(ok.output?.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
});

test('pickInput 不读 transcript_path；审批后合法提问给合成上下文，重复 turn 与同窗追问按规则', async t => {
  const { lab, dir } = await mkLab(t);
  const { host, endpointFile } = await makeHost(t, lab, dir);
  host.bind({ session: SESSION, cwd: CWD });
  host.reportHook({ currentHash: H1 });
  host.approve();

  const raw = { ...hookInput('溪桥展进度？本轮私有标记'), transcript_path: 'unused' };
  Object.defineProperty(raw, 'transcript_path', { get() { throw new Error('path read'); } });
  const picked = pickInput(raw);
  assert.ok(picked);
  assert.equal('transcript_path' in picked, false);
  assert.equal(picked.agent_id, null);
  // 不带抛错 getter 的普通对象上改事件名，走同一条白名单校验。
  const plain = { ...hookInput('溪桥展进度？'), transcript_path: 'unused' };
  assert.equal(pickInput({ ...plain, hook_event_name: 'SessionStart' }), null);

  const r = await callBridge(endpointFile, hookInput('溪桥展进度？本轮私有标记', 't1'));
  assert.equal(r.code, 0);
  assert.equal(r.stdout.includes('私有标记'), false);
  const ctx = r.output?.hookSpecificOutput?.additionalContext;
  assert.ok(typeof ctx === 'string' && ctx.trim());
  assert.doesNotMatch(JSON.stringify(r.output), new RegExp(OTHER + '|本轮私有标记|unused'));
  const facts = JSON.parse(ctx);
  assert.equal(facts.虚构展务, '溪桥展');
  assert.match(JSON.stringify(facts), new RegExp(KEY));

  assert.deepEqual((await callBridge(endpointFile, hookInput('溪桥展进度？本轮私有标记', 't1'))).output, {});
  const follow = await callBridge(endpointFile, hookInput('那现在什么时候交，下一步呢？', 't2'));
  assert.ok(follow.output?.hookSpecificOutput?.additionalContext);
});

test('对端只连不回时 bridge 1500ms 超时输出 {} 退出 0 且耗时小于 3 秒', async t => {
  const peers = new Set();
  const server = net.createServer(socket => {
    peers.add(socket);
    socket.on('close', () => peers.delete(socket));
    // 接受连接但不回应
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of peers) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  const dir = makeTempDir('g3-r12-');
  t.after(() => { try { disposeLab(dir); } catch { /* ignore */ } });
  const file = path.join(dir, 'endpoint.json');
  fs.writeFileSync(file, JSON.stringify({ port: server.address().port, token: 't' }));
  const t0 = Date.now();
  const r = await callBridge(file, hookInput('溪桥展进度？'), { timeoutMs: 5000 });
  const elapsed = Date.now() - t0;
  assert.deepEqual(r.output, {});
  assert.equal(r.code, 0);
  assert.equal(r.stderr, '');
  assert.ok(elapsed < 3000, 'elapsed=' + elapsed);
});

// ---------------------------------------------------------------------------
// 2. 信任生命周期与持久化
// ---------------------------------------------------------------------------

test('信任账本状态语义与非法入参 fail-closed', async t => {
  const dir = makeTempDir('g3-r12-');
  t.after(() => { try { disposeLab(dir); } catch { /* ignore */ } });
  const file = path.join(dir, 'trust.json');
  const store = await createTrustStore(file);
  assert.equal(store.status('hook', H1), 'untrusted');
  assert.equal(store.status('hook', 'bad-hash'), 'untrusted');
  store.approve('hook', H1);
  assert.equal(store.status('hook', H1), 'trusted');
  assert.equal(store.status('hook', H2), 'modified');
  assert.equal(store.status('other', H1), 'untrusted');
  assert.equal(store.status('hook', 'sha256:XYZ'), 'untrusted');
  assert.throws(() => store.approve('hook', 'bad-hash'), /invalid_approval/);
  store.revoke('hook');
  assert.equal(store.status('hook', H1), 'revoked');
  assert.equal((await createTrustStore(file)).status('hook', H1), 'revoked');

  fs.writeFileSync(file, '{not-json');
  const bad = await createTrustStore(file);
  assert.equal(bad.status('hook', H1), 'corrupt');
  assert.throws(() => bad.approve('hook', H1));
  fs.writeFileSync(file, JSON.stringify({ version: 2, entries: {} }));
  assert.equal((await createTrustStore(file)).status('hook', H1), 'corrupt');
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: { hook: { status: 'approved', hash: 1 } } }));
  assert.equal((await createTrustStore(file)).status('hook', H1), 'corrupt');
});

test('信任生命周期：未审批不调 handler，审批放行，改 hash modified，再审批放行，撤销 revoked', async t => {
  const { lab, dir } = await mkLab(t);
  const { host, endpointFile } = await makeHost(t, lab, dir);
  host.bind({ session: SESSION, cwd: CWD });
  const reason = () => host.inspectAudit().at(-1)?.reason;

  assert.deepEqual((await callBridge(endpointFile, hookInput('溪桥展进度？', 't1'))).output, {});
  assert.equal(reason(), 'untrusted');
  host.reportHook({ currentHash: H1 });
  assert.deepEqual((await callBridge(endpointFile, hookInput('溪桥展进度？', 't2'))).output, {});
  assert.equal(reason(), 'untrusted');

  host.approve();
  // 复用 t1：若前面未审批时 handler 被调过，t1 会被消费，这里就拿不到上下文。
  const ok = await callBridge(endpointFile, hookInput('溪桥展进度？本轮私有标记', 't1'));
  assert.ok(ok.output?.hookSpecificOutput?.additionalContext);
  assert.equal(reason(), 'served');

  host.reportHook({ currentHash: H2 });
  const modified = await callBridge(endpointFile, hookInput('溪桥展进度？', 't3'));
  assert.deepEqual(modified.output, {});
  assert.equal(reason(), 'modified');
  assert.doesNotMatch(JSON.stringify(modified.output), new RegExp(KEY + '|本轮私有标记'));

  host.approve();
  assert.ok((await callBridge(endpointFile, hookInput('溪桥展进度？', 't4'))).output?.hookSpecificOutput?.additionalContext);
  assert.equal(reason(), 'served');

  host.revoke();
  assert.deepEqual((await callBridge(endpointFile, hookInput('溪桥展进度？', 't5'))).output, {});
  assert.equal(reason(), 'revoked');
});

test('同一 trustFile 新建 host 模拟重启：approved 仍 trusted，revoked 仍 revoked', async t => {
  const first = await mkLab(t);
  const a = await makeHost(t, first.lab, first.dir);
  a.host.bind({ session: SESSION, cwd: CWD });
  a.host.reportHook({ currentHash: H1 });
  a.host.approve();
  assert.ok((await callBridge(a.endpointFile, hookInput('溪桥展进度？', 't1'))).output?.hookSpecificOutput?.additionalContext);

  const second = await mkLab(t);
  const b = await makeHost(t, second.lab, second.dir, { trustFile: a.trustFile });
  b.host.bind({ session: SESSION, cwd: CWD });
  b.host.reportHook({ currentHash: H1 });
  const fresh = await callBridge(b.endpointFile, hookInput('溪桥展进度？', 't1'));
  assert.ok(fresh.output?.hookSpecificOutput?.additionalContext);
  assert.equal(b.host.inspectAudit().at(-1).reason, 'served');

  b.host.revoke();
  assert.deepEqual((await callBridge(b.endpointFile, hookInput('溪桥展进度？', 't2'))).output, {});
  assert.equal(b.host.inspectAudit().at(-1).reason, 'revoked');

  const third = await mkLab(t);
  const c = await makeHost(t, third.lab, third.dir, { trustFile: a.trustFile });
  c.host.bind({ session: SESSION, cwd: CWD });
  c.host.reportHook({ currentHash: H1 });
  assert.deepEqual((await callBridge(c.endpointFile, hookInput('溪桥展进度？', 't1'))).output, {});
  assert.equal(c.host.inspectAudit().at(-1).reason, 'revoked');
});

test('enabled:false 的报告与损坏账本都不放行、不崩溃（坏账本固定记 corrupt）', async t => {
  const { lab, dir } = await mkLab(t);
  const { host, endpointFile, trustFile } = await makeHost(t, lab, dir);
  host.bind({ session: SESSION, cwd: CWD });
  host.reportHook({ currentHash: H1, enabled: false });
  assert.throws(() => host.approve(), /no_report/);
  assert.deepEqual((await callBridge(endpointFile, hookInput('溪桥展进度？', 't1'))).output, {});
  assert.equal(host.inspectAudit().at(-1).reason, 'disabled');

  fs.writeFileSync(trustFile, '{not-json');
  const second = await mkLab(t);
  const h2 = await makeHost(t, second.lab, second.dir, { trustFile });
  h2.host.bind({ session: SESSION, cwd: CWD });
  h2.host.reportHook({ currentHash: H1 });
  const r = await callBridge(h2.endpointFile, hookInput('溪桥展进度？', 't1'));
  assert.equal(r.code, 0);
  assert.deepEqual(r.output, {});
  assert.equal(h2.host.inspectAudit().at(-1).reason, 'corrupt');
});

// ---------------------------------------------------------------------------
// 3. 只认本机 token + 绑定隔离
// ---------------------------------------------------------------------------

test('错 token 的合法输入被拒且 handler 未被调用（审计 bad_token）', async t => {
  const { lab, dir } = await mkLab(t);
  const { host, endpointFile } = await makeHost(t, lab, dir);
  host.bind({ session: SESSION, cwd: CWD });
  host.reportHook({ currentHash: H1 });
  host.approve();
  const { port } = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
  const bad = await directRequest(port, 'wrong-token', hookInput('溪桥展进度？', 'tw'));
  assert.ok(bad && !bad.output?.hookSpecificOutput);
  assert.deepEqual(bad.output, {});
  assert.equal(host.inspectAudit().at(-1).reason, 'bad_token');
  // 同一 turn 之后还能拿到上下文，证明错 token 时 handler 没被调用。
  assert.ok((await callBridge(endpointFile, hookInput('溪桥展进度？', 'tw'))).output?.hookSpecificOutput?.additionalContext);
});

test('两个会话绑定互不串：A 只拿 A 的上下文，A 配 B 的 cwd 与未绑定会话都拒绝', async t => {
  const { lab, dir } = await mkLab(t);
  const { host, endpointFile } = await makeHost(t, lab, dir);
  host.bind({ session: 'S-A', cwd: 'cwd-A' });
  host.bind({ session: 'S-B', cwd: 'cwd-B' });
  host.reportHook({ currentHash: H1 });
  host.approve();
  const ask = (session, cwd, prompt, turn) => callBridge(endpointFile,
    hookInput(prompt, turn, { session_id: session, cwd }));

  const a = await ask('S-A', 'cwd-A', '溪桥展进度怎么样？', 'a1');
  assert.ok(a.output?.hookSpecificOutput?.additionalContext);
  assert.match(JSON.stringify(a.output), new RegExp(KEY));
  assert.doesNotMatch(JSON.stringify(a.output), new RegExp(OTHER));

  const b = await ask('S-B', 'cwd-B', '竹桥展进度怎么样？', 'b1');
  assert.ok(b.output?.hookSpecificOutput?.additionalContext);
  assert.match(JSON.stringify(b.output), new RegExp(OTHER));
  assert.doesNotMatch(JSON.stringify(b.output), new RegExp(KEY));

  assert.deepEqual((await ask('S-A', 'cwd-B', '溪桥展进度怎么样？', 'a2')).output, {});
  assert.equal(host.inspectAudit().at(-1).reason, 'unbound');
  assert.deepEqual((await ask('S-UNBOUND', 'cwd-A', '溪桥展进度怎么样？', 'u1')).output, {});
  assert.equal(host.inspectAudit().at(-1).reason, 'unbound');
});

test('输入带 transcript_path 也不读、不出现在输出或审计里', async t => {
  const { lab, dir } = await mkLab(t);
  const { host, endpointFile } = await makeHost(t, lab, dir);
  host.bind({ session: SESSION, cwd: CWD });
  host.reportHook({ currentHash: H1 });
  host.approve();
  const secretPath = 'C:\\secret\\transcript-LEAK.json';
  const r = await callBridge(endpointFile, hookInput('溪桥展进度？', 't1', { transcript_path: secretPath }));
  assert.ok(r.output?.hookSpecificOutput?.additionalContext);
  assert.doesNotMatch(r.stdout, /transcript-LEAK|transcript_path/);
  assert.doesNotMatch(JSON.stringify(host.inspectAudit()), /transcript-LEAK|transcript_path/);
});

// ---------------------------------------------------------------------------
// 4. 重启与连接不串
// ---------------------------------------------------------------------------

test('lab 重启后已绑定 handler 仍可用；host 关闭后端点被删、bridge 请求 {} 退出 0', async t => {
  const { lab, dir } = await mkLab(t);
  const { host, endpointFile } = await makeHost(t, lab, dir);
  host.bind({ session: SESSION, cwd: CWD });
  host.reportHook({ currentHash: H1 });
  host.approve();
  assert.ok((await callBridge(endpointFile, hookInput('溪桥展进度？', 't1'))).output?.hookSpecificOutput?.additionalContext);

  await lab.restart();
  const after = await callBridge(endpointFile, hookInput('溪桥展进度？', 't2'));
  assert.equal(after.code, 0);
  assert.ok(after.output?.hookSpecificOutput?.additionalContext);
  assert.equal(host.inspectAudit().at(-1).reason, 'served');

  await host.close();
  assert.equal(fs.existsSync(endpointFile), false);
  const gone = await callBridge(endpointFile, hookInput('溪桥展进度？', 't3'));
  assert.deepEqual(gone.output, {});
  assert.equal(gone.code, 0);
});

// ---------------------------------------------------------------------------
// 5. 审计不泄露 + 演示可跑
// ---------------------------------------------------------------------------

test('审计只含哈希前缀、不含 prompt/session/cwd/token/端点路径', async t => {
  const prompt = '溪桥展进度？私有标记-LEAK-987';
  const session = 'SESSION-LEAK-123';
  const cwd = 'CWD-LEAK-456';
  const { lab, dir } = await mkLab(t);
  const { host, endpointFile } = await makeHost(t, lab, dir, { now: () => 'FIXED-NOW' });
  host.bind({ session, cwd });
  host.reportHook({ currentHash: H1 });
  host.approve();
  const token = JSON.parse(fs.readFileSync(endpointFile, 'utf8')).token;
  const r = await callBridge(endpointFile, hookInput(prompt, 'leak1', { session_id: session, cwd }));
  assert.ok(r.output?.hookSpecificOutput?.additionalContext);

  const auditJson = JSON.stringify(host.inspectAudit());
  for (const leak of [prompt, session, cwd, token, 'endpoint.json', 'HOOK-SOURCE']) {
    assert.doesNotMatch(auditJson, new RegExp(escapeRe(leak)), leak);
  }
  assert.match(auditJson, /"at":"FIXED-NOW"/);
  assert.match(auditJson, /"output":true/);
  const prefix = createHash('sha256').update(session).digest('hex').slice(0, 8);
  assert.ok(auditJson.includes(prefix));
});

test('离线演示可跑（passed:true、nativeCalls:0）且拒绝额外参数', () => {
  const opts = { encoding: 'utf8', windowsHide: true, timeout: 60000, env };
  const ok = spawnSync(process.execPath, [runPath], opts);
  assert.equal(ok.status, 0, ok.stderr);
  const report = JSON.parse(ok.stdout);
  assert.equal(report.mode, 'offline-hook-lab');
  assert.equal(report.passed, true);
  assert.equal(report.nativeCalls, 0);
  assert.ok(report.bridgeSubprocesses > 0);
  assert.equal(report.bridgeSubprocesses, report.steps.length);
  assert.ok(report.steps.some(s => s.output === '{}'));
  assert.ok(report.steps.some(s => s.output === 'context'));
  for (const reason of ['untrusted', 'served', 'modified', 'revoked']) {
    assert.ok(report.auditReasons.includes(reason), reason);
  }
  assert.doesNotMatch(ok.stdout, /token|私有标记|LEAK/);

  const denied = spawnSync(process.execPath, [runPath, '--live'], opts);
  assert.notEqual(denied.status, 0);
  assert.equal(denied.stdout, '');
});

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
