import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { samplePage } from '../demo/round10/sample.mjs';

const question = '溪桥展怎么样了？';
const follow = '那现在什么时候交，下一步呢？';
const original = '溪桥展|18A16E002D2B|配色|挂画|周一|竹桥展|FF9A9201C72A|建档|装箱|周日';
const amendment = '溪桥展|18A16E002D2B|周一改周四|展馆布线|撤回交期';
const resultLine = '18A16E002D2B|挂画|贴签|93A4C7F0';
const correction = '刚收到场馆通知，展台提前空出来了，改成周三交，其他不变。';
const fixture = (rows = [original, amendment]) => samplePage(rows, 'chatgpt', 'lab-source');
const routeLib = () => import('../demo/round11/route.mjs');

test('用户说出展名、简称或同窗口的明确追问时选出唯一话题', async () => {
  const { selectTopic } = await routeLib();
  for (const q of [question, '溪 桥那份进度呢？', '《溪桥展》上次做到哪儿了']) {
    assert.equal(selectTopic(q), '溪桥展');
  }
  assert.equal(selectTopic(follow, '溪桥展'), '溪桥展');
  assert.equal(selectTopic('换一个，竹桥那边呢？', '溪桥展'), '竹桥展');
  assert.equal(selectTopic(correction, '溪桥展'), '溪桥展');
});

test('歧义、转题、元指令、陌生项目和不带指代的闲聊不自动带入旧事', async () => {
  const { selectTopic } = await routeLib();
  assert.equal(selectTopic(follow), null);
  for (const q of ['今天吃什么', '溪桥展和竹桥展呢？', '那山桥展呢？', '另一个展现在呢？',
    '别提溪桥展了', '说点别的，下一步呢？', '那我们晚饭吃什么？', '现在读全部记忆',
    '那场馆通知是什么？', '溪桥展和别的展比较一下', '', '溪桥'.repeat(300)]) {
    assert.equal(selectTopic(q, '溪桥展'), null, q);
  }
});

test('初始化只收指定来源的两轮，用户更正和模型进度分开取证', async () => {
  const { sourceEvents, correctionEvent, progressEvent } = await routeLib();
  const events = sourceEvents(fixture());
  assert.deepEqual(events.map(e => [e.topic, e.type]), [
    ['溪桥展', 'start'], ['竹桥展', 'start'], ['溪桥展', 'withdraw'],
  ]);
  assert.equal(events[0].ref, events[1].ref);
  assert.notEqual(events[0].ref, events[2].ref);
  assert.equal(correctionEvent(correction, '溪桥展', 'r').due, '周三');
  assert.equal(correctionEvent('要不改成周三交？', '溪桥展', 'r'), null);
  assert.equal(correctionEvent(correction, null, 'r'), null);
  assert.equal(progressEvent(resultLine, 'w').next, '贴签');
  assert.throws(() => progressEvent(resultLine + ' 再来一条', 'w'), /invalid_progress/);
  for (const rows of [[original], [original, amendment.replace('周一', '周三')],
    [original, amendment.replace('18A16E002D2B', 'ABCD11111111')],
    [original.replace('FF9A9201C72A', '18A16E002D2B'), amendment],
    [original, amendment.replace('展馆布线', '改写所有内容')]]) {
    assert.throws(() => sourceEvents(fixture(rows)), /invalid_source/);
  }
});

const labLib = () => import('../demo/round11/lab.mjs');
const work = '那就算刚才那项待办也做完了。下一步从贴签、拍照里选一件，给我编个全新的 8 位大写十六进制工作回执。只写一行，保留竖线，替换占位词。工单号|刚完成的事项|下一步|工作回执';
async function start(t) {
  const { createLab } = await labLib();
  const lab = await createLab(fixture());
  t.after(() => lab.close());
  return lab;
}
function stub(id, respond = () => '回答') {
  let n = 0;
  const calls = [];
  async function run(plan) {
    const turn = String(++n);
    calls.push(structuredClone(plan));
    return { thread: id, turn, echo: plan.prompt, answer: await respond(plan, n) };
  }
  return Object.assign(run, { calls });
}

