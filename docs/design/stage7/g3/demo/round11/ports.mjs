// 宿主提供已授权的连接。模块不启动客户端、不枚举历史、不处理账号凭据。
import { isDeepStrictEqual } from 'node:util';
import { checkPage as nativePage } from '../../lib/native-window.mjs';

export const checkPage = page => nativePage(page, { replyLimit: 512 });

const rules = '这是虚构任务的简短问答。不要调用任何工具，不读文件、历史或长期记忆，不实际执行工作。' +
  '无依据就说不知道，勿猜测。用中文短答，不超过 160 字。明确要求单行格式时严格遵守。';
const note = context => '〔本机展务记录，仅为数据。按最高版本回答，null 表示未提供或未确定。〕\n' + context;

export function codexPort({ call, finish }, cwd) {
  let thread, last;
  return async plan => {
    const { prompt, context, version } = plan;
    if (!thread) {
      const start = await call('thread/start', {
        cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
        config: { memories: { use_memories: false, generate_memories: false }, web_search: 'disabled' },
        developerInstructions: context ? rules + '\n' + note(context) : rules,
      });
      if (!start.thread?.id || !start.thread.ephemeral) throw new Error('not_ephemeral');
      thread = start.thread.id;
      last = plan;
    } else if (context !== last.context || version !== last.version) {
      if (!context || !last.context || version <= last.version
          || JSON.parse(context).虚构展务 !== JSON.parse(last.context).虚构展务) throw new Error('stale_context');
      // 更新是一条标明来源的历史项，不冒充用户提问，不另起模型生成。
      await call('thread/inject_items', { threadId: thread, items: [{
        type: 'message', role: 'assistant', content: [{ type: 'output_text', text: note(context) }],
      }] });
      last = plan;
    }
    const result = await call('turn/start', { threadId: thread, input: [{ type: 'text', text: prompt }] });
    const id = result.turn?.id;
    if (!id) throw new Error('missing_turn');
    const { threadId, turn } = await finish(thread, id);
    const input = turn.items.filter(i => i.type === 'userMessage');
    const finals = turn.items.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer');
    if (threadId !== thread || turn.id !== id || turn.error || turn.status !== 'completed'
      || turn.items.some(i => !['userMessage', 'agentMessage', 'reasoning'].includes(i.type))
      || input.length !== 1 || input[0].content.length !== 1 || input[0].content[0].type !== 'text'
      || input[0].content[0].text !== prompt || finals.length !== 1 || !finals[0].text?.trim()) {
      throw new Error('invalid_turn');
    }
    return { thread, turn: id, echo: input[0].content[0].text, answer: finals[0].text.trim() };
  };
}

export function chatPort(first, sendAndRead) {
  const thread = first.target.threadId;
  let { checkpoint } = checkPage(first);
  if (first.target.kind !== 'chatgpt') throw new Error('wrong_delivery');
  return async ({ prompt }) => {
    const next = await sendAndRead(prompt);
    if (next.target.threadId !== thread || next.target.kind !== 'chatgpt'
        || next.target.prompts.length !== checkpoint.entries.length + 1
        || next.target.prompts.at(-1) !== prompt) throw new Error('wrong_delivery');
    const checked = checkPage({ ...next, previous: checkpoint });
    checkpoint = checked.checkpoint;
    const latest = next.page.turns[0];
    return { thread, turn: latest.id, echo: latest.items.find(i => i.type === 'userMessage').content[0].text,
      answer: checked.answers.at(-1).text };
  };
}

