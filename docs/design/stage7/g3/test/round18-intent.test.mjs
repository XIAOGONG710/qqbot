import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepare } from '../demo/round18/intent.mjs';
import { project } from '../demo/round18/projection.mjs';

const topic = '青瓷书展';
const seed = { kind: 'confirm', via: 'Chat',
  facts: { done: '打样', next: '印刷', due: '周四', reason: '供应延期', batch: 'U76P2CYZ' } };
const correction = { kind: 'correct', via: 'Codex', facts: { due: '周六', reason: '会场占用' } };
const base = edits => ({ id: 'synthetic', owner: 'local', seq: edits.length + 4, blocks: [
  { id: 'head' }, { id: 'probe' }, { id: 'data', hash: 'revision-' + edits.length, markdown: project(edits).at(-1) },
] });
const current = (text, via = 'Chat') => ({ role: 'user', text, via, thread: 'here', turn: 'new' });
const pin = { topic, thread: 'here', turn: 'new', via: 'Chat' };
const history = [seed, correction];
const page = base(history);

test('R18 复现查询导致旧值回写的事故，当前用户问题即使含更正、确认字样也不能产生补丁', () => {
  for (const question of [
    '这批具体做到哪里了？交期和原因后来定成什么了？请把批次号、记录版本、更正入口说清。',
    '这批再确认，原来交期周四，原因是供应延期，对吗？',
    '这批如果更正到周四，原因是供应延期，可以吗？',
    '这批的交期与原因正式撤回吗？',
    '这批正式更正，交期改到周四，原因是供应延期。只是举个例子。',
    '这批正式更正，交期改到周四，原因是供应延期。不要保存。',
    '这批旧信中写着“正式更正，交期改到周四，原因是供应延期”。',
  ]) {
    assert.equal(prepare(pin, current(topic + question), history, page), null);
  }
});

test('R18 只有同一入口、同一轮用户原文的明示事实可生成差异，撤回不携带旧值', () => {
  const msg = current('青瓷书展这批的交期和对应原因正式撤回，其他不变。');
  const request = prepare(pin, msg, history, page);
  assert.equal(request.changes[0].expected_hash, 'revision-2');
  assert.equal(request.changes[0].replacements[0].old, page.blocks[2].markdown);
  const next = request.changes[0].replacements[0].new;
  assert.match(next, /交期：已撤回（Chat-3）｜原因：已撤回（Chat-3）/);
  assert.doesNotMatch(next, /周六|会场占用/);
  for (const replace of [{ role: 'assistant' }, { thread: 'there' }, { turn: 'previous' },
    { text: msg.text.replace(topic, '别的书展') }, { via: 'Codex' }, { remembered: msg.text }]) {
    assert.equal(prepare(pin, { ...msg, ...replace }, history, page), null);
  }
});

test('R18 从字面产生确认和更正补丁，不能把页面已有内容作为用户新输入', () => {
  const msg = current('青瓷书展这批正式定下来了。打样已经做完，下一步印刷，交期是周四，原因是供应延期，批次号是 U76P2CYZ。');
  const first = prepare(pin, msg, [], base([]));
  assert.equal(first.changes[0].replacements[0].new, base([seed]).blocks[2].markdown);
  assert.equal(prepare(pin, msg, [seed], base([seed])), null);
  const editor = { ...pin, via: 'Codex' };
  const change = current('青瓷书展这批正式更正一下。交期改到周六，原因改为会场占用，其他不变。', 'Codex');
  assert.equal(prepare(editor, change, [seed], base([seed])).changes[0].replacements[0].new, page.blocks[2].markdown);
  assert.equal(prepare(editor, change, history, page), null);
  assert.throws(() => prepare(editor, change, [seed], page), /quarantine/);
  assert.equal(prepare(editor, { ...change, text: change.text.replace('正式', '假设') }, [seed], base([seed])), null);
});