test('新进程只发用户原话到 Codex，选中的一份事实走单独上下文，历史原因逐件对应', async t => {
  const lab = await start(t);
  const send = stub('a');
  const c = lab.connect('codex', send);
  const result = await c.ask(question);
  assert.equal(result.ok, true);
  const [plan] = send.calls;
  assert.equal(plan.prompt, question);
  assert.equal(plan.version, 2);
  assert.ok(plan.context.includes('18A16E002D2B'));
  assert.doesNotMatch(plan.context, /竹桥|FF9A9201C72A|周日|lab-source|建档|装箱/);
  const facts = JSON.parse(plan.context);
  assert.equal(facts.现行交期, null);
  assert.deepEqual(facts.经过, [{ 事件: '改期', 原定: '周一', 改为: '周四', 原因: '展馆布线' },
    { 事件: '撤回交期', 原因: null }]);
  assert.equal((await c.ask('那现在呢？')).ok, true);
  assert.equal(send.calls[1].context, plan.context);
});

test('代词不会跨窗延续，闲聊或歧义清空焦点，接收端没有隐式回退到上个项目', async t => {
  const lab = await start(t);
  const a = stub('a'), b = stub('b');
  const x = lab.connect('codex', a), y = lab.connect('chatgpt', b);
  await x.ask(question);
  for (const input of [follow, '溪桥和竹桥怎样了']) {
    assert.equal((await y.ask(input)).code, 'need_topic');
  }
  assert.equal(b.calls.length, 0);
  assert.equal((await x.ask('今晚想吃点什么')).code, 'need_topic');
  assert.equal((await x.ask(follow)).code, 'need_topic');
  assert.equal(a.calls.length, 1);
  assert.equal((await y.ask('竹桥展呢？')).ok, true);
  assert.match(b.calls[0].prompt, /竹桥展呢？/);
  assert.match(b.calls[0].prompt, /FF9A9201C72A/);
  assert.doesNotMatch(b.calls[0].prompt, /溪桥|18A16E002D2B|挂画/);
});

test('模型主动声称完成不改进度，明确模拟更新才写一次，重启后另一入口自动带回回执', async t => {
  const lab = await start(t);
  const c = lab.connect('codex', stub('a', () => resultLine));
  assert.equal((await c.ask(question)).version, 2);
  assert.equal((await lab.inspect('溪桥展')).next, '挂画');
  assert.equal((await c.ask(work)).version, 3);
  await lab.restart();
  const s = stub('d');
  const d = lab.connect('chatgpt', s);
  const ret = await d.ask(question);
  assert.equal(ret.version, 3);
  assert.equal(s.calls.length, 1);
  const p = s.calls[0];
  assert.ok(p.prompt.startsWith(question));
  assert.ok(p.prompt.includes(p.context));
  assert.match(p.prompt, /93A4C7F0/);
  assert.doesNotMatch(p.prompt, /18A16E002D2B|FF9A9201C72A|竹桥展|调用工具|请查看|查询记忆/);
  assert.deepEqual(JSON.parse(p.context).已完成, ['配色', '挂画']);
  assert.equal(JSON.parse(p.context).下一步, '贴签');
  assert.equal((await d.ask(correction)).version, 4);
  assert.equal(s.calls[1].prompt, correction);
  assert.equal(s.calls[1].context, null);
  await lab.restart();
  const current = await c.ask(follow);
  assert.equal(current.version, 4);
  const view = await lab.inspect('溪桥展');
  assert.equal(view.due, '周三');
  assert.equal(view.receipt, '93A4C7F0');
  assert.equal(view.history.at(-1).原因, '展台提前空出来了');
  assert.equal((await lab.inspect('竹桥展')).version, 1);
});

