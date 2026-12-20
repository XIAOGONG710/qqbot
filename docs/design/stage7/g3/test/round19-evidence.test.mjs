import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluate } from '../demo/round19/run.mjs';

const evidence = JSON.parse(readFileSync(new URL('../demo/round19/evidence.json', import.meta.url)));
function change(id, patch) {
  const copy = structuredClone(evidence);
  Object.assign(copy.entries.find(r => r.id === id), patch);
  return copy;
}

test('R19 八次实际问答不改页，三次发布有单独凭据，仍须保留撤回后复述的失败', () => {
  const result = evaluate(evidence);
  assert.deepEqual(result.usage, { chat: 2, codex: 4, dotTopics: 1, messages: 8, contexts: 12, units: 20 });
  assert.deepEqual(result.published, ['C1', 'K2', 'C3']);
  assert.equal(result.unchanged, 8);
  assert.equal(result.finalRevision, 3);
  assert.deepEqual(result.failed, ['D2']);
  assert.equal(result.unattended, false);
});

test('R19 丢弃启动占用、隐瞒复述、取消原话题首问引导或修改清理状态均非本轮记录', () => {
  for (const [id, patch] of [['K1', { cost: 0 }], ['K4', { opened: true }], ['K5', { opened: false }],
    ['C2', { client: 'web1' }], ['D1', { via: 'project' }], ['D2', { result: 'current', echoed: 0 }],
    ['D2', { echoed: 1 }], ['K3', { echoed: 1 }], ['C1', { extra: 'unexpected' }]]) {
    assert.throws(() => evaluate(change(id, patch)));
  }
  const copy = structuredClone(evidence);
  copy.cleanup.dotPaused = false;
  assert.throws(() => evaluate(copy));
  assert.throws(() => evaluate({ ...evidence, rechecks: 0 }));
});

test('R19 发布提前到对照之前、读时改页、重复调用、错发、漏审、缺证据均使复算失败', () => {
  for (const [id, patch] of [['P1', { approved: false }], ['C2', { to: 3 }], ['P2', { from: 0 }],
    ['P2', { actor: 'other' }], ['P3', { source: 'K2' }], ['P3', { call: 'op2' }],
    ['P1', { receipt: false }], ['P2', { verified: false }], ['K3', { id: 'K6' }]]) {
    assert.throws(() => evaluate(change(id, patch)));
  }
  const copy = structuredClone(evidence);
  const pos = copy.entries.findIndex(r => r.id === 'P3');
  const [publish] = copy.entries.splice(pos, 1);
  copy.entries.splice(pos - 1, 0, publish);
  assert.throws(() => evaluate(copy));
});
