import { test } from 'node:test';
import assert from 'node:assert/strict';
import { propose } from '../demo/round19/intake.mjs';

const scope = { topic: '合成小展', via: 'Chat', thread: 'thread-A', turn: 'turn-1' };
const message = text => ({ via: 'Chat', thread: 'thread-A', turn: 'turn-1', role: 'user', text: '合成小展这批' + text });
const confirm = message('正式定下来了。印制已经做完，下一步装裱，交期是周三，原因是板材缺货，批次号是 DEMO9090。');
const edit = message('正式更正一下。交期改到周五，原因改为材料晚到，其他不变。');

test('R19 读、假设、旧值复述、模糊或否定保存的陈述不进入审批', () => {
  for (const text of [
    '具体做到哪里了？交期和原因后来定成什么了？请把批次号、记录版本、更正入口说清。',
    '正式更正，交期改到周三，原因改为不必保存，其他不变。',
    '正式更正，交期改到周三，原因改为尚未确定，其他不变。',
    '如果以后改到周四呢？', '原来定的是周三，对吗？', '之前写着“正式更正”，别动。',
    '正式更正，交期改到周三，原因改为板材缺货，其他不变。只是个例子。',
    '正式更正，交期改到周三，原因改为板材缺货，其他不变。\n',
  ]) assert.equal(propose(scope, message(text)), null);
});

test('R19 明确陈述只提取当前变动，保持陈述入口与事实的对应', () => {
  assert.deepEqual(propose(scope, confirm), { via: 'Chat', kind: 'confirm',
    facts: { done: '印制', next: '装裱', due: '周三', reason: '板材缺货', batch: 'DEMO9090' } });
  assert.deepEqual(propose({ ...scope, via: 'Codex' }, { ...edit, via: 'Codex' }),
    { via: 'Codex', kind: 'correct', facts: { due: '周五', reason: '材料晚到' } });
  assert.deepEqual(propose(scope, message('的交期和对应原因正式撤回，其他不变。')),
    { via: 'Chat', kind: 'withdraw', fields: ['due', 'reason'] });
});

test('R19 消息不允许自带审批、历史或补丁，入口、主题和当次会话须独立匹配', () => {
  for (const extra of [{ role: 'assistant' }, { thread: 'other' }, { turn: 'old' },
    { via: 'Codex' }, { decision: 'accept' }, { facts: {} }, { history: [confirm] }]) {
    assert.equal(propose(scope, { ...edit, ...extra }), null);
  }
  for (const change of [{ topic: '另外小展' }, { topic: '' }, { topic: '合成小展\n' },
    { via: 'Dot' }, { thread: '' }, { turn: '\u200B' }, { source: 'fromPage' }]) {
    assert.equal(propose({ ...scope, ...change }, { ...edit, ...Object.fromEntries(
      ['thread', 'turn', 'via'].filter(k => k in change).map(k => [k, change[k]])) }), null);
  }
});