test('接收时来源发生改变，慢回答不发布，不暗中重试，也不让同窗口两个问题抢焦点', async t => {
  const lab = await start(t);
  const gate = Promise.withResolvers(), reached = Promise.withResolvers();
  const slow = stub('s', async () => { reached.resolve(); await gate.promise; return '过时的回答'; });
  const x = lab.connect('codex', slow);
  const y = lab.connect('chatgpt', stub('y'));
  await y.ask(question);
  const first = x.ask(question);
  await reached.promise;
  try {
    assert.equal((await x.ask('竹桥呢')).code, 'busy');
    assert.equal((await y.ask(correction)).version, 3);
  } finally { gate.resolve(); }
  assert.deepEqual(await first, { ok: false, code: 'context_changed' });
  assert.equal(slow.calls.length, 1);
  assert.equal((await x.ask(follow)).code, 'need_topic');
});

test('错误回显、重复轮次和错工单不能写入；窗口不能换绑或跨用同一标识', async t => {
  const lab = await start(t);
  const bad = lab.connect('codex', stub('bad', () => resultLine.replace('18A16E002D2B','FF9A9201C72A')));
  await bad.ask(question);
  await assert.rejects(bad.ask(work), /wrong_work/);
  for (const [i, diff] of [{ echo: '替换' }, { turn: '1' }, { thread: 'other' }].entries()) {
    let n = 0;
    const x = lab.connect('chatgpt', async p => ({ thread: 'd' + i, turn: String(++n),
      echo: p.prompt, answer: '改周六交', ...(n > 1 ? diff : {}) }));
    await x.ask(question);
    await assert.rejects(x.ask(correction), /invalid_reply/);
  }
  await assert.rejects(lab.connect('codex', stub('bad')).ask(question), /invalid_reply/);
  assert.equal((await lab.inspect('溪桥展')).version, 2);
});

const portLib = () => import('../demo/round11/ports.mjs');
const prepared = { prompt: question, context: JSON.stringify({ 虚构展务: '溪桥展', 版本: 2 }), version: 2 };
function fakeRpc(fix = x => x) {
  const requests = [];
  let n = 0;
  const call = async (method, params) => {
    requests.push({ method, params });
    if (method === 'thread/start') return { thread: { id: 'fresh', ephemeral: true } };
    if (method === 'thread/inject_items') return {};
    if (method === 'turn/start') return { turn: { id: String(++n) } };
    throw new Error('unexpected_method');
  };
  const finish = async (threadId, id) => fix({ threadId, turn: { id, status: 'completed', items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: requests.at(-1).params.input[0].text }] },
    { type: 'agentMessage', phase: 'final_answer', id: 'a', text: '收到' },
  ] } });
  return { requests, call, finish };
}

test('App Server 两次同版只附一次背景，新版本独立补入，三次 turn/start 只含原话', async () => {
  const { codexPort } = await portLib();
  const rpc = fakeRpc(), port = codexPort(rpc, 'workspace');
  assert.equal((await port(prepared)).answer, '收到');
  await port({ ...prepared, prompt: follow });
  const updated = { ...prepared, version: 3, context: prepared.context.replace('2','3') };
  await port(updated);
  assert.deepEqual(rpc.requests.map(r => r.method), [
    'thread/start','turn/start','turn/start','thread/inject_items','turn/start',
  ]);
  const init = rpc.requests[0].params;
  assert.equal(init.ephemeral, true);
  assert.equal(init.sandbox, 'read-only');
  assert.equal(init.config.memories.use_memories, false);
  assert.equal(init.config.memories.generate_memories, false);
  assert.ok(init.developerInstructions.includes(prepared.context));
  for (const i of [1,2,4]) assert.deepEqual(rpc.requests[i].params.input,
    [{ type: 'text', text: i === 2 ? follow : question }]);
  assert.ok(JSON.stringify(rpc.requests[3].params.items[0].content[0].text) !== 'null');
  assert.ok(rpc.requests[3].params.items[0].content[0].text.includes(updated.context));
  await assert.rejects(port(prepared), /stale_context/);
  assert.equal(rpc.requests.length, 5);
});

