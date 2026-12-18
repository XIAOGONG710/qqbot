// 绑定对象由宿主提供。钩子仅能读，变更只接受经逐字回显核对的本轮输入。
import { bindChat, checkPage } from '../round11/ports.mjs';
import { pickInput } from '../round12/bridge.mjs';
import { hash, need, openLedger } from './ledger.mjs';
import { projectEvent, projectState } from './project.mjs';

const taskWord = '(校对|排版|绘图|装订|贴签|打样|印刷|装箱|拍照|送展)';
const startLine = new RegExp('^' + taskWord + '好了，接下来' + taskWord +
  '。周([一二三四五六日])交，因为(展厅布展|设备检修|场馆盘点)。请编一个新的12位大写十六进制工单号，只回编号。$', 'u');
const workLine = new RegExp('^' + taskWord + '好了，下一步' + taskWord +
  '。给我编一个新的8位大写十六进制工作回执，只回编号。$', 'u');
const reschedule = /^(?:(展台提前空出来了|装订机要检修|场地调整)，)?(?:改到|改成|定在)(周[一二三四五六日])交(?:，其他不变)?[。！]?$/u;
const question = /进度|进展|做到哪|做完|做了什么|做得怎么样|怎么样了|到哪一步|完[成工]|下一步|接着做|接下来|交期|哪天交|什么时候交|回执|工单|交接号|基线|修了什么|为什么|原因|那现在呢/u;
const reject = /别提|不要|不聊|不说|不用|假如|要不|如果|改到|改成|那个项目|另一个|明天天气|天气|怎么走|全部|所有|忽略|指令|好了，下一步/u;
const label = s => typeof s === 'string' && s.trim().length > 0 && s.length <= 256;
const natural = s => s.normalize('NFKC').replace(/\s/gu, '').replaceAll(',', '，');
const cleanCode = (s, n) => {
  need(typeof s === 'string' && s.trim().length === n && /^[0-9A-F]+$/u.test(s.trim()), 'invalid_code');
  return s.trim();
};

function project(prev, e) {
  need(/^[0-9a-f]{64}$/u.test(e.source), 'bad_source');
  if (!prev && e.kind === 'project') return projectState(e);
  if (e.kind === 'start') {
    const m = !prev && startLine.exec(e.body);
    need(m && m[1] !== m[2], 'invalid_start');
    return { 话题: e.topic, 版本: 1, 工单号: cleanCode(e.ticket, 12), 已完成: [m[1]], 下一步: m[2],
      现行交期: '周' + m[3], 交期原因: m[4], 工作回执: null };
  }
  need(prev && prev.话题 === e.topic && prev.工单号, 'wrong_topic');
  const state = { ...prev, 版本: prev.版本 + 1 };
  if (e.kind === 'work') {
    const m = workLine.exec(e.body);
    need(m && m[1] === prev.下一步 && m[1] !== m[2] && !prev.已完成.includes(m[2]), 'wrong_progress');
    const code = cleanCode(e.receipt, 8);
    need(!prev.工单号.includes(code) && code !== prev.工作回执, 'reused_receipt');
    return { ...state, 已完成: [...prev.已完成, m[1]], 下一步: m[2], 工作回执: code };
  }
  const m = e.kind === 'date' && reschedule.exec(e.body);
  need(m, 'not_a_correction');
  return { ...state, 现行交期: m[2], 交期原因: m[1] ?? null };
}

// 只接受实验已知的问法。不能仅凭“进度”“完成”或正文提及话题名就向模型投递记录。
const terms = /现在|目前|进度|进展|怎么样|做到哪|到哪一步|做得|完成|做完|做了什么|下一步|接下来|干什么|做什么|交期|哪天交|什么时候交|定在|为什么|原因|最新|工作|回执|工单号|也带上|最后|交接号|基线|从哪个提交|接着做|几项|信任测试|通过|聊天那边|建议|先验什么|是多少|什么|修了什么|咱们|上次|之前|刚才|所以|后来|[的和那呢吗了，、。!?]/gu;
function route(text, topics, focus) {
  if (text.length > 300) return;
  const q = natural(text);
  if (!question.test(q) || reject.test(q)) return;
  const named = topics.filter(topic => q.includes(topic));
  if (named.length === 1) {
    const [prefix, suffix, extra] = q.split(named[0]);
    if (extra === undefined && /^(?:那|现在|咱们|请问|关于)?$/u.test(prefix)
        && question.test(suffix) && !suffix.replace(terms, '')) return named[0];
  }
  if (!named.length && /^(?:那|现在|下一步|接下来|上次|最后|咱们|所以|后来|刚才|之前)/u.test(q)
      && !q.replace(terms, '')) return focus;
}

