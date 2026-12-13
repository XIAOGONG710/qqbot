// 第六阶段 D2/D3：meta.json 崩溃恢复。真子进程在写 meta 前后被 SIGKILL。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { SharedConfirmationLayer2 } from '../lib/layer2.mjs';
import { ShardedStore } from '../lib/store2.mjs';

const WORKER = join(import.meta.dirname, 'helpers', 'worker.mjs');
const mkdir = () => mkdtempSync(join(tmpdir(), 's6-meta-'));
const revSum = (rev) => createHash('sha1').update(`rev:${rev}`).digest('hex').slice(0, 16);

function crashAppend(dir, point) {
  const child = spawn(process.execPath, [WORKER, 'append', dir, 'chat', `崩溃 ${point}`], {
    env: { ...process.env, SC_CRASH_AT: point },
    stdio: 'ignore',
  });
  return new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
}

function metaValid(dir) {
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  return { meta, valid: meta.sum === revSum(meta.rev) && Number.isFinite(meta.rev) };
}

for (const point of ['before-meta-write', 'during-meta-write', 'after-meta-write']) {
  test(`崩溃在 ${point}：重启后 revision 不倒退、meta 可重建、事件不丢`, async () => {
    const d = mkdir();
    const first = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
    const before = first.appendEvent({ source: 'chat', text: '前一条' });
    const revBefore = first.revision();
    assert.ok(revBefore >= 1);

    const result = await crashAppend(d, point);
    assert.notEqual(result.code, 0, '应被强制终止');

    const fresh = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
    const revAfter = fresh.revision();
    assert.ok(revAfter >= revBefore, `revision 不得倒退：${revBefore} → ${revAfter}`);
    const { valid } = metaValid(d);
    assert.equal(valid, true, '损坏的 meta 必须被重建为带校验和的有效文件');
    const events = new ShardedStore(d).entries().filter((e) => e.kind === 'event');
    assert.ok(events.some((e) => e.id === before.id), '崩溃前的事件不能丢');
    // 恢复后还能继续写（崩溃留下的锁文件要能被回收）
    fresh.appendEvent({ source: 'chat', text: '恢复后的一条' });
    assert.equal(fresh.revision(), revAfter + 1);
  });
}

test('meta 被写成半截 JSON：新实例从 rev.log 重建，不把解析失败当 rev=0', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  a.appendEvent({ source: 'chat', text: '一' });
  a.appendEvent({ source: 'chat', text: '二' });
  const revBefore = a.revision();
  writeFileSync(join(d, 'meta.json'), '{"rev": 2, "su');

  const b = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  assert.equal(b.revision(), revBefore, '必须回到崩溃前的 revision，而不是 0');
  assert.equal(metaValid(d).valid, true);
  assert.equal(b.read().items.length >= 0, true);
});

test('meta 校验和不符：按损坏处理并用 rev.log 重建', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  a.appendEvent({ source: 'chat', text: '一' });
  const rev = a.revision();
  writeFileSync(join(d, 'meta.json'), JSON.stringify({ rev: 999, sum: 'deadbeef' }));
  const b = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  assert.equal(b.revision(), rev);
  assert.equal(metaValid(d).valid, true);
});

test('5 个实例同时读损坏中的 meta：都拿到同一个非零 revision', async () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  a.appendEvent({ source: 'chat', text: '一' });
  const expected = a.revision();
  writeFileSync(join(d, 'meta.json'), '{"rev":');

  const revs = await Promise.all(
    Array.from({ length: 5 }, () =>
      new Promise((resolve) => setImmediate(() => resolve(new SharedConfirmationLayer2({ dir: d, actor: 'x' }).revision()))),
    ),
  );
  assert.equal(new Set(revs).size, 1, `并发重建必须收敛到同一个值：${revs.join(',')}`);
  assert.equal(revs[0], expected);
});

test('meta 和 rev.log 都被删：用条目数兜底，仍然不返回 0', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  a.appendEvent({ source: 'chat', text: '一' });
  a.appendEvent({ source: 'chat', text: '二' });
  unlinkSync(join(d, 'meta.json'));
  if (existsSync(join(d, 'rev.log'))) unlinkSync(join(d, 'rev.log'));

  const b = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  assert.ok(b.revision() >= 2, `至少等于条目数，实际 ${b.revision()}`);
});
