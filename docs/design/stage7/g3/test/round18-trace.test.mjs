import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewTrace } from '../demo/round18/trace.mjs';
import { proposed } from '../demo/round18/page.mjs';

const before = { id: 'mock', seq: 8, owner: 'one', blocks: ['info', 'probe', 'progress']
  .map(id => ({ id, hash: 'old-' + id, markdown: id })) };
const after = structuredClone(before);
after.seq++;
Object.assign(after.blocks[2], { hash: 'new-progress', markdown: 'new value' });
const expected = proposed(before, 'progress', 'new value');
const action = 'example', threadId = 'current', turnId = 'one-ask';
const base = { action, threadId, turnId };
const read = (view, id) => {
  const meta = { ...base, kind: 'mcpToolCall', tool: 'chatgpt_space.read_page', scoped: true,
    server: 'codex_apps', itemId: id, readOnly: true };
  return [{ ...meta, type: 'start', status: 'inProgress' }, { ...meta, type: 'completed', status: 'completed',
    full: true, readHash: view.blocks.map(x => x.hash) }];
};
const patch = { ...base, kind: 'mcpToolCall', tool: 'chatgpt_space.patch_page', itemId: 'one-write',
  server: 'codex_apps', scoped: true, args: expected, readOnly: false };
const trace = [
  { type: 'thread', threadId, ok: true, policy: 'on-request', reviewer: 'user', sandbox: 'readOnly', project: true },
  { type: 'turn', ...base }, ...read(before, 'read-1'), { type: 'start', ...patch, status: 'inProgress' },
  { type: 'request', ...base, method: 'mcpServer/elicitation/request', order: 1, id: 0, same: true, matchedCall: true,
    checkpoint: { mode: 'form', serverName: 'codex_apps', schema: { type: 'object', properties: {} },
      message: 'Allow ChatGPT Space to run tool "chatgpt_space.patch_page"?' } },
  { type: 'decision', ...base, id: 0, order: 1, itemId: patch.itemId, decision: 'accept' },
  { type: 'resolved', threadId, action, id: 0, order: 1 },
  { type: 'completed', ...patch, status: 'completed',
    response: { new_sequence: after.seq, operation_results: [{ affected_blocks: [{ block_id: 'progress', hash: 'new-progress' }] }] } },
  ...read(after, 'read-2'), { type: 'completed', ...base, kind: 'agentMessage', phase: 'final_answer' },
  { type: 'done', ...base, status: 'completed' }, { type: 'exit', code: 0 },
];

test('R18 客户端原始观测按操作顺序复算，完成前后读回分开', () => {
  assert.deepEqual(reviewTrace(trace, action, before, after, expected), {
    flow: 'approved_write', preRead: true, postRead: true, receipt: true, project: true, tool: 'completed',
  });
  const noWrite = structuredClone(trace);
  noWrite.splice(4, 7);
  assert.deepEqual(reviewTrace(noWrite, action, before, before, null), {
    flow: 'no_request', preRead: true, postRead: false, receipt: false, project: true, tool: 'none',
  });
  const denied = structuredClone(trace);
  denied[6].decision = 'decline';
  Object.assign(denied[8], { status: 'failed', error: 'user rejected MCP tool call', response: null });
  denied.splice(9, 2);
  assert.deepEqual(reviewTrace(denied, action, before, before, expected), {
    flow: 'denied_no_write', preRead: true, postRead: false, receipt: false, project: true, tool: 'failed',
  });
});

test('R18 仅退出成功、先读冒充后读、工具变更、同意复用和串错会话都会使观测无效', () => {
  for (const change of [
    a => a.splice(9, 2), a => a[3].readHash.pop(), a => a[3].full = false, a => a[10].readHash = a[3].readHash,
    a => a[0].reviewer = 'auto_review', a => a[3].turnId = 'another', a => a[6].order++,
    a => a[5].matchedCall = false, a => a[6].decision = 'acceptForSession', a => a[8].scoped = false,
    a => a[8].args = { ...a[8].args, page_id: 'different' },
    a => a[8].response.new_sequence++, a => a[7].id++, a => a[10].itemId = 'read-1',
    a => a[9].itemId = a[10].itemId = 'read-1', a => a[11].phase = 'commentary',
    a => a.splice(5, 0, a[4]), a => a[12].status = 'failed', a => a[13].code++,
  ]) {
    const copy = structuredClone(trace); change(copy);
    assert.throws(() => reviewTrace(copy, action, before, after, expected));
  }
});

test('R18 读取摘要与回执均真实也要核对客户端请求对应的正文、页标识与旁段', () => {
  for (const change of [
    page => page.id = 'second', page => page.seq = before.seq, page => page.blocks[0].markdown = 'new note',
    page => page.blocks[2].markdown = 'unexpected text',
  ]) {
    const forged = structuredClone(after);
    change(forged);
    assert.throws(() => reviewTrace(trace, action, before, forged, expected));
  }
});