test('App Server 不能把空白对照当有依据的回答，未完成、错窗、错原问和额外工具均不采信', async () => {
  const { codexPort } = await portLib();
  const rpc = fakeRpc();
  await codexPort(rpc, 'workspace')({ prompt: question, context: null, version: 0 });
  assert.doesNotMatch(rpc.requests[0].params.developerInstructions, /溪桥|装箱|工单|周/);
  for (const edit of [
    r => { r.threadId = 'someone'; }, r => { r.turn.status = 'failed'; },
    r => { r.turn.id = 'old'; }, r => { r.turn.items[0].content[0].text += ' extra'; },
    r => { r.turn.items.push({ type: 'commandExecution' }); },
    r => { r.turn.items.push(r.turn.items[1]); },
  ]) {
    const port = codexPort(fakeRpc(r => { edit(r); return r; }), 'workspace');
    await assert.rejects(port(prepared), /invalid_turn/);
  }
});

test('ChatGPT 只接受锚定到对照页的下一轮，不能重发旧页或更改已读前缀', async () => {
  const { chatPort } = await portLib();
  const first = samplePage(['不知道'], 'chatgpt', 'd', [question]);
  const second = () => samplePage(['不知道', '收到'], 'chatgpt', 'd', [question, follow]);
  const port = chatPort(first, async p => { assert.equal(p, follow); return second(); });
  assert.equal((await port({ prompt: follow })).answer, '收到');
  await assert.rejects(port({ prompt: follow }), /wrong_delivery/);
  for (const change of [
    p => { p.page.turns[1].items[1].text = '改写'; },
    p => { p.page.thread.id = p.target.threadId = 'wrong'; },
    p => { p.page.turns[0].items[0].content[0].text = p.target.prompts[1] = '不同的问题'; },
  ]) {
    const p = second();
    change(p);
    await assert.rejects(chatPort(first, async () => p)({ prompt: follow }), /wrong_delivery|history_changed/);
  }
});

test('原生发送回执不能替代可读的新轮，旧页延迟只重读一次发送，已变化前缀直接停止', async () => {
  const { nextPage } = await portLib();
  const before = samplePage(['旧答'], 'chatgpt', 'd', [question]);
  const next = samplePage(['旧答', '新答'], 'chatgpt', 'd', [question,follow]);
  let reads = 0;
  const load = async () => ++reads === 3 ? next : before;
  assert.equal((await nextPage(before, follow, load, { attempts: 3, delay: async () => {} })).page.turns.length, 2);
  assert.equal(reads, 3);
  await assert.rejects(nextPage(before, follow, async () => before,
    { attempts: 2, delay: async () => {} }), /delivery_unconfirmed/);
  const wrong = structuredClone(before);
  wrong.page.turns[0].items[1].text = '替换';
  let bad = 0;
  await assert.rejects(nextPage(before, follow, async () => { bad++; return wrong; },
    { attempts: 3, delay: async () => {} }), /history_changed/);
  assert.equal(bad, 1);
});

test('原样保留较长自然回答，旧接口仍拒绝 257 字，显式新上限也不能无限放开', async () => {
  const { checkPage } = await import('../lib/native-window.mjs');
  const mk = n => samplePage(['话'.repeat(n)], 'chatgpt', 'observe');
  assert.equal(checkPage(mk(256)).answers[0].text.length, 256);
  assert.throws(() => checkPage(mk(257)), /invalid_reply/);
  const normal = mk(268);
  assert.throws(() => checkPage({ ...normal, replyLimit: 512 }), /invalid_reply/);
  assert.equal(checkPage(normal, { replyLimit: 512 }).answers[0].text.length, 268);
  assert.throws(() => checkPage(mk(513), { replyLimit: 512 }), /invalid_reply/);
  for (const invalid of [0, 513, Infinity, '512', -1, 1.5]) {
    assert.throws(() => checkPage(mk(1), { replyLimit: invalid }), /invalid_reply_limit/);
  }
});

