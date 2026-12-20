import { test } from 'node:test';
import assert from 'node:assert/strict';
import { project, rules, validatePlan } from '../demo/round18/projection.mjs';

const first = { done: '制版', next: '晒版', due: '周四', reason: '纸张到货', batch: 'K72A9B2X' };
const edits = [
  { kind: 'confirm', via: 'Chat', facts: first },
  { kind: 'correct', via: 'Codex', facts: { due: '周六', reason: '厂房检修' } },
  { kind: 'withdraw', via: 'Chat', fields: ['due', 'reason'] },
];
test('R18 一段只含现状，未变工序保留首个来源，撤回后不再把旧值展示给下一个入口', () => {
  const [zero, one, two, three] = project(edits);
  assert.equal(zero, '当前进度/v2｜记录版本：0｜最近更新来源：未记录｜最近更新依据：未记录｜最近变更号：未记录｜已完成：未知｜下一步：未知｜交期：未知｜原因：未知｜批次号：未知');
  assert.match(one, /记录版本：1｜最近更新来源：Chat｜最近更新依据：用户确认｜最近变更号：Chat-1/);
  for (const t of [one, two, three]) {
    assert.doesNotMatch(t, /[\r\n]/);
    assert.match(t, /已完成：制版（Chat-1）｜下一步：晒版（Chat-1）/);
    assert.match(t, /批次号：K72A9B2X（Chat-1）$/);
  }
  assert.match(two, /交期：周六（Codex-2）｜原因：厂房检修（Codex-2）/);
  assert.match(three, /交期：已撤回（Chat-3）｜原因：已撤回（Chat-3）/);
  assert.doesNotMatch(three, /周四|纸张到货|周六|厂房检修/);
});

test('R18 进度只采纳明确事件，假设、重复不增加版本，越界变更直接拒绝', () => {
  const [a,b,c,d] = project([edits[0], { kind: 'tentative' }, edits[0]]);
  assert.notEqual(a, b); assert.equal(b, c); assert.equal(c, d);
  for (const wrong of [{ ...edits[1], extra: 'more' }, { ...edits[1], via: 'Dot' },
    { ...edits[1], facts: { batch: 'B123ZX12' } }, { kind: 'unknown' }]) {
    assert.throws(() => project([edits[0], wrong]));
  }
  assert.throws(() => project([...edits, edits[1]]));
});

test('R18 规则只绑定一个合成页，不向新会话透露答案', () => {
  const url = 'https://chatgpt.com/space/page_' + '9'.repeat(32);
  const work = rules(url, 'Codex');
  assert.equal(work.split(url).length, 2);
  assert.ok(work.includes('expected_hash') && work.includes('不写') && work.includes('已撤回'));
  assert.equal(validatePlan([work, rules(url, 'Chat')], first), true);
  for (const leak of Object.values(first)) assert.throws(() => validatePlan([work + leak], first));
  for (const other of [url + '/other', ' ' + url, url + '?other', url + '\n' + url, url.replace('.com/', '.example/')]) {
    assert.throws(() => rules(other, 'Codex'));
  }
  assert.throws(() => rules(url, 'Dot'));
});

test('R18 原问被误判为更新后，复测的项目规则限定仅当前用户原话可授权', async () => {
  const { revisedRules } = await import('../demo/round18/projection.mjs');
  const url = 'https://chatgpt.com/space/page_' + '1'.repeat(32);
  const v = revisedRules(url);
  assert.match(v, /每条消息重新从只读开始/);
  assert.match(v, /本窗口本轮用户/);
  assert.match(v, /唯一可调用的资料工具是 read_page/);
  assert.ok(v.endsWith(rules(url, 'Chat')));
  assert.equal(validatePlan([v], first), true);
});
