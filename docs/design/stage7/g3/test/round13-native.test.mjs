import test from 'node:test';
import assert from 'node:assert/strict';

const api = () => import('../demo/round13/native.mjs');
const cwd = '/lab', sourcePath = '/lab/.codex/hooks.json';
const expected = { cwd, sourcePath, currentHash: 'sha256:' + 'a'.repeat(64),
  command: 'node bridge.mjs --endpoint ephemeral', key: sourcePath + ':user_prompt_submit:0:0' };
const meta = { ...expected, handlerType: 'command', eventName: 'userPromptSubmit', async: false,
  source: 'project', isManaged: false, enabled: true, trustStatus: 'trusted', matcher: null, timeoutSec: 6 };
const list = (hooks = [meta]) => ({ data: [{ cwd, hooks, warnings: [], errors: [] }] });
test('原生审查只接受同一隔离项目已信任的一条同步定义，不凭本地副本推断', async () => {
  const { verifyHook } = await api();
  assert.equal(verifyHook(list(), expected).key, expected.key);
  for (const extra of [{ key: 'another' }, { command: 'another' }, { sourcePath: '/else' },
    { currentHash: 'sha256:' + '0'.repeat(64) }, { enabled: false }, { source: 'user' },
    { trustStatus: 'untrusted' }, { trustStatus: 'modified' }, { isManaged: true },
    { eventName: 'sessionStart' }, { async: true }, { handlerType: 'mcpTool' }]) {
    assert.throws(() => verifyHook(list([{ ...meta, ...extra }]), expected));
  }
  assert.throws(() => verifyHook(list([]), expected));
  assert.throws(() => verifyHook(list([meta, meta]), expected));
  assert.throws(() => verifyHook({ data: [{ ...list().data[0], errors: ['error'] }] }, expected));
});
const prompt = '那现在呢？';
function trace() {
  const frame = { threadId: 'x', turnId: 'y' };
  const run = { eventName: 'userPromptSubmit', executionMode: 'sync', handlerType: 'command', source: 'project',
    id: 'hook-A', sourcePath, status: 'running', entries: [] };
  const items = [
    { id: 'u', type: 'userMessage', content: [{ type: 'text', text: prompt }] },
    { id: 'h', type: 'hookPrompt', fragments: [{ text: 'data', hookRunId: run.id }] },
    { id: 'a', type: 'agentMessage', phase: 'final_answer', text: '收到。' },
  ];
  return [
    { method: 'hook/started', params: { ...frame, run } },
    { method: 'hook/completed', params: { ...frame, run: { ...run, status: 'completed',
      entries: [{ kind: 'context', text: 'data' }] } } },
    ...items.map(item => ({ method: 'item/completed', params: { ...frame, item } })),
    { method: 'turn/completed', params: { threadId: 'x', turn: { id: 'y', status: 'completed', items } } },
  ];
}
test('区分钩子启动、完成、送入模型的记录和答案，拒绝错轮、错窗、错回显、额外工具和冲突', async () => {
  const { verifyTurn } = await api();
  const read = events => verifyTurn({ events, expected, thread: 'x', turn: 'y', prompt });
  const v = read(trace());
  assert.equal(v.echo, prompt);
  assert.equal(v.answer, '收到。');
  assert.deepEqual(v.fragments, ['data']);
  for (const alter of [
    a => { a[0].params.threadId = 'z'; },
    a => { a[1].params.turnId = 'z'; },
    a => { a[1].params.run.id = 'yz'; },
    a => { a[1].params.run.status = 'failed'; },
    a => { a[1].params.run.sourcePath = 'elsewhere'; },
    a => { a[2].params.item.content[0].text += 'check'; },
    a => { a[3].params.item.fragments[0].hookRunId = 'unrelated'; },
    a => { a[4].params.item = { ...a[4].params.item, text: 'changed' }; },
    a => { a[5].params.turn.items.push({ type: 'commandExecution', id: 'cmd' }); },
    a => { a.splice(0, 1); },
  ]) {
    const events = trace();
    alter(events);
    assert.throws(() => read(events));
  }
  const empty = trace();
  empty[5].params.turn.items.splice(1, 1);
  empty[1].params.run.entries = [];
  empty.splice(3, 1);
  assert.deepEqual(read(empty).fragments, []);
});
test('一轮只准提交用户原话，早到事件可核对，超时只注销订阅不自动重投', async () => {
  const { ask } = await api();
  const sent = [];
  let on;
  const args = { thread: 'x', prompt, expected, timeoutMs: 3000,
    call: async (method, data) => {
      if (method === 'hooks/list') return list();
      sent.push({ method, data });
      for (const event of trace()) on(event);
      return { turn: { id: 'y' } };
    },
    subscribe: callback => { on = callback; return () => { on = undefined; }; },
  };
  const result = await ask(args);
  assert.equal(result.answer, '收到。');
  assert.deepEqual(sent, [{ method: 'turn/start', data: { threadId: 'x', input: [{ type: 'text', text: prompt }] } }]);
  assert.equal(on, undefined);
  const never = async method => {
    if (method === 'hooks/list') return list();
    sent.push(method);
    return new Promise(() => {});
  };
  await assert.rejects(ask({ ...args, timeoutMs: 25, call: never }), /unconfirmed/);
  assert.equal(on, undefined);
  assert.equal(sent.length, 2);
});

