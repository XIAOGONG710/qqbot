import test from 'node:test';
import assert from 'node:assert/strict';
import { project } from '../demo/round18/projection.mjs';
import { propose } from '../demo/round19/intake.mjs';
import { blankView, step } from '../demo/round19/fold.mjs';
import { blank, initial, correction, withdraw, v1, v2, v3 } from './round19-fixtures.mjs';

const offer = f => { const { scope, message } = f(); return propose(scope, message); };

test('R19 同值重复不会更改版号和来源，撤回在单步重放后也不会恢复', () => {
  const start = blankView();
  assert.equal(start.text, blank);
  const first = step(start, offer(initial));
  assert.equal(first.text, v1);
  const repeated = step(first, { ...offer(initial), via: 'Codex' });
  assert.equal(repeated.text, v1);
  const second = step(repeated, offer(correction));
  assert.equal(second.text, v2);
  const last = step(second, offer(withdraw));
  assert.equal(last.text, v3);
  assert.equal(first.text, v1);
  assert.throws(() => step(last, offer(correction)), /withdrawn/);
});

test('R19 对照旧版完整重算，混合来源、部分同值、重复确认、最终撤回逐版一致', () => {
  const edits = [offer(initial), offer(initial)];
  for (let i = 0; i < 42; i++) {
    edits.push({ via: i % 3 ? 'Chat' : 'Codex', kind: 'correct',
      facts: { due: i % 2 ? '周四' : '周六', reason: i % 3 ? '印厂调整' : '场地占用' } });
  }
  edits.push(offer(withdraw));
  const expected = project(edits);
  let view = blankView();
  for (const [i, edit] of edits.entries()) {
    view = step(view, edit);
    assert.equal(view.text, expected[i + 1]);
  }
  assert.equal(view.record.rev, 44);
});