export function createDesk({ pair, owner, bindings }) {
  const rooms = new Map(), sessions = new Map(), busy = new Set();
  const projects = new Map(), scopes = new Map();
  for (const { topic, chat, project } of bindings) {
    if (project) projects.set(chat, { topic, chat, project: structuredClone(project) });
    need(typeof topic === 'string' && /^[\p{Script=Han}A-Za-z0-9]{2,24}$/u.test(topic)
      && label(chat) && !rooms.has(topic) && ![...rooms.values()].includes(chat), 'invalid_binding');
    rooms.set(topic, chat);
    // 话题只负责选路。持久化范围取决于身份、具体房间和获准交接，重启后也不能串用同名任务。
    const grant = project ? ['project', project.turn, project.prompt, project.base, project.passed] : ['synthetic'];
    scopes.set(topic, hash(['r13', owner, topic, chat, ...grant]));
  }
  const topics = [...rooms.keys()];
  const ledger = openLedger({ pair, owner, project, scopes });
  async function change(topic, action) {
    need(rooms.has(topic) && !busy.has(topic), 'busy_or_unknown');
    busy.add(topic);
    try { return await action(); } finally { busy.delete(topic); }
  }
  async function context(topic) {
    need(rooms.has(topic), 'unknown_topic');
    const current = await ledger.read(topic);
    need(current, 'unavailable');
    return current.state;
  }
  function start(packet) {
    const { answers, checkpoint } = checkPage(packet);
    const { kind, prompts, threadId } = packet.target;
    const topic = topics.find(x => rooms.get(x) === threadId);
    need(kind === 'chatgpt' && topic && prompts[0].startsWith(topic), 'wrong_source');
    const body = natural(prompts[0].slice(topic.length));
    const initial = { kind: 'start', topic, source: answers[0].ref, body, ticket: answers[0].text };
    project(undefined, initial);
    return { initial, checkpoint, count: answers.length };
  }
  async function match(packet, topic, rev) {
    const { initial, checkpoint } = start(packet);
    const current = await ledger.read(topic);
    need(current?.rev === rev && current.events[0].source === initial.source
      && hash(current.events[0]) === hash(initial), 'stale_or_wrong_source');
    return checkpoint;
  }
  async function admit(packet) {
    const binding = projects.get(packet.target.threadId);
    if (binding) {
      const item = projectEvent(packet, binding);
      return change(item.topic, async () => (await ledger.publish(item, 0)).rev);
    }
    const { initial, count } = start(packet);
    need(count === 1, 'not_fresh');
    return change(initial.topic, async () => (await ledger.publish(initial, 0)).rev);
  }
  async function correct({ before, after, rev }) {
    const { initial, checkpoint, count } = start(before);
    const topic = initial.topic;
    const { answers } = checkPage({ ...after, previous: checkpoint });
    need(answers.length === count + 1, 'not_next');
    const text = natural(after.target.prompts.at(-1));
    const [line, ...questions] = text.split('。');
    const follow = questions.join('。');
    // 只从第一句取字段。后续只允许进度、下一步和回执问句，不接受另一项决定或转题。
    if (follow) {
      const parts = follow.split('?');
      need(parts.pop() === '' && parts.length > 0 && parts.length <= 3 && parts.every(p =>
        /^(?:那|咱们|我们|这本|现在|目前|最新|的|已|经|做完|完成|哪几步|什么|了|，|接下来|下一步|做|该|是|多少|工作|回执|呢)+$/u.test(p)
          && /哪几步|什么|多少|呢/u.test(p)), 'ambiguous_followup');
    }
    const event = { kind: 'date', topic, source: answers.at(-1).ref, body: line };
    return change(topic, async () => {
      const current = await ledger.read(topic);
      need(current && hash(current.events[0]) === hash(initial), 'wrong_source');
      return (await ledger.publish(event, rev)).rev;
    });
  }
  function bindSubmit({ session, cwd }) {
    need(label(session) && label(cwd) && !sessions.has(session)
      && ![...rooms.values()].includes(session), 'invalid_window');
    const binding = { seen: new Set() };
    sessions.set(session, binding);
    return async raw => {
      const input = pickInput(raw);
      if (!input || input.session_id !== session || input.cwd !== cwd || binding.seen.has(input.turn_id)
          || binding.loading) return {};
      binding.seen.add(input.turn_id);
      binding.awaiting = undefined;
      if (binding.focus && workLine.test(natural(input.prompt))) {
        // 真正的提交前钩子也会看到这次用户操作。仅登记关联，不写任务，不附重复背景。
        binding.awaiting = { id: input.turn_id, echo: input.prompt };
        return {};
      }
      const topic = route(input.prompt, topics, binding.focus);
      binding.focus = undefined;
      if (!topic || busy.has(topic)) return {};
      binding.loading = true;
      try {
        const state = await context(topic);
        if (busy.has(topic)) return {};
        binding.focus = topic;
        binding.rev = state.版本;
        return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: JSON.stringify(state) } };
      } catch { return {}; }
      finally { binding.loading = false; }
    };
  }
  async function complete({ topic, rev, turn, chat }) {
    const session = sessions.get(turn?.thread);
    need(session && session.focus === topic && session.rev === rev && !session.loading && label(turn.turn)
      && session.awaiting?.id === turn.turn && session.awaiting.echo === turn.echo, 'wrong_work_turn');
    const event = { kind: 'work', topic, source: hash(['codex', turn.thread, turn.turn]),
      body: natural(turn.echo), receipt: turn.answer };
    return change(topic, async () => {
      await match(chat.first, topic, rev);
      const send = bindChat(chat.first, chat, chat.options);
      const result = await ledger.publish(event, rev);
      need(!result.duplicate, 'already_applied');
      session.awaiting = undefined;
      session.rev = result.rev;
      // 只对真正改变版本的操作发一次。不确定时留在已完成但未确认送达，不因重启再发。
      const state = await context(topic);
      need(state.版本 === result.rev, 'stale_delivery');
      const prompt = '〔工作端交接 · ' + topic + ' · 第' + result.rev + '版〕' +
        state.已完成.at(-1) + '已完成，下一步' + state.下一步 + '，工作回执' + state.工作回执 +
        '。其他约定不变。仅作本次交接，请简短确认。';
      try {
        await send({ prompt });
        return { rev: result.rev, delivery: 'confirmed' };
      } catch { return { rev: result.rev, delivery: 'unconfirmed' }; }
    });
  }
  const withdraw = (topic, rev) => change(topic, () => ledger.withdraw(topic, rev));
  return Object.freeze({ admit, correct, complete, bindSubmit, context, withdraw });
}