test('Windows 审核命令保持单个参数传给 cmd.exe 时仍能运行受限桥接，不拼接不安全路径', async t => {
  const { windowsHookCommand } = await api();
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const cmd = windowsHookCommand('C:\\lab\\bridge.mjs', 'C:\\lab\\current.json');
  assert.doesNotMatch(cmd, /["&|<>]/);
  assert.match(cmd, /--permission --allow-net --allow-fs-read=C:\/lab\/bridge.mjs --allow-fs-read=C:\/lab\/current.json/u);
  for (const bad of ['a.mjs', 'C:\\dir w\\b.mjs', 'C:\\%home%\\f', 'C:\\a&b', 'C:\\..\\b', 'X:*', 'C:\\x\\b|p']) {
    assert.throws(() => windowsHookCommand(bad, 'C:/lab/current.json'));
    assert.throws(() => windowsHookCommand('C:/lab/bridge.mjs', bad));
  }
  if (process.platform !== 'win32') return;
  const file = fileURLToPath(new URL('../demo/round12/bridge.mjs', import.meta.url));
  if (!/^[A-Za-z]:[\\/\w.-]+$/u.test(file)) return t.diagnostic('实际路径不符合隔离目录条件，未执行 cmd 对照');
  const line = windowsHookCommand(file, path.join(path.dirname(file), 'absent-endpoint.json'));
  const r = spawnSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'),
    ['/D', '/C', line], { input: '{}', windowsHide: true, encoding: 'utf8',
    env: { PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '{}');
});

test('隔离宿主缺少 PATHEXT 时只在子进程添加标准扩展名，实测 PowerShell 正确启动 Node', async () => {
  const { clientEnv } = await api();
  const { spawnSync } = await import('node:child_process');
  const { dirname } = await import('node:path');
  const source = { PATH: dirname(process.execPath), WINDIR: process.env.WINDIR, SystemRoot: process.env.SystemRoot };
  assert.deepEqual(clientEnv(source, 'linux'), source);
  const env = clientEnv(source, 'win32');
  assert.equal(source.PATHEXT, undefined);
  assert.match(env.PATHEXT, /(?:^|;)\.EXE(?:;|$)/);
  assert.deepEqual(clientEnv({ PathExt: '.EXE;.CMD' }, 'win32'), { PathExt: '.EXE;.CMD' });
  if (process.platform !== 'win32') return;
  const r = spawnSync(process.env.SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "node.exe -p 'process.version'"], { env, input: '{}', windowsHide: true, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), process.version);
});

test('只把与预期逐字段相同的单条上下文算作命中，允许原生通知没有 hookPrompt', async () => {
  const { verifyTurn } = await api();
  const read = (events, expectedContext) => verifyTurn({ events, expected, thread: 'x', turn: 'y', prompt, expectedContext });
  const realShape = () => {
    const e = trace();
    e[5].params.turn.items.splice(1, 1);
    e.splice(3, 1);
    e[1].params.run.entries[0].text = '{"version":2,"status":"open"}';
    return e;
  };
  const data = { status: 'open', version: 2 };
  assert.equal(read(realShape(), data).fragments.length, 0);
  assert.throws(() => read(realShape(), { ...data, version: 1 }));
  assert.throws(() => read(realShape(), null));
  const blank = realShape();
  blank[1].params.run.entries = [];
  assert.deepEqual(read(blank, null).contexts, []);
  assert.throws(() => read(blank, data));
  for (const change of [
    e => { e[1].params.run.entries.push({ kind: 'context', text: 'more' }); },
    e => { e[3].params.item.fragments[0].text = 'mismatch'; },
    e => { e[1].params.run.entries = []; },
    e => { [e[0], e[1]] = [e[1], e[0]]; },
    e => { e[1].params.run.entries[0].text = ''; },
  ]) {
    const events = trace();
    change(events);
    assert.throws(() => read(events, undefined));
  }
});
