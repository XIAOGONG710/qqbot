import test from 'node:test';
import assert from 'node:assert/strict';
import { bindThread, bindTurn } from '../demo/round19/bind.mjs';

const session = { thread: { id: 's', ephemeral: true }, sandbox: { type: 'readOnly', networkAccess: false },
  isolatedDynamicTools: true, approvalPolicy: 'on-request', approvalsReviewer: 'user', instructionSources: [] };
const entry = { threadId: 's', turnId: 't', item: { type: 'userMessage', id: 'm', content: [
  { type: 'text', text: '合成小展进展如何？', text_elements: [] },
] } };

test('R19 启动策略以宿主实际返回为准，缺少强隔离证明不发送首问', () => {
  assert.equal(bindThread(session), 's');
  for (const x of [
    { isolatedDynamicTools: false }, { isolatedDynamicTools: undefined },
    { thread: { id: 's', ephemeral: false } }, { thread: { ephemeral: true } },
    { sandbox: { type: 'workspaceWrite' } }, { sandbox: { type: 'readOnly', networkAccess: true } },
    { approvalsReviewer: 'auto_review' }, { approvalPolicy: 'never' }, { instructionSources: ['other'] },
  ]) assert.throws(() => bindThread({ ...session, ...x }), /not_isolated/);
});

test('R19 同一会话、同一轮、唯一的实际用户输入才能作为本地候选', () => {
  const scope = { topic: '合成小展', thread: 's', turn: 't', via: 'Codex' };
  const original = '合成小展进展如何？';
  assert.deepEqual(bindTurn(scope, [entry], original), {
    scope, message: { role: 'user', text: original, via: 'Codex', thread: 's', turn: 't' },
  });
  for (const x of [[], [entry, entry], [{ ...entry, threadId: 'old' }], [{ ...entry, turnId: 'old' }],
    [{ ...entry, item: { ...entry.item, type: 'agentMessage' } }],
    [{ ...entry, item: { ...entry.item, content: [...entry.item.content, { type: 'file' }] } }],
    [{ ...entry, item: { ...entry.item, content: [{ type: 'text', text: '替换过的文本' }] } }],
  ]) assert.throws(() => bindTurn(scope, x, original), /input_mismatch/);
});
