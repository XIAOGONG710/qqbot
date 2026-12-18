// 只核对宿主明确指定的一轮公开交接。即使还有旧页也不使用游标，不声称读过完整会话。
import { hash, need } from './ledger.mjs';
import { currentExchange } from './current.mjs';

const choices = ['断线恢复', '撤回复验', '话题隔离'];
const id = v => typeof v === 'string' && !!v.trim() && v.length <= 256;

export function projectEvent({ target, page }, { topic, chat, project }) {
  const { base, passed, prompt, turn } = project;
  need(id(chat) && id(turn) && target.kind === 'chatgpt' && target.threadId === chat
    && target.prompts?.length === 1 && target.prompts[0] === prompt
    && prompt.includes(topic + '从公开提交 ' + base + ' 继续。' + passed + ' 项信任回归通过'), 'wrong_project');
  need(!page.attachments?.length, 'not_single_turn');
  const selected = currentExchange(page, { chat, turn, prompt });
  const [u, a] = selected.page.turns[0].items;
  need(id(u.id) && id(a.id) && u.id !== a.id, 'wrong_echo');
  const line = a.text.trim().split(/\r?\n/u)[0].trim().replaceAll('&#124;', '|');
  const m = /^([0-9A-F]{12})\s*[|｜]\s*(断线恢复|撤回复验|话题隔离)$/u.exec(line);
  need(m && !prompt.includes(m[1]), 'invalid_handoff');
  // 交接号和选项来自本轮回答。正文、私人标识和下一页游标均不到模型侧。
  return { kind: 'project', topic, base, passed, ticket: m[1], choice: m[2],
    source: hash(['chatgpt', chat, turn, u.id, a.id]) };
}

export function projectState(event) {
  const { topic, base, passed, ticket, choice } = event;
  need(typeof base === 'string' && /^[0-9a-f]{8,40}$/u.test(base) && Number.isSafeInteger(passed) && passed > 0
    && /^[0-9A-F]{12}$/u.test(ticket) && choices.includes(choice), 'invalid_public_progress');
  return { 话题: topic, 版本: 1, 基线: base, 信任测试通过: passed, 交接号: ticket,
    已完成: ['信任回归通过 ' + passed + ' 项'], 下一步: '待确认', 建议: choice, 建议来源: 'Chat 端建议，未决定' };
}
