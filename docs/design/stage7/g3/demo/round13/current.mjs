// 会话级附件索引不等于本轮附件。只取获准的一问一答，拒绝任何新增项目或截断。
import { need } from './ledger.mjs';

export function currentExchange(raw, { chat, turn, prompt }) {
  need(raw?.schemaVersion === 1 && raw.thread?.kind === 'chatgpt' && raw.thread.id === chat
    && raw.thread.status?.type === 'idle' && raw.page?.order === 'newest_first'
    && typeof raw.page.hasMore === 'boolean' && raw.turns?.length === 1, 'wrong_page');
  const row = raw.turns[0];
  need(row.id === turn && row.status === 'completed' && !row.error && row.items.length === 2, 'wrong_turn');
  const [u, a] = row.items;
  need(u.type === 'userMessage' && !u.truncated && u.content?.length === 1 && u.content[0].type === 'text'
    && !u.content[0].truncated && u.content[0].text === prompt && a.type === 'agentMessage' && !a.truncated
    && (a.phase == null || a.phase === 'final_answer') && typeof a.text === 'string'
    && a.text.length <= 1200 && a.text.trim() && !u.attachments?.length && !a.attachments?.length, 'not_plain_text');
  return {
    target: { kind: 'chatgpt', threadId: chat, prompts: [prompt] },
    page: {
      schemaVersion: 1, thread: { id: chat, kind: 'chatgpt', status: { type: 'idle' } },
      page: { order: 'newest_first', hasMore: raw.page.hasMore },
      turns: [{ id: turn, status: 'completed', items: [
        { type: 'userMessage', id: u.id, content: [{ type: 'text', text: prompt }] },
        { type: 'agentMessage', id: a.id, text: a.text, phase: a.phase },
      ] }],
    },
  };
}
