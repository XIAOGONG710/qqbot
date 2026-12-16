// 实验控制器固定 target，只接收明确指定的新测试会话。页面内容一律视作数据。
// 不依赖标题、摘要和跨端墙钟。这里只接受一页内不超过四轮的完整试验。
import { createHash } from 'node:crypto';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const id = value => typeof value === 'string' && value.trim() && value.length <= 256;
const requireThat = (ok, reason) => { if (!ok) throw new Error(reason); };

// 上限来自调用方，页面不能自行扩大。原有短帧协议默认 256，显式自然短答最多 512。
export function checkPage({ target, page, previous }, { replyLimit = 256 } = {}) {
  requireThat(Number.isSafeInteger(replyLimit) && replyLimit >= 1 && replyLimit <= 512, 'invalid_reply_limit');
  const { threadId, kind, prompts, turnIds = [] } = target;
  requireThat(id(threadId) && ['codex', 'chatgpt'].includes(kind)
    && page?.thread?.id === threadId && page.thread.kind === kind, 'wrong_thread');
  requireThat(Array.isArray(prompts) && prompts.length > 0 && prompts.length <= 4
    && Array.from(prompts).every(p => typeof p === 'string' && p.trim() && p.length <= 2000), 'invalid_budget');
  requireThat(Array.isArray(turnIds) && turnIds.length <= prompts.length
    && Array.from(turnIds).every(t => t === null || id(t)), 'wrong_turn');
  requireThat(page.schemaVersion === 1 && page.page?.order === 'newest_first'
    && page.page.hasMore === false && page.page.nextCursor === null
    && Array.isArray(page.turns)
    && (page.attachments == null || (Array.isArray(page.attachments) && !page.attachments.length)), 'incomplete_page');
  requireThat(page.thread.status?.type === 'idle', 'not_ready');
  requireThat(page.turns.length >= prompts.length, 'stale_page');
  requireThat(page.turns.length === prompts.length, 'unexpected_turn');

  const scope = digest([kind, threadId]);
  const checkpoint = { scope, entries: [] };
  const turnIdsSeen = new Set(), messageIdsSeen = new Set();
  const answers = [...page.turns].reverse().map((turn, index) => {
    requireThat(turn?.status === 'completed' && !turn.error && Array.isArray(turn.items), 'not_ready');
    requireThat(id(turn.id) && !turnIdsSeen.has(turn.id), 'duplicate_turn');
    turnIdsSeen.add(turn.id);
    if (turnIds[index] != null) requireThat(turn.id === turnIds[index], 'wrong_turn');
    const users = turn.items.filter(i => i.type === 'userMessage');
    // Codex 由桌面接口发起时可能只有工具回执和最终消息，无用户消息回显。
    requireThat(users.length === 1 || (!users.length && kind === 'codex'), 'wrong_prompt');
    const user = users[0];
    if (user) {
      requireThat(id(user.id) && !messageIdsSeen.has(user.id), 'duplicate_message');
      messageIdsSeen.add(user.id);
      requireThat(Array.isArray(user.content) && user.content.length === 1 && user.content[0].type === 'text'
        && user.content[0].text === prompts[index], 'wrong_prompt');
    }
    const finals = turn.items.filter(i => i.type === 'agentMessage'
      && (i.phase === 'final_answer' || (kind === 'chatgpt' && i.phase == null)));
    requireThat(finals.length === 1, 'ambiguous_reply');
    const reply = finals[0];
    requireThat(!user || turn.items.indexOf(user) < turn.items.indexOf(reply), 'wrong_prompt');
    requireThat(id(reply.id) && !messageIdsSeen.has(reply.id), 'duplicate_message');
    messageIdsSeen.add(reply.id);
    requireThat(typeof reply.text === 'string' && reply.text.trim() && reply.text.length <= replyLimit, 'invalid_reply');
    const ref = digest([scope, turn.id, reply.id]);
    checkpoint.entries.push(digest([ref, user?.id ?? null, prompts[index], reply.text]));
    // 只还原本实验的分隔符，不将回复解析为 HTML。
    const text = kind === 'chatgpt' ? reply.text.replaceAll('&#124;', '|') : reply.text;
    return { ref, text: text.trim() };
  });

  if (previous !== undefined) {
    requireThat(previous?.scope === scope && Array.isArray(previous.entries)
      && previous.entries.length > 0 && previous.entries.length <= answers.length
      && Array.from(previous.entries).every((h, i) => h === checkpoint.entries[i]), 'history_changed');
  }
  return { answers, checkpoint };
}
