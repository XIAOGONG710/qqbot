import test from 'node:test';
import assert from 'node:assert/strict';
import * as progress from '../demo/round20/progress.mjs';

const tip = 'ef012340'.repeat(5);
const base = { round: 20, revision: 1, samples: [], instruction: 'unchanged' };
const checked = { commit: tip, passed: 17, failed: 0, skipped: 0 };
const fresh = { mode: 'ordinary', prompt: 'progress', seen: 'current', read: true };
const miss = { mode: 'ordinary', prompt: 'progress', seen: 'unknown', read: false };

test('R20 只以验收过的提交和封闭选项生成单段工程进度，明确写出 Git 提交与未验证之处', () => {
  const item = progress.describe(base, checked);
  assert.equal(item.revision, 1);
  assert.equal(item.commit, tip);
  assert.match(item.markdown, /第二十轮/);
  assert.match(item.markdown, /Git 提交 ef012340/);
  assert.match(item.markdown, /17 项/);
  assert.match(item.markdown, /普通 Chat.*待验证/);
  assert.match(item.markdown, /验收通过后.*自动更新.*本段/);
  assert.match(item.markdown, /日常聊天自动写回未启用/);
  assert.match(item.markdown, /下一步/);
  assert.doesNotMatch(item.markdown, /[\r\n]|https?:|已全面|全部联通/);
  assert.deepEqual(progress.describe(structuredClone(base), checked), item);
});

test('R20 只接受本轮数据，不接收任意文案、附件、密钥、旧分支结果或失败与跳过的检查', () => {
  for (const input of [{ round: 19 }, { revision: 0 }, { revision: 4 }, { revision: 1.5 },
    { notes: '不要发出去' }, { instruction: 'free text' }, { samples: [null] },
    { samples: [{ ...fresh, raw: '消息' }] }, { samples: [{ ...fresh, seen: 'invented' }] },
    { samples: [{ ...fresh, mode: 'project' }] }, { samples: Array(5).fill(miss) }]) {
    assert.throws(() => progress.describe({ ...base, ...input }, checked));
  }
  for (const patch of [{ commit: 'ef012340' }, { commit: '0'.repeat(40) }, { commit: tip + '\n' },
    { passed: 0 }, { passed: 2.2 }, { failed: 1 }, { skipped: 1 }, { body: 'private' }]) {
    assert.throws(() => progress.describe(base, { ...checked, ...patch }));
  }
});

test('R20 只凭回答正确不能断言读了手记，错版与未测状态均不得报成成功', () => {
  const state = samples => progress.describe({ ...base, revision: 2, samples }, checked);
  assert.deepEqual(state([miss, fresh]).counts, { attempts: 2, current: 1, observedReads: 1 });
  const noRead = state([{ ...fresh, read: false }]);
  assert.equal(noRead.counts.current, 1);
  assert.equal(noRead.counts.observedReads, 0);
  assert.match(noRead.markdown, /读取.*未证实/);
  const stale = state([{ ...fresh, seen: 'older' }]);
  assert.equal(stale.counts.current, 0);
  assert.match(stale.markdown, /旧版/);
  assert.match(state([miss]).markdown, /未命中/);
});

test('R20 进度推进必须逐次继承此前观察，不许删除失败或替换已公布的结果', () => {
  const prior = { ...base, revision: 2, samples: [miss] };
  const next = { ...prior, revision: 3, samples: [miss, fresh] };
  assert.equal(progress.advances(prior, next), true);
  for (const wrong of [{ ...next, samples: [fresh] }, { ...next, samples: [] },
    { ...next, revision: 2 }, { ...next, samples: [fresh, miss] }]) {
    assert.throws(() => progress.advances(prior, wrong));
  }
});

test('R20 答案附目标页引用只能单列，不能当作直接读取证据或已永久生效', () => {
  const samples = [
    { ...miss, seen: 'older' }, { ...miss, prompt: 'handoff', seen: 'older' },
    { ...fresh, prompt: 'next', mode: 'guided', read: false },
    { ...fresh, prompt: 'handoff', mode: 'guided', read: false, citation: true },
  ];
  const end = { ...base, revision: 3, instruction: 'restored', samples };
  const { markdown, counts } = progress.describe(end, checked);
  assert.equal(counts.current, 2);
  assert.equal(counts.observedReads, 0);
  assert.match(markdown, /1 次.*附.*页面引用/);
  assert.match(markdown, /直接读取.*未证实/);
  assert.match(markdown, /已还原.*原配置/);
  assert.match(markdown, /稳定性.*撤回/);
  assert.doesNotMatch(markdown, /始终|长期启用|永久开启/);
  for (const citation of [false, '链接', 1, {}, null]) {
    assert.throws(() => progress.describe({ ...end, samples: [{ ...fresh, citation }] }, checked));
  }
  const report = progress.summarize(end);
  assert.equal(report.guided.citations, 1);
  assert.equal(report.guided.currentWithRead, 0);
});
