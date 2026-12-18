// 只使用此进程新建的临时账本和回环宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTrustStore } from '../demo/round12/trust.mjs';
import { createHookHost } from '../demo/round12/host.mjs';
import { makeTempDir, disposeLab } from './helpers.mjs';

const hash = 'sha256:' + 'c'.repeat(64);
const key = 'local-read';
const bridge = fileURLToPath(new URL('../demo/round12/bridge.mjs', import.meta.url));
function files(t) {
  const root = makeTempDir('g3-r13-review-');
  t.after(() => disposeLab(root));
  return { trustFile: path.join(root, 'ledger.json'), endpointFile: path.join(root, 'endpoint.json') };
}

test('撤销损坏的信任账本保留原件且不允许重新批准', async t => {
  const { trustFile } = files(t);
  fs.writeFileSync(trustFile, 'broken ledger');
  const store = await createTrustStore(trustFile);
  assert.throws(() => store.revoke(key), /corrupt_store/);
  assert.equal(fs.readFileSync(trustFile, 'utf8'), 'broken ledger');
  assert.throws(() => store.approve(key, hash), /corrupt_store/);
});

test('另一宿主撤销或账本失去可读性后，旧宿主下次判断不得复用批准', async t => {
  const { trustFile } = files(t);
  const store = await createTrustStore(trustFile);
  store.approve(key, hash);
  const second = await createTrustStore(trustFile);
  second.revoke(key);
  assert.equal(store.status(key, hash), 'revoked');
  fs.writeFileSync(trustFile, '{');
  assert.equal(store.status(key, hash), 'corrupt');
  assert.throws(() => store.revoke(key), /corrupt_store/);
  assert.equal(fs.readFileSync(trustFile, 'utf8'), '{');
});

test('未落盘的批准不在内存生效', async t => {
  const { trustFile } = files(t);
  const store = await createTrustStore(path.join(trustFile, 'missing'));
  assert.throws(() => store.approve(key, hash));
  assert.notEqual(store.status(key, hash), 'trusted');
});

async function send(endpointFile, turn_id) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(SystemRoot|WINDIR|PATH|TMP|TEMP|TMPDIR|LANG|TZ)$/i.test(name)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bridge, '--endpoint', endpointFile], { env, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', s => { out += s; });
    child.stderr.on('data', s => { err += s; });
    child.once('error', reject);
    child.once('close', code => {
      if (code || err) return reject(new Error('bridge_error'));
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's',
      cwd: 'dir', prompt: '这次做好什么了？', turn_id }));
  });
}
for (const change of ['revoke', 'reapprove', 'disable', 'invalid', 'corrupt']) {
  test('读取中途 ' + change + '，真实桥接不得发布之前的上下文', { timeout: 8000 }, async t => {
    const paths = files(t);
    const wait = Promise.withResolvers(), started = Promise.withResolvers();
    const lab = { bindSubmit: () => async input => {
      if (input.turn_id === 'slow') { started.resolve(); await wait.promise; }
      return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'allowed' } };
    } };
    const host = await createHookHost({ ...paths, lab, hookKey: key });
    try {
      host.bind({ session: 's', cwd: 'dir' });
      host.reportHook({ currentHash: hash });
      host.approve();
      assert.equal((await send(paths.endpointFile, 'first')).hookSpecificOutput.additionalContext, 'allowed');
      const pending = send(paths.endpointFile, 'slow');
      await Promise.race([started.promise, pending.then(() => { throw new Error('not_started'); })]);
      if (change === 'revoke') host.revoke();
      if (change === 'reapprove') { host.revoke(); host.approve(); }
      if (change === 'disable') host.reportHook({ currentHash: hash, enabled: false });
      if (change === 'invalid') assert.throws(() => host.reportHook({ currentHash: '?' }));
      if (change === 'corrupt') fs.writeFileSync(paths.trustFile, '{');
      wait.resolve();
      assert.deepEqual(await pending, {});
      assert.equal(host.inspectAudit().at(-1).output, false);
      const next = await send(paths.endpointFile, 'third');
      if (change === 'reapprove') assert.equal(next.hookSpecificOutput.additionalContext, 'allowed');
      else assert.deepEqual(next, {});
    } finally { wait.resolve(); await host.close(); }
  });
}

test('带 UTF-8 BOM 的提交和普通提交都到宿主，诊断只传固定原因，不带正文或路径', async t => {
  const paths = files(t);
  const lab = { bindSubmit: () => async () => ({ hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit', additionalContext: 'ok',
  } }) };
  const host = await createHookHost({ ...paths, lab, hookKey: key });
  try {
    host.bind({ session: 's', cwd: 'dir' });
    host.reportHook({ currentHash: hash });
    host.approve();
    const input = { hook_event_name: 'UserPromptSubmit', session_id: 's',
      cwd: 'dir', prompt: 'omitted_prompt', turn_id: 'bom', transcript_path: 'omitted_path' };
    const probe = (body, diag = false, target = paths.endpointFile) => new Promise((resolve, reject) => {
      const args = [bridge, '--endpoint', target, ...(diag ? ['--diagnose'] : [])];
      const child = spawn(process.execPath, args, { windowsHide: true, env: {
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TMP: process.env.TMP, TEMP: process.env.TEMP,
      } });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', reject);
      child.on('close', code => {
        if (code || err || /omitted_|channel|ledger\.json/.test(out)) return reject(new Error('unexpected_output'));
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
      child.stdin.end(body);
    });
    assert.equal((await probe('\ufeff' + JSON.stringify(input))).hookSpecificOutput?.additionalContext, 'ok');
    assert.deepEqual(await probe('omitted_prompt'), {});
    assert.deepEqual(await probe('omitted_prompt', true), { systemMessage: 'bridge:input_json' });
    for (const [field, value, code] of [['turn_id', null, 'turn'], ['session_id', null, 'session'],
      ['agent_id', 'omitted_id', 'agent'], ['cwd', null, 'cwd'], ['prompt', '', 'prompt']]) {
      assert.deepEqual(await probe(JSON.stringify({ ...input, [field]: value }), true),
        { systemMessage: 'bridge:' + code });
    }
    assert.deepEqual(await probe(JSON.stringify(input), true, paths.endpointFile + '.absent'),
      { systemMessage: 'bridge:endpoint' });
    assert.deepEqual(await probe(JSON.stringify(input), true), { hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit', additionalContext: 'ok',
    } });
  } finally { await host.close(); }
});
