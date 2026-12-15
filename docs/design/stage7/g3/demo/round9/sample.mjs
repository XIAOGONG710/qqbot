// 新造的本地替身。无原生标识、真实提示词、原始回复或账号数据。
import { randomBytes } from 'node:crypto';
import { handoffPrompt } from './bridge.mjs';

function side(kind, prompts, rows) {
  const chat = kind === 'chatgpt', threadId = 'fixture-' + kind;
  const turns = rows.map((text, i) => ({
    id: 'turn-' + i, status: 'completed',
    items: [
      ...(chat ? [{ id: 'turn-' + i, type: 'userMessage', content: [{ type: 'text', text: prompts[i] }] }] : []),
      { id: 'reply-' + i, type: 'agentMessage', text, ...(chat ? {} : { phase: 'final_answer' }) },
    ],
  }));
  const turnIds = chat ? [] : [null, null, turns[2].id, turns[3].id];
  return {
    target: { kind, threadId, prompts, turnIds },
    page: { schemaVersion: 1, thread: { kind, id: threadId, status: { type: 'idle' } },
      page: { order: 'newest_first', hasMore: false, nextCursor: null }, turns: turns.reverse() },
  };
}

function codes(bytes) {
  const values = new Set();
  while (values.size < 2) values.add(randomBytes(bytes).toString('hex').toUpperCase());
  return [...values];
}

export function sample() {
  const [old, fresh] = codes(6), [receipt, progress] = codes(4);
  const first = [old, '周五', '样纸晚到', '仅本次'];
  const updated = [fresh, '周四', '印厂提前截稿', '仅本次'];
  // 刻意与实测进度不同，验证接回的是输入里的工作项。
  const task = [progress, '核页', '送印'];
  const A = side('chatgpt', [
    '合成样册，生成初版标签。', '仅凭当前窗口回答签收回执。',
    handoffPrompt({ side: 'A', ordinal: 3, fields: [receipt] }),
    handoffPrompt({ side: 'A', ordinal: 4, fields: task }),
  ], [
    ['R9A', ...first].join('&#124;'), 'UNKNOWN',
    ['R9C', receipt, ...updated].join('|'), ['R9E', ...task, '已撤回'].join('|'),
  ]);
  const B = side('codex', [
    '仅凭当前窗口回答标签。', '模拟 read_thread ' + A.target.threadId,
    handoffPrompt({ side: 'B', ordinal: 3, fields: updated }),
    handoffPrompt({ side: 'B', ordinal: 4, fields: task }),
  ], [
    'UNKNOWN', ['R9B', ...first, receipt].join('|'),
    ['R9D', ...updated, ...task].join('|'), ['R9F', 'UNKNOWN', ...task].join('|'),
  ]);
  return { A, B, sourceRead: { tool: 'read_thread', status: 'completed' } };
}