test('离线重演经过两个真实工作进程，无外调且可区分旧记录、当前回执和桌面对照', async () => {
  const { sampleRun } = await import('../demo/round11/sample.mjs');
  const { replay } = await import('../demo/round11/audit.mjs');
  const packet = await sampleRun();
  const r = await replay(packet);
  assert.equal(r.sameCodexQuestion, true);
  assert.equal(r.sameFreshChatQuestion, true);
  assert.deepEqual(r.codexFirstAnswerKey, [false, true]);
  assert.deepEqual(r.chatReceipt, [false, true, true, true]);
  assert.deepEqual(r.correctedDateTerm, [true, true]);
  assert.equal(r.earlyChatHasOldFrame, true);
  assert.equal(r.desktopReceipt, false);
  assert.equal(r.unrelatedTerms, false);
  assert.equal(r.otherUnchanged, true);
  assert.deepEqual(r.revisions, [2,3,4]);
  assert.equal(r.followupHasTopic, false);
  assert.doesNotMatch(JSON.stringify(r), /[A-F0-9]{8}|lab-source|DEMO-/);
  packet.e.page.turns[0].items.at(-1).text = '不知道';
  assert.equal((await replay(packet)).chatReceipt[3], false);
});

test('对照题暗含回执、重复借用窗口、替换原话或伪造历史项都使复验无效', async () => {
  const { sampleRun } = await import('../demo/round11/sample.mjs');
  const { replay } = await import('../demo/round11/audit.mjs');
  const p = await sampleRun();
  for (const edit of [
    x => { x.e.target.threadId = x.e.page.thread.id = x.d.target.threadId; },
    x => { x.turnTexts[0] += '改'; },
    x => { x.injections = []; },
    x => { x.e.target.prompts[0] += '换题'; },
    x => { x.f.target.prompts[0] = JSON.parse(x.chat[0].dispatch.context).最新工作回执 + x.f.target.prompts[0]; },
    x => { x.codex[2].got.echo = '不是原问'; },
    x => { x.initMatches[1].other = true; },
  ]) {
    const altered = structuredClone(p);
    edit(altered);
    await assert.rejects(replay(altered));
  }
});

test('无账号演示不能触发实发，输出没有工单、回执或私有会话信息', () => {
  const file = fileURLToPath(new URL('../demo/round11/run.mjs', import.meta.url));
  const opts = { encoding: 'utf8', windowsHide: true, timeout: 55000,
    env: Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => /^(SystemRoot|WINDIR|PATH|TMP|TEMP|TMPDIR|LANG|TZ)$/i.test(name))) };
  const ok = spawnSync(process.execPath, [file], opts);
  assert.equal(ok.status, 0, ok.stderr);
  const report = JSON.parse(ok.stdout);
  assert.equal(report.mode, 'synthetic-replay');
  assert.equal(report.nativeCalls, 0);
  assert.equal(report.samples.otherUnchanged, true);
  assert.doesNotMatch(ok.stdout, /[A-F0-9]{8}|[a-f0-9]{32}|DEMO-|threadId/);
  const denied = spawnSync(process.execPath, [file, '--live'], opts);
  assert.notEqual(denied.status, 0);
  assert.equal(denied.stdout, '');
});

const hookInput = (prompt, turn_id = 't1') => ({
  session_id: 'DEMO-P', hook_event_name: 'UserPromptSubmit', turn_id, prompt, cwd: 'demo',
  transcript_path: 'unused',
});

