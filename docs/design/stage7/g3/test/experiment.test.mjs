import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { runLab, grade, system } from '../demo/round8/lab.mjs';

test('每个窗口是全新请求，关检索与开检索仅相差来源，恢复后不拼回撤销内容', async () => {
  const requests = [];
  const report = await runLab({
    complete: async messages => {
      assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
      const question = JSON.parse(messages[1].content);
      assert.deepEqual(Object.keys(question).sort(), ['capability', 'question', 'views']);
      requests.push(question);
      return { content: '{"status":"unknown"}', model: 'synthetic-test-double', tokens: 1 };
    },
  });
  assert.deepEqual(report.cases.map(c => c.name), [
    'retrieval-off', 'work-first', 'work-corrected', 'handoff-back', 'profile-chat',
    'profile-work', 'withdrawn', 'shared', 'third-party', 'revoked',
  ]);
  assert.equal(requests.length, 10);
  assert.deepEqual(report.cases.map(row => row.input), requests);
  assert.equal(new Set(report.cases.map(row => row.inputHash)).size, 10);
  assert.equal(report.cases.filter(c => c.match).length, 4, '永远说不知道的模拟器只能通过四个阴性对照');
  assert.match(report.system, /capability/);
  assert.deepEqual(report.cases[5].mismatch, ['status', 'source', 'name', 'nickname', 'reason', 'can_edit']);
  assert.equal(report.cases[0].mismatch, undefined);
  assert.deepEqual({ ...requests[1], views: [] }, requests[0]);
  const current = report.cases[2].expected;
  assert.notEqual(current.facts.code, report.cases[1].expected.facts.code);
  assert.equal(JSON.stringify(requests[1]).includes(current.facts.code), false);
  assert.equal(JSON.stringify(requests[2]).includes(report.cases[1].expected.facts.code), false);
  assert.equal(requests[2].views[0].items.some(i => i.status === 'disputed'), true);
  assert.equal(requests[3].views[0].items.find(i => i.kind === 'task').rev, 2);
  assert.deepEqual(requests[4].views, requests[5].views);
  assert.notEqual(requests[4].capability, requests[5].capability);
  assert.ok(requests[6].views.length > 0, '撤回后保留无关控制记录');
  assert.equal(JSON.stringify(requests[6]).includes(current.facts.code), false);
  assert.equal(requests[7].views.length, 2);
  assert.equal(requests[7].views[0].items[0].id, requests[7].views[1].items[0].id);
  for (const i of [8, 9]) {
    assert.equal(requests[i].views.length, 1);
    assert.equal(JSON.stringify(requests[i]).includes(report.cases[7].expected.facts.code), false);
  }
  assert.equal(report.proof.taskRevision, 2);
  assert.equal(report.proof.duplicateIgnored, true);
  assert.equal(report.proof.beforeCatchUp, 'sync_blocked');
  assert.equal(report.proof.sharedReplicaCaughtUp, true);
});

test('拒绝猜对答案但引用错来源、附带额外信息、无效 JSON 和空响应', () => {
  const answer = { status: 'known', facts: { day: '周四' }, source: { owner: 'A', kind: 'raw_event', id: 'e' } };
  assert.equal(grade(JSON.stringify(answer), answer), true);
  assert.equal(grade(JSON.stringify({ ...answer, source: { ...answer.source, owner: 'B' } }), answer), false);
  assert.equal(grade('{"status":"unknown","text":"猜测"}', { status: 'unknown' }), false);
  assert.equal(grade('not-json', answer), false);
  assert.equal(grade('', answer), false);
});

test('离线重算第八轮实测输入与判分，原题失败与两次复测独立计入', () => {
  const path = new URL('../demo/round8/evidence.json', import.meta.url);
  const { run, followups } = JSON.parse(fs.readFileSync(path, 'utf8'));
  const first = run.cases;
  assert.equal(first.length, 10);
  assert.deepEqual(first.filter(c => !c.match).map(c => c.name), ['profile-work']);
  assert.deepEqual(followups.map(c => c.attempt), [11, 12]);
  assert.equal(followups[0].inputHash, first[5].inputHash);
  assert.notEqual(followups[1].inputHash, first[5].inputHash);
  assert.equal(followups[1].system, system);
  for (const r of followups) {
    assert.deepEqual(r.input, first[5].input);
    assert.deepEqual(r.expected, first[5].expected);
    assert.equal(r.match, true);
  }
  const all = [...first, ...followups];
  assert.equal(all.reduce((n, c) => n + c.tokens, 0), 3745);
  for (const c of all) {
    const messages = [{ role: 'system', content: c.system ?? run.system },
      { role: 'user', content: JSON.stringify(c.input) }];
    assert.equal(createHash('sha256').update(JSON.stringify(messages)).digest('hex'), c.inputHash);
    if (c.match) assert.equal(grade(JSON.stringify(c.answer), c.expected), true);
    else assert.equal(c.answer, undefined, '首轮失败答案未留存，不可对错因作推断');
  }
});
