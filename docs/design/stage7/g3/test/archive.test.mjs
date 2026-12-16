import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readdirSync, writeFileSync } from 'node:fs';
import { readJsonSnapshot, writeJsonSnapshot } from '../lib/durable.mjs';
import { startPair, commitRaw, restartAuthority, restartReplica, makeTempDir, disposeLab } from './helpers.mjs';

test('权威进程重启后仍能精确重发已确认旧批，不能靠新检查点冒充旧批', async t => {
  const p = await startPair('g3-r10-archive-', { disposable: true });
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'first', '第一批');
  assert.ok((await p.a.send({ cmd: 'sync' })).acked);
  const before = await p.a.send({ cmd: 'resend', seq: 1, timeoutMs: 3000 });
  assert.equal(before.ack.status, 'duplicate');
  await p.b.stop();
  await p.a.stop();
  p.a = await restartAuthority(p.aDir, p.port);
  p.b = await restartReplica(p.bDir, p.port);
  const after = await p.a.send({ cmd: 'resend', seq: 1, timeoutMs: 3000 });
  assert.ok(after.acked, 'restart resend: ' + JSON.stringify(after));
  assert.equal(after.ack.status, 'duplicate');
  assert.equal((await p.b.send({ cmd: 'status' })).status.lastAppliedSeq, 1);
  assert.equal(readdirSync(p.aDir).some(n => n.startsWith('archive.json.corrupt-')), false);
});

function archiveFile(t) {
  const dir = makeTempDir('g3-r10-reader-');
  t.after(() => disposeLab(dir));
  return join(dir, 'archive.json');
}

test('原有数字键归档按连续编号复原，含空归档与两位数下标，不改变普通对象的解释', t => {
  const file = archiveFile(t);
  for (const rows of [[], [{ seq: 1 }], Array.from({ length: 13 }, (_, i) => ({ seq: i + 1 }))]) {
    // 独立重现旧格式。单字段对象的 JSON 顺序在这里与契约一致。
    const _checksum = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    writeFileSync(file, JSON.stringify({ ...rows, _checksum }));
    assert.deepEqual(readJsonSnapshot(file, { arrayRoot: true }), { ok: true, value: rows });
  }
  writeJsonSnapshot(file, { 0: '普通对象' });
  assert.deepEqual(readJsonSnapshot(file).value, { 0: '普通对象' });
  assert.equal(readJsonSnapshot(file, { arrayRoot: true }).ok, false);
});

test('归档内容改变、缺少索引、有额外字段或丢失校验均不能恢复为可信批次', t => {
  const file = archiveFile(t);
  const _checksum = createHash('sha256').update('[{"seq":1}]').digest('hex');
  for (const bad of [
    { 0: { seq: 2 }, _checksum }, { 1: { seq: 1 }, _checksum },
    { '00': { seq: 1 }, _checksum }, { 0: { seq: 1 }, extra: true, _checksum },
    { 0: { seq: 1 } }, [{ seq: 1 }], null,
  ]) {
    writeFileSync(file, JSON.stringify(bad));
    const r = readJsonSnapshot(file, { arrayRoot: true });
    assert.equal(r.ok, false);
    assert.ok(r.backup);
  }
});

test('冷启动进程在就绪前退出，控制器必须结束等待并向上报告失败', async t => {
  const p = await startPair('g3-r10-early-exit-', { disposable: true });
  t.after(() => p.cleanup());
  await p.b.stop();
  await p.a.stop();
  writeFileSync(join(p.aDir, 'keys', 'keys.json'), 'broken');
  writeFileSync(join(p.bDir, 'keys.json'), 'broken');
  for (const [role, start] of [
    ['authority', () => restartAuthority(p.aDir, p.port)],
    ['replica', () => restartReplica(p.bDir, p.port)],
  ]) {
    let timer;
    const pending = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('still_waiting')), 10000);
    });
    try {
      await assert.rejects(Promise.race([start(), pending]), new RegExp(role + '_exited_before_ready'));
    } finally { clearTimeout(timer); }
  }
});
