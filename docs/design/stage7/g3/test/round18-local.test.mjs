import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTransition, checkJournal } from '../demo/round18/check-local.mjs';

const note = { id: 'memo', markdown: '只读说明', hash: 'unchanged' };
const testMarker = { id: 'marker', markdown: '试写', hash: 'marker' };
const base = { id: 'one', owner: 'owner', seq: 1, blocks: [note, testMarker, {
  id: 'record', markdown: '当前进度/v2｜记录版本：0｜下一步：未知', hash: 'empty',
}] };
const next = structuredClone(base);
next.seq++;
Object.assign(next.blocks[2], { markdown: '当前进度/v2｜记录版本：1｜下一步：校对', hash: 'fresh' });
const record = { out: { action: 'T01', from: 1, to: 2, effect: 'changed', actor: 'owner', thread: false, turnMatch: false },
  after: next };
const row = { id: 'T01', from: 1, to: 2, revision: 1, changed: 'progress', actor: 'owner', thread: false, turn: false };
test('R18 私有快照与公开摘要逐步核对，不能偷换目标、来源、回执顺序或额外段落', () => {
  assert.equal(checkTransition(row, base, record), next);
  for (const edit of [
    r => r.out.turnMatch = true, r => r.out.action = 'T04', r => r.out.actor = 'other',
    r => r.after.id = 'other', r => r.after.blocks[0].markdown += 'x', r => r.after.blocks[1].hash += 'x',
    r => r.after.blocks[2].id = 'replaced', r => r.after.blocks[2].hash = 'empty', r => r.after.seq++,
    r => r.after.blocks[2].markdown = '当前进度/v2｜记录版本：4｜下一步：校对',
  ]) {
    const copy = structuredClone(record); edit(copy);
    assert.throws(() => checkTransition(row, base, copy));
  }
});

test('R18 本地复核必须显式指定合成日志，不能自动遍历目录或信任未校验的输入清单', () => {
  let accessed = false;
  for (const bad of [undefined, { entries: [] }, { entries: [{ client: '../x', id: 'other' }] }]) {
    assert.throws(() => checkJournal(bad, () => { accessed = true; }));
  }
  assert.equal(accessed, false);
});

test('R18 纠错版与撤回版从最后正确的事实独立核对，不继承误写，不依赖现场手填的期望文本', async () => {
  const { checkRecoveryPair } = await import('../demo/round18/check-local.mjs');
  const { project } = await import('../demo/round18/projection.mjs');
  const seed = { kind: 'confirm', via: 'Chat', facts: { done: '制版', next: '印刷', due: '周二',
    reason: '材料延误', batch: 'Z13FAKE0' } };
  const change = { kind: 'correct', via: 'Codex', facts: { due: '周五', reason: '展馆检修' } };
  const withdraw = { kind: 'withdraw', via: 'Chat', fields: ['due', 'reason'] };
  const [, , prior, , fixed, last] = project([seed, change, { ...change, via: 'Chat',
    facts: { due: '周二', reason: '材料延误' } }, change, withdraw]);
  assert.equal(checkRecoveryPair([seed, change, withdraw], fixed, last), true);
  for (const bad of [fixed.replace('周五', '周二'), fixed.replace('展馆检修', '旧值'),
    fixed.replace('Chat-1', 'Codex-4'), fixed.replace('记录版本：4', '记录版本：3'), prior]) {
    assert.throws(() => checkRecoveryPair([seed, change, withdraw], bad, last));
  }
  for (const bad of [last.replace('已撤回', '未知'), last.replace('Chat-5', 'Chat-3'),
    last.replace('印刷', '装订'), last.replace('Z13FAKE0', 'OTHERABC')]) {
    assert.throws(() => checkRecoveryPair([seed, change, withdraw], fixed, bad));
  }
});
