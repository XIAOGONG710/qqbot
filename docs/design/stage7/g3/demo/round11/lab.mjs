import { journal, digest } from './journal.mjs';
import { sourceEvents, selectTopic, correctionEvent, progressEvent } from './route.mjs';

const fail = code => ({ ok: false, code });
const valid = s => typeof s === 'string' && s.trim() && s.length <= 256;

// 只有这个已批准的模拟工作请求可以接纳模型返回的进度。普通回答永不回写。
export const workRequest = '那就算刚才那项待办也做完了。下一步从贴签、拍照里选一件，给我编个全新的 8 位大写十六进制工作回执。只写一行，保留竖线，替换占位词。工单号|刚完成的事项|下一步|工作回执';

function prepare(surface, text, state, isCorrection) {
  const { topic, version, done, next, due, history, key, receipt } = state;
  const facts = { 虚构展务: topic, 版本: version, 已完成: done, 下一步: next, 现行交期: due,
    经过: history, ...(receipt ? { 最新工作回执: receipt } : { 工单号: key }) };
  const context = isCorrection ? null : JSON.stringify(facts);
  // ChatGPT 的桌面发送方法只有一段可见文本。Codex App Server 的上下文与用户输入分开。
  const prompt = surface === 'chatgpt' && context
    ? text + '\n\n〔本轮虚构工作记录，null 表示未提供或未确定〕\n' + context : text;
  return Object.freeze({ prompt, context, version });
}

export async function createLab(source) {
  const db = await journal(sourceEvents(source));
  const threads = new Set([source.target.threadId]);
  function connect(surface, deliver) {
    if (!['codex', 'chatgpt'].includes(surface) || typeof deliver !== 'function') throw new Error('invalid_window');
    const seen = new Set();
    let focus, bound, busy = false;
    async function ask(text) {
      if (busy) return fail('busy');
      const topic = selectTopic(text, focus);
      focus = undefined;
      if (!topic) return fail('need_topic');
      const work = text === workRequest;
      if (work && (surface !== 'codex' || topic !== '溪桥展')) return fail('unsupported_work');
      const confirm = surface === 'chatgpt' && correctionEvent(text, topic, 'candidate');
      busy = true;
      try {
        const result = await db.whileCurrent(topic, async current => {
          const { state } = current;
          if (work && state.receipt) throw new Error('already_done');
          if (confirm && state.due !== null) throw new Error('date_already_set');
          const plan = prepare(surface, text, state, !!confirm);
          const reply = await deliver(plan);
          if (!valid(reply?.thread) || !valid(reply.turn) || seen.has(reply.turn)
              || (bound ? bound !== reply.thread : threads.has(reply.thread))
              || reply.echo !== plan.prompt || typeof reply.answer !== 'string'
              || !reply.answer.trim() || reply.answer.length > 1800) throw new Error('invalid_reply');
          bound = reply.thread;
          threads.add(bound);
          seen.add(reply.turn);
          const ref = digest([surface, bound, reply.turn, plan.prompt, reply.answer]);
          const change = work ? progressEvent(reply.answer, ref)
            : confirm ? correctionEvent(reply.echo, topic, ref) : null;
          return { current, change, answer: reply.answer };
        });
        if (!result.ok) return fail(result.code);
        const { current, change, answer } = result.value;
        const version = change ? await db.append(change, current) : current.state.version;
        focus = topic;
        return { ok: true, version, answer };
      } finally { busy = false; }
    }
    return Object.freeze({ ask });
  }
  // 适配官方 UserPromptSubmit 的输入输出。需由已获准的宿主持有绑定，不自行装钩或搜索会话。
  function bindSubmit({ session, cwd }) {
    if (!valid(session) || !valid(cwd) || threads.has(session)) throw new Error('invalid_window');
    threads.add(session);
    const seen = new Set();
    let focus, busy = false;
    return async input => {
      if (input?.hook_event_name !== 'UserPromptSubmit' || input.session_id !== session
          || input.cwd !== cwd || input.agent_id != null || !valid(input.turn_id)
          || seen.has(input.turn_id) || busy) return {};
      seen.add(input.turn_id);
      const topic = selectTopic(input.prompt, focus);
      focus = undefined;
      if (!topic || input.prompt === workRequest || correctionEvent(input.prompt, topic, 'candidate')) return {};
      busy = true;
      try {
        const r = await db.whileCurrent(topic, ({ state }) => prepare('codex', input.prompt, state, false).context);
        if (!r.ok) return {};
        focus = topic;
        return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: r.value } };
      } finally { busy = false; }
    };
  }
  return Object.freeze({ connect, bindSubmit, inspect: db.inspect, close: db.close, restart: db.restart });
}
