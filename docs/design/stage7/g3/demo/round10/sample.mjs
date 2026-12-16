// 只为复跑生成替身页面，不包含真实会话信息。
export function samplePage(rows, kind, threadId, prompts = rows.map((_, i) => 'fixture ' + i)) {
  const turns = rows.map((text, i) => ({
    id: 't' + i, status: 'completed',
    items: [
      ...(kind === 'chatgpt' ? [{ type: 'userMessage', id: 'u' + i, content: [{ type: 'text', text: prompts[i] }] }] : []),
      { type: 'agentMessage', id: 'r' + i, text, ...(kind === 'codex' ? { phase: 'final_answer' } : {}) },
    ],
  })).reverse();
  return { target: { kind, threadId, prompts, turnIds: kind === 'codex' ? rows.map((_, i) => i ? 't' + i : null) : [] },
    page: { thread: { kind, id: threadId, status: { type: 'idle' } }, schemaVersion: 1,
      page: { order: 'newest_first', hasMore: false, nextCursor: null }, turns } };
}