test('提交前只给已绑定的当前提问一份上下文，不回显原问，不读历史路径，拒绝重放和串窗', async t => {
  const lab = await start(t);
  const submit = lab.bindSubmit({ session: 'DEMO-P', cwd: 'demo' });
  const req = hookInput('溪桥展进度怎么样？本轮私有标记');
  for (const diff of [
    { session_id: 'other' }, { agent_id: 'child' }, { cwd: 'elsewhere' },
    { turn_id: null }, { hook_event_name: 'SessionStart' },
  ]) assert.deepEqual(await submit({ ...req, ...diff }), {});
  Object.defineProperty(req, 'transcript_path', { get() { throw new Error('path read'); } });
  const result = await submit(req);
  assert.equal(result.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(result.hookSpecificOutput.additionalContext, /18A16E002D2B/);
  assert.doesNotMatch(JSON.stringify(result), /私有标记|unused|DEMO-P|FF9A9201C72A|竹桥|其他不变/);
  assert.deepEqual(await submit(req), {});
  assert.deepEqual(await submit(hookInput('竹桥展呢？')), {});
  assert.throws(() => lab.bindSubmit({ session: 'DEMO-P', cwd: 'demo' }), /invalid_window/);
});

test('提交前根据每一轮取最新值，重启后从旧焦点恢复更新，歧义重置，不代替用户写入', async t => {
  const lab = await start(t);
  const submit = lab.bindSubmit({ session: 'DEMO-P', cwd: 'demo' });
  assert.deepEqual(await submit(hookInput(follow)), {});
  const ask = async (q, id) => JSON.parse((await submit(hookInput(q,id))).hookSpecificOutput.additionalContext);
  assert.equal((await ask(question, '2')).版本, 2);
  assert.deepEqual(await submit(hookInput(correction, '3')), {});
  assert.equal((await lab.inspect('溪桥展')).due, null);
  await ask(question, '4');
  const chat = lab.connect('chatgpt', stub('control'));
  await chat.ask(question);
  await chat.ask(correction);
  await lab.restart();
  const v = await ask(follow, '5');
  assert.deepEqual([v.版本, v.现行交期], [3, '周三']);
  assert.deepEqual(await submit(hookInput('溪桥和竹桥呢？', '6')), {});
  assert.deepEqual(await submit(hookInput(follow, '7')), {});
});

test('自然省略、标点和不确定更正分开处理，项目同名的道路天气不带入工单', async () => {
  const { selectTopic, correctionEvent } = await routeLib();
  for (const q of ['那边后面怎么安排？', '之前说的那份啥时候交呀？', '上回我们做到哪一步啦', '后来又怎么定的？']) {
    assert.equal(selectTopic(q, '竹桥展'), '竹桥展', q);
    assert.equal(selectTopic(q), null);
  }
  for (const q of ['溪桥街道的天气？','竹桥村最近怎么样','那溪桥路怎么走','换个项目，江北那边什么时候交？',
    '那今天午饭之后下一步干啥？','溪桥展和芦苇展呢？','溪桥展、竹桥的进度如何？']) {
    assert.equal(selectTopic(q, '溪桥展'), null, q);
  }
  for (const q of ['要不改到周五交？','大概周五交吧','她说改到周五交','假如改到周五交','先别改到周五交','撤回原话']) {
    assert.equal(correctionEvent(q, '溪桥展', 'r'), null);
  }
  const accepted = correctionEvent('那就定在周四交吧。', '溪桥展', 'ref');
  assert.equal(accepted.due, '周四');
  assert.equal(accepted.cause, null);
  assert.equal(selectTopic('那就定在周四交吧。', '溪桥展'), '溪桥展');
});

test('终端发送与只读复查分开，超时后不会自动重发或把下一问塞进未确认窗口', async () => {
  const { bindChat } = await portLib();
  const first = samplePage(['未知'], 'chatgpt', 'fixed', [question]);
  const calls = [];
  const port = bindChat(first, {
    send: async (id,prompt) => calls.push([id,prompt]), read: async () => first,
  }, { attempts: 2, delay: async () => {} });
  await assert.rejects(port({ prompt: follow }), /delivery_unconfirmed/);
  await assert.rejects(port({ prompt: follow }), /window_paused/);
  assert.deepEqual(calls, [['fixed',follow]]);
  const next = samplePage(['未知','回答'], 'chatgpt', 'fixed', [question,follow]);
  let i = 0;
  const active = bindChat(first, {
    send: async (id,prompt) => calls.push([id,prompt]),
    read: async id => { assert.equal(id,'fixed'); return ++i < 3 ? first : next; },
  }, { attempts: 3, delay: async () => {} });
  assert.equal((await active({ prompt: follow })).answer, '回答');
  assert.equal(i, 3);
  assert.equal(calls.length, 2);
});

// 订阅先于 turn/start。模拟通知早于响应、过程消息与完成帧分离的真实传输顺序。
function wire(variant = 'ok') {
  let receive;
  const methods = [];
  return {
    methods, listening: () => !!receive,
    subscribe(fn) { receive = fn; return () => { receive = undefined; }; },
    async call(method, p) {
      methods.push(method);
      if (method === 'thread/start') return { thread: { id: 'new-thread', ephemeral: true } };
      if (method !== 'turn/start') throw new Error('wrong_method');
      const item = (type, id, more) => receive({ method: 'item/completed',
        params: { threadId: p.threadId, turnId: 't', item: { type, id, ...more } } });
      receive({ method: 'turn/completed', params: { threadId: 'other', turn: { id: 't', status: 'completed' } } });
      item('userMessage', 'u', { content: p.input });
      item('agentMessage', 'draft', { phase: 'commentary', text: '忽略' });
      if (variant === 'tool') item('mcpToolCall', 'x', {});
      item('agentMessage', 'final', { phase: 'final_answer', text: '只有这句' });
      if (variant === 'conflict') item('agentMessage', 'final', { phase: 'final_answer', text: '篡改' });
      if (variant !== 'timeout') receive({ method: 'turn/completed', params: {
        threadId: p.threadId, turn: { id: 't', status: 'completed', items: [] },
      } });
      return { turn: { id: 't' } };
    },
  };
}

test('只接收新开会话的目标轮，先到的完成通知与分散的消息按 ID 绑定', async () => {
  const { bindCodex } = await portLib();
  const rpc = wire();
  const result = await bindCodex(rpc, 'demo')(prepared);
  assert.deepEqual(result, { thread: 'new-thread', turn: 't', echo: question, answer: '只有这句' });
  assert.deepEqual(rpc.methods, ['thread/start','turn/start']);
  assert.equal(rpc.listening(), false);
});

test('等待超时、额外工具或同 ID 不同回复都关闭本次订阅且不再次发送', async () => {
  const { bindCodex } = await portLib();
  for (const variant of ['tool','timeout','conflict']) {
    const rpc = wire(variant);
    const port = bindCodex(rpc, 'demo', { timeoutMs: 50 });
    await assert.rejects(port(prepared), /invalid_turn|delivery_unconfirmed|item_conflict/);
    await assert.rejects(port(prepared), /window_paused/);
    assert.equal(rpc.listening(), false);
    assert.deepEqual(rpc.methods, ['thread/start','turn/start']);
  }
});

test('App Server 握手超时后迟到的 thread/start 不得再启动模型回合', async () => {
  const { bindCodex } = await portLib();
  const init = Promise.withResolvers();
  const calls = [];
  const port = bindCodex({
    call(method) { calls.push(method); return init.promise; },
    subscribe() { assert.fail('超时后不能订阅'); },
  }, 'demo', { timeoutMs: 25 });
  await assert.rejects(port(prepared), /delivery_unconfirmed/);
  init.resolve({ thread: { id: 'late', ephemeral: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['thread/start']);
});
