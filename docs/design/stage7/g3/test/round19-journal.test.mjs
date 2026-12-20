import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLog, viewLog, append } from '../demo/round19/journal.mjs';

function target(t) {
  const folder = mkdtempSync(join(tmpdir(), 'demo-r19-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, 'isolated.sqlite');
}

test('R19 旧路径绝不被重新初始化，未建账时查询和更新均不创建文件', t => {
  const file = target(t);
  assert.throws(() => viewLog(file));
  assert.throws(() => append(file, () => ({ type: 'fake' })));
  assert.equal(existsSync(file), false);
  createLog(file, { project: 'first' });
  assert.throws(() => createLog(file, { project: 'second' }));
  assert.deepEqual(viewLog(file), [{ project: 'first' }]);
});

test('R19 重开后读到完整记录，回调失败、无操作和异步决定均不能追加', t => {
  const file = target(t);
  createLog(file, { rev: 0 });
  append(file, log => ({ rev: log.length }));
  assert.throws(() => append(file, () => { throw new Error('stop'); }), /stop/);
  append(file, () => null);
  assert.throws(() => append(file, async () => ({ rev: 3 })));
  assert.throws(() => append(file, () => ({ rev: undefined })));
  const log = viewLog(file);
  log[0].rev = 3;
  assert.deepEqual(viewLog(file), [{ rev: 0 }, { rev: 1 }]);
});

test('R19 更新和删除原记录遭拒，缺少尾事件或损坏正文时读写均停下', t => {
  for (const kind of ['missing', 'changed', 'head']) {
    const file = target(t);
    createLog(file, { rev: 0 });
    append(file, () => ({ rev: 1 }));
    const db = new DatabaseSync(file);
    try {
      assert.throws(() => db.exec('DELETE FROM events WHERE n=2'), /immutable/);
      assert.throws(() => db.exec("UPDATE events SET body='{}' WHERE n=1"), /immutable/);
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all()) {
        db.exec('DROP TRIGGER ' + name);
      }
      if (kind === 'missing') db.exec('DELETE FROM events WHERE n=2');
      if (kind === 'changed') db.exec("UPDATE events SET body='{}' WHERE n=1");
      if (kind === 'head') db.exec("UPDATE head SET digest='x'");
    } finally { db.close(); }
    assert.throws(() => viewLog(file), /damaged_log/);
    assert.throws(() => append(file, () => ({ rev: 2 })), /damaged_log/);
  }
});
