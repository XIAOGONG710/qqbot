// 只接受宿主显式授予的 call/subscribe；不启动客户端、不设置信任、不发现聊天。
import { isDeepStrictEqual } from 'node:util';
import { need } from './ledger.mjs';
import { validHash, validKey } from '../round12/trust.mjs';

export function verifyHook(result, expected) {
  const entry = result?.data?.[0];
  need(result?.data?.length === 1 && entry?.cwd === expected.cwd
    && entry.errors?.length === 0 && entry.warnings?.length === 0 && entry.hooks?.length === 1, 'unexpected_project');
  const h = entry.hooks[0];
  need(validHash(expected.currentHash) && validKey(expected.key) && h.key === expected.key
    && expected.command && h.command === expected.command && expected.sourcePath && h.sourcePath === expected.sourcePath
    && h.currentHash === expected.currentHash && h.enabled === true && h.trustStatus === 'trusted'
    && h.source === 'project' && h.isManaged === false && h.eventName === 'userPromptSubmit'
    && h.handlerType === 'command' && h.async === false && h.matcher === null, 'not_reviewed');
  return { key: h.key, currentHash: h.currentHash, enabled: h.enabled };
}

// 不收集推理、工具输出、历史或旁路通知。只提取与本轮验证有关的项。
function pick(item) {
  const { type, id } = item;
  const out = { type, id };
  if (type === 'userMessage') out.content = item.content.map(i => ({ type: i.type, text: i.text }));
  if (type === 'agentMessage') Object.assign(out, { phase: item.phase, text: item.text });
  if (type === 'hookPrompt') out.fragments = item.fragments.map(f => ({ text: f.text, hookRunId: f.hookRunId }));
  return out;
}
function project({ method, params }) {
  const { threadId, turnId, turn, run } = params;
  if (method === 'turn/completed') return { method, params: { threadId, turn: {
    id: turn.id, status: turn.status, error: !!turn.error, items: (turn.items ?? []).map(pick),
  } } };
  if (method === 'item/completed') return { method, params: { threadId, turnId, item: pick(params.item) } };
  if (method === 'hook/started' || method === 'hook/completed') return { method, params: { threadId, turnId,
    run: { id: run.id, eventName: run.eventName, source: run.source, sourcePath: run.sourcePath,
      executionMode: run.executionMode, handlerType: run.handlerType, status: run.status,
      entries: (run.entries ?? []).map(e => ({ kind: e.kind, text: e.kind === 'context' ? e.text : null })) } } };
}
const turnOf = e => e.params.turn?.id ?? e.params.turnId;
export function verifyTurn({ events, expected, thread, turn, prompt, expectedContext }) {
  const own = events.filter(e => e.params.threadId === thread && turnOf(e) === turn);
  function one(method) {
    const matching = own.filter(e => e.method === method);
    need(matching.length === 1, 'missing_or_repeated_' + method);
    return matching[0].params;
  }
  const started = one('hook/started').run, ended = one('hook/completed').run;
  const final = one('turn/completed').turn;
  for (const h of [started, ended]) {
    need(h.id && h.source === 'project' && h.sourcePath === expected.sourcePath && h.eventName === 'userPromptSubmit'
      && h.handlerType === 'command' && h.executionMode === 'sync', 'wrong_hook');
  }
  const order = own.map(e => e.method);
  need(order.indexOf('hook/started') < order.indexOf('hook/completed') && order.at(-1) === 'turn/completed'
    && started.id === ended.id && started.status === 'running' && ended.status === 'completed'
    && ended.entries.length <= 1 && ended.entries.every(e => e.kind === 'context'
      && typeof e.text === 'string' && e.text.trim() && Buffer.byteLength(e.text) <= 8192), 'unconfirmed_hook');
  need(final.status === 'completed' && !final.error, 'incomplete_turn');
  const items = new Map();
  function add(item) {
    need(item.id && ['userMessage', 'hookPrompt', 'reasoning', 'agentMessage'].includes(item.type), 'unexpected_item');
    const part = pick(item);
    need(!items.has(item.id) || isDeepStrictEqual(items.get(item.id), part), 'item_conflict');
    items.set(item.id, part);
  }
  for (const e of own) if (e.method === 'item/completed') add(e.params.item);
  for (const item of final.items ?? []) add(item);
  const all = [...items.values()];
  const messages = all.filter(i => i.type === 'userMessage');
  const replies = all.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer');
  const pieces = all.filter(i => i.type === 'hookPrompt').flatMap(i => i.fragments);
  need(messages.length === 1 && isDeepStrictEqual(messages[0].content, [{ type: 'text', text: prompt }]), 'wrong_prompt');
  need(replies.length === 1 && replies[0].text?.trim() && replies[0].text.length <= 1800, 'invalid_answer');
  need(pieces.length <= 1 && pieces.every(p => p.hookRunId === ended.id && p.text?.trim()
    && p.text === ended.entries[0]?.text), 'wrong_context');
  // undefined 只核对事件结构。null 用于预计没有材料的对照，正例必须有且只有一条完全相同的记录。
  if (expectedContext !== undefined) {
    need(expectedContext === null ? ended.entries.length === 0 :
      ended.entries.length === 1 && isDeepStrictEqual(JSON.parse(ended.entries[0].text), expectedContext),
    'context_mismatch');
  }
  return { thread, turn, echo: messages[0].content[0].text, answer: replies[0].text.trim(),
    fragments: pieces.map(p => p.text), contexts: ended.entries.map(e => e.text) };
}

