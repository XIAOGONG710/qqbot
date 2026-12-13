// 非法迁移负例：每一条都是 Schema 允许的状态值，但迁移规则不允许。
// 对应 state-transitions.md「未列出的迁移一律拒绝」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkTransition, ALLOWED, TERMINAL } from './transitions.mjs';

const bad = [
  ['claim', 'superseded', 'active'],   // 不自动复活
  ['claim', 'sealed', 'retracted'],    // sealed 是软撤回终态
  ['claim', 'retracted', 'active'],
  ['episode', 'superseded', 'active'],
  ['episode', 'retracted', 'superseded'],
  ['authorization', 'revoked', 'active'],
  ['authorization', 'expired', 'active'],
  ['authorization', 'pending', 'expired'],
  ['retraction', 'withdrawn', 'revoking'],
  ['retraction', 'destroyed', 'withdrawn'],
  ['retraction', 'revoking', 'pending'],
  ['task', 'accepted', 'open'],
  ['task', 'failed', 'leased'],
  ['task', 'submitted', 'running'],
  ['external_action', 'succeeded', 'sent'],
  ['external_action', 'irreversible', 'failed'],
  ['external_action', 'proposed', 'succeeded'], // 必须先 sent
  ['external_action', 'sent', 'sent'],
];

const good = [
  ['claim', 'active', 'disputed'],
  ['claim', 'disputed', 'active'],
  ['claim', 'active', 'sealed'],
  ['authorization', 'pending', 'active'],
  ['authorization', 'active', 'revoked'],
  ['retraction', 'pending', 'revoking'],
  ['retraction', 'revoking', 'destroying'],
  ['retraction', 'destroying', 'destroyed'],
  ['retraction', 'destroying', 'failed'],
  ['retraction', 'failed', 'destroying'],
  ['task', 'open', 'leased'],
  ['task', 'leased', 'running'],
  ['task', 'running', 'submitted'],
  ['task', 'submitted', 'accepted'],
  ['external_action', 'proposed', 'sent'],
  ['external_action', 'sent', 'irreversible'],
];

test('每条非法迁移都被拒绝，理由是 invalid_transition', () => {
  for (const [kind, from, to] of bad) {
    const res = checkTransition(kind, from, to);
    assert.equal(res.ok, false, `${kind}: ${from}->${to} 不该通过`);
    assert.equal(res.reason, 'invalid_transition', `${kind}: ${from}->${to}`);
  }
  assert.equal(bad.length >= 18, true);
});

test('每条合法迁移都通过', () => {
  for (const [kind, from, to] of good) {
    assert.equal(checkTransition(kind, from, to).ok, true, `${kind}: ${from}->${to}`);
  }
  assert.equal(good.length >= 15, true);
});

test('终态没有再出发的边', () => {
  for (const [kind, states] of Object.entries(TERMINAL)) {
    for (const s of states) {
      for (const to of Object.values(ALLOWED[kind])) {
        assert.equal(to.startsWith(s + '->'), false, `${kind}: ${s} 有出边 ${to}`);
      }
    }
  }
});

test('白名单里没有指向未知状态的边', () => {
  const enumOf = {
    claim: ['active', 'superseded', 'disputed', 'retracted', 'sealed'],
    episode: ['active', 'superseded', 'retracted'],
    authorization: ['pending', 'active', 'revoked', 'expired'],
    retraction: ['pending', 'revoking', 'withdrawn', 'destroying', 'destroyed', 'failed', 'superseded'],
    task: ['open', 'leased', 'running', 'submitted', 'accepted', 'failed'],
    external_action: ['proposed', 'sent', 'succeeded', 'failed', 'irreversible'],
  };
  for (const [kind, edges] of Object.entries(ALLOWED)) {
    for (const e of edges) {
      const [from, to] = e.split('->');
      assert.equal(enumOf[kind].includes(from), true, `${kind} 非法前态 ${from}`);
      assert.equal(enumOf[kind].includes(to), true, `${kind} 非法后态 ${to}`);
    }
  }
});
