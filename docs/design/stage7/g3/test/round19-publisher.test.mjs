import test from 'node:test';
import assert from 'node:assert/strict';
import { create, preview, decide, settle, status } from '../demo/round19/writer.mjs';
import { fixture, initial, correction, proof, location, v1, v2 } from './round19-fixtures.mjs';

function pending(t, publisher) {
  const file = location(t), config = fixture();
  if (publisher) config.pin.publisher = publisher;
  create(file, config);
  function accept(page, input, line, callId) {
    const ticket = preview(file, input, page);
    decide(file, { ticket, decision: 'accept' }, page);
    const evidence = proof(page, line);
    Object.assign(evidence.delta.changes[0].actor_summary, { conversation_id: 'controller', tool_call_id: callId });
    return { ticket, evidence };
  }
  return { file, accept, ...accept(config.snapshot, initial(), v1, 'operation-1') };
}

test('R19 新账本在首次写入之前就必须知道发布者，不能让第一份回执决定身份', t => {
  for (const publisher of [undefined, null, '', 'unavailable', ' other ']) {
    const config = fixture();
    if (publisher === undefined) delete config.pin.publisher;
    else config.pin.publisher = publisher;
    assert.throws(() => create(location(t), config), /invalid_publisher/);
  }
});

test('R19 首次回执即使归属同一账号也不能来自其他窗口或缺少调用编号', t => {
  const { file, ticket, evidence } = pending(t);
  for (const patch of [{ conversation_id: 'other' }, { conversation_id: 'unavailable' },
    { tool_call_id: 'unavailable' }, { tool_call_id: '' }]) {
    const data = structuredClone(evidence);
    Object.assign(data.delta.changes[0].actor_summary, patch);
    assert.throws(() => settle(file, ticket.id, data), /wrong_publisher/);
    assert.equal(status(file).pending, ticket.id);
  }
  settle(file, ticket.id, evidence);
  assert.equal(status(file).pending, null);
});

test('R19 绑定具体发布会话后，同账号的另一个窗口也不能为待发布事项提供有效回执', t => {
  const { file, ticket, evidence } = pending(t, 'trusted');
  assert.throws(() => settle(file, ticket.id, evidence), /wrong_publisher/);
  assert.equal(status(file).published, 0);
  evidence.delta.changes[0].actor_summary.conversation_id = 'trusted';
  settle(file, ticket.id, evidence);
  assert.equal(status(file).published, 1);
});

test('R19 一旦首次核实发布者，后续证据缺失、会话切换或工具调用标识重复均不能继续', t => {
  const { file, ticket, evidence, accept } = pending(t);
  settle(file, ticket.id, evidence);
  const next = accept(evidence.snapshot, correction(), v2, 'operation-2');
  for (const patch of [{ conversation_id: 'other' }, { conversation_id: 'unavailable' },
    { tool_call_id: null }, { tool_call_id: 'operation-1' }]) {
    const data = structuredClone(next.evidence);
    Object.assign(data.delta.changes[0].actor_summary, patch);
    assert.throws(() => settle(file, next.ticket.id, data), /wrong_publisher/);
    assert.equal(status(file).published, 1);
  }
  settle(file, next.ticket.id, next.evidence);
  assert.equal(status(file).published, 2);
});