export async function ask({ call, subscribe, expected, thread, prompt, expectedContext, timeoutMs = 120000 }) {
  need(typeof thread === 'string' && thread && prompt?.trim() && prompt.length <= 512, 'wrong_request');
  const { promise, resolve, reject } = Promise.withResolvers();
  const events = [];
  let active = true, id, unsubscribe;
  const timer = setTimeout(() => reject(new Error('unconfirmed')), timeoutMs);
  function finish() {
    if (id && events.some(e => e.method === 'turn/completed' && turnOf(e) === id)) {
      resolve(verifyTurn({ events, expected, thread, turn: id, prompt, expectedContext }));
    }
  }
  async function execute() {
    verifyHook(await call('hooks/list', { threadId: thread }), expected);
    if (!active) return;
    unsubscribe = subscribe(msg => {
      if (!active || msg.params?.threadId !== thread) return;
      try {
        const event = project(msg);
        if (!event) return;
        need(events.length < 96, 'too_many_events');
        events.push(event);
        finish();
      } catch (e) { reject(e); }
    });
    const start = await call('turn/start', { threadId: thread, input: [{ type: 'text', text: prompt }] });
    if (!active) return;
    id = start.turn?.id;
    need(id, 'missing_turn');
    finish();
  }
  try {
    execute().catch(reject);
    return await promise;
  } finally {
    active = false;
    clearTimeout(timer);
    unsubscribe?.();
  }
}

// 仅生成隔离项目供审查的命令。Windows 单个 /C 参数内再嵌入引号可能导致程序未运行。
// 有空格、通配符或命令解释字符的路径直接拒绝，不猜测转义，不写任何配置。
export function windowsHookCommand(script, endpoint) {
  function local(value, extension) {
    need(typeof value === 'string', 'invalid_path');
    const p = value.replaceAll('\\', '/');
    need(/^[A-Za-z]:\/(?:[\w.-]+\/)*[\w.-]+$/u.test(p) && p.endsWith(extension)
      && p.split('/').every(part => !part.endsWith('.')), 'invalid_path');
    return p;
  }
  const file = local(script, '.mjs'), target = local(endpoint, '.json');
  return ['node.exe', '--permission', '--allow-net', '--allow-fs-read=' + file,
    '--allow-fs-read=' + target, file, '--endpoint', target].join(' ');
}

// 仅用于启动实验客户端的子环境。Windows PowerShell 缺这个变量时可能返回 0 但没有执行 node.exe。
export function clientEnv(env, platform = process.platform) {
  const child = { ...env };
  if (platform === 'win32') {
    const key = Object.keys(child).find(k => k.toUpperCase() === 'PATHEXT') ?? 'PATHEXT';
    if (!child[key]) child[key] = '.COM;.EXE;.BAT;.CMD';
    need(child[key].toUpperCase().split(';').includes('.EXE'), 'missing_exe');
  }
  return child;
}