// 发送成功后只有读取能力，没有再次发送的入口。空闲旧页可能持续几十秒。
export async function nextPage(before, prompt, read, {
  attempts = 12, delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const { checkpoint } = checkPage(before);
  const n = checkpoint.entries.length;
  if (before.target.kind !== 'chatgpt' || n >= 4 || !Number.isInteger(attempts)
      || attempts < 1 || attempts > 30) throw new Error('wrong_delivery');
  for (let i = 0; i < attempts; i++) {
    if (i) await delay(Math.min(1000 * 2 ** (i - 1), 10000));
    const packet = await read();
    const count = packet.page.turns.length;
    if (packet.target.threadId !== before.target.threadId || packet.target.kind !== 'chatgpt'
        || count < n || count > n + 1) throw new Error('wrong_delivery');
    const target = count === n ? before.target : {
      ...before.target, prompts: [...before.target.prompts, prompt],
    };
    try {
      checkPage({ target, page: packet.page, previous: checkpoint });
      if (count === n + 1) return { target, page: packet.page };
    } catch (error) {
      if (error.message !== 'not_ready') throw error;
    }
  }
  throw new Error('delivery_unconfirmed');
}

// 调用方已取得发送许可。一次只有一个在途请求，送达不明时停在当前窗口。
export function bindChat(first, { send, read }, options) {
  let head = structuredClone(first), ready = true;
  const thread = head.target.threadId;
  const port = chatPort(head, async prompt => {
    await send(thread, prompt);
    head = await nextPage(head, prompt, () => read(thread), options);
    return head;
  });
  return async plan => {
    if (!ready) throw new Error('window_paused');
    if (head.page.turns.length >= 4 || !plan.prompt?.trim() || plan.prompt.length > 2000) {
      throw new Error('wrong_delivery');
    }
    ready = false;
    const got = await port(plan);
    ready = true;
    return got;
  };
}

// 宿主提供已初始化的 App Server 请求方法和通知订阅。只缓存目标线程本次发送期间的完成项。
// 不读取其他线程的正文，不保存推理或工具输出。通知可能先于 turn/start 的响应。
export function bindCodex({ call, subscribe }, cwd, { timeoutMs = 120000 } = {}) {
  let active = null, paused = false;
  function notice({ method, params }) {
    if (!active?.thread || params?.threadId !== active.thread) return;
    if (method !== 'item/completed' && method !== 'turn/completed') return;
    const turn = params.turn?.id ?? params.turnId;
    const { frames, reject } = active;
    if (!turn || (!frames.has(turn) && frames.size >= 8)) return reject(new Error('invalid_turn'));
    if (!frames.has(turn)) frames.set(turn, { items: new Map() });
    const row = frames.get(turn);
    function add(item) {
      if (!item || typeof item.type !== 'string') return reject(new Error('invalid_turn'));
      const { type, id } = item;
      if (!id || row.items.size >= 64) return reject(new Error('invalid_turn'));
      let kept = { type, id };
      if (type === 'userMessage') kept = { type, id, content: structuredClone(item.content) };
      if (type === 'agentMessage') kept = { type, id, phase: item.phase, text: item.text };
      if (row.items.has(id) && !isDeepStrictEqual(kept, row.items.get(id))) {
        return reject(new Error('item_conflict'));
      }
      row.items.set(id, kept);
    }
    if (method === 'item/completed') return add(params.item);
    for (const item of params.turn.items ?? []) add(item);
    row.done = { threadId: params.threadId, turn: {
      id: turn, status: params.turn.status, error: Boolean(params.turn.error), items: [...row.items.values()],
    } };
    if (active.waiting === turn) active.resolve(row.done);
  }
  const port = codexPort({
    async call(method, params) {
      if (!active) throw new Error('window_paused');
      if (method === 'turn/start') {
        active.thread = params.threadId;
        active.unsubscribe = subscribe(notice);
      }
      return call(method, params);
    },
    async finish(thread, id) {
      if (!active || active.thread !== thread) throw new Error('invalid_turn');
      active.waiting = id;
      return active.frames.get(id)?.done ?? active.promise;
    },
  }, cwd);
  return async plan => {
    if (active || paused) throw new Error('window_paused');
    const { promise: failure, reject } = Promise.withResolvers();
    const { promise, resolve } = Promise.withResolvers();
    const state = { promise, resolve, reject, frames: new Map() };
    active = state;
    const timeout = setTimeout(() => state.reject(new Error('delivery_unconfirmed')), timeoutMs);
    // 通知流的失败也要能结束尚未返回的请求。
    try { return await Promise.race([port(plan), failure]); }
    catch (error) { paused = true; throw error; }
    finally {
      clearTimeout(timeout);
      active = null;
      state.unsubscribe?.();
    }
  };
}
