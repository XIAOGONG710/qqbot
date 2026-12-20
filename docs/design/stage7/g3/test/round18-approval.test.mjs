import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindReview, approvalFlow } from '../demo/round18/approval.mjs';

const ids = { threadId: 'synthetic', turnId: 'qa', itemId: 'edit' };
const expected = { page_id: 'demo', stream_kind: 'content', changes: [{
  block_id: 'one', expected_hash: 'base', replacements: [{ old: '试写标记：待测', new: '试写标记：已核' }],
}] };
const call = { ...ids, server: 'codex_apps', tool: 'chatgpt_space_patch_page', args: expected };
const params = { ...ids, isBlocking: true, questions: [{ id: 'approval', isSecret: false,
  options: [{ label: 'Accept' }, { label: 'Decline' }, { label: 'Cancel' }] }] };
const req = { id: 0, method: 'item/tool/requestUserInput', params };

test('R18 逐次审批按请求、会话、轮次、操作和目标绑定，默认无决定', () => {
  const review = bindReview(req, call, expected);
  assert.throws(() => review.reply());
  for (const change of [{ id: 1 }, { itemId: 'other' }, { threadId: 'other' }, { turnId: 'other' },
    { decision: 'acceptForSession' }, { decision: 'auto_review' }]) {
    assert.throws(() => review.reply({ id: 0, ...ids, decision: 'accept', ...change }));
  }
  assert.deepEqual(review.reply({ id: 0, ...ids, decision: 'decline' }),
    { id: 0, result: { answers: { approval: { answers: ['Decline'] } } } });
  assert.throws(() => review.reply({ id: 0, ...ids, decision: 'accept' }));
});

test('R18 缺少关联参数、非单次选项、非本页工具均不可批准', () => {
  for (const change of [p => p.threadId = 'other', p => p.turnId = 'other', p => p.itemId = 'other',
    p => p.isBlocking = false, p => p.questions.push(p.questions[0]), p => p.questions[0].isSecret = true,
    p => p.questions[0].options[0].label = 'Accept for session', p => p.questions[0].options.push({ label: 'Accept' })]) {
    const copy = structuredClone(req); change(copy.params);
    assert.throws(() => bindReview(copy, call, expected));
  }
  for (const diff of [{ server: 'other' }, { tool: 'share_page' }, { args: null },
    { args: { ...expected, page_id: 'other' } }]) {
    assert.throws(() => bindReview(req, { ...call, ...diff }, expected));
  }
  assert.throws(() => bindReview({ ...req, method: 'item/permissions/requestApproval' }, call, expected));
  const pending = bindReview(req, call, expected);
  pending.close();
  assert.throws(() => pending.reply({ id: 0, ...ids, decision: 'accept' }));
});

const flow = [{ type: 'start', ...ids }, { type: 'request', ...ids, id: 0 },
  { type: 'decision', ...ids, id: 0, decision: 'accept' },
  { type: 'resolved', threadId: ids.threadId, id: 0 }, { type: 'completed', ...ids, status: 'completed' }];
test('R18 请求结束与真正保存分别判定，拒绝与只读不合并', () => {
  assert.equal(approvalFlow(flow, 'changed', true), 'approved_write');
  const denial = structuredClone(flow);
  denial[2].decision = 'decline';
  denial[4].status = 'failed';
  assert.equal(approvalFlow(denial, 'unchanged', false), 'denied_no_write');
  assert.equal(approvalFlow([], 'unchanged', false), 'no_request');
  assert.throws(() => approvalFlow(denial, 'changed', false));
  assert.throws(() => approvalFlow([], 'changed', true));
  assert.throws(() => approvalFlow(flow, 'changed', false));
  assert.throws(() => approvalFlow(flow, 'not_observed', true));
});

test('R18 请求被清理、错轮、错序、缺完成事件或复用旧同意均不成立', () => {
  for (const change of [f => f.splice(2, 1), f => f[3].id++, f => f[1].threadId = 'other',
    f => f[2].turnId = 'other', f => f[2].decision = 'acceptForSession', f => f[4].itemId = 'other',
    f => f.reverse(), f => f.pop(), f => f.splice(2, 0, f[2]), f => f[4].status = 'failed']) {
    const copy = structuredClone(flow); change(copy);
    assert.throws(() => approvalFlow(copy, 'changed', true));
  }
});

const mcpCall = { ...call, tool: 'chatgpt_space.patch_page' };
const elicitation = { id: 'only-once', method: 'mcpServer/elicitation/request',
  params: { threadId: ids.threadId, turnId: ids.turnId, serverName: 'codex_apps', mode: 'form',
    message: 'Allow ChatGPT Space to run tool "chatgpt_space.patch_page"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { tool_name: mcpCall.tool, tool_params: expected } } };

test('R18 实际形状的空表单须把工具元数据、已开始的调用与独立意图三方对齐', () => {
  for (const decision of ['accept', 'decline', 'cancel']) {
    const g = bindReview(elicitation, mcpCall, expected);
    const human = { id: elicitation.id, ...ids, decision };
    assert.deepEqual(g.reply(human), { id: elicitation.id,
      result: { action: decision, content: decision === 'accept' ? {} : null } });
    assert.throws(() => g.reply(human));
  }
});
test('R18 未指定工具、调换参数、带附加问题、其他服务器或链接型审批须拒绝', () => {
  for (const edit of [
    p => p.turnId = 'other', p => p.mode = 'url', p => p.serverName = 'other',
    p => p.requestedSchema.properties.remember = {}, p => p._meta.tool_name = 'share',
    p => delete p._meta.tool_params, p => p._meta.tool_params.changes[0].replacements[0].new = 'other',
    p => p.message = 'allow for session', p => p.itemId = 'different',
  ]) {
    const copy = structuredClone(elicitation); edit(copy.params);
    assert.throws(() => bindReview(copy, mcpCall, expected));
  }
  assert.throws(() => bindReview(elicitation, { ...mcpCall, args: null }, expected));
});
