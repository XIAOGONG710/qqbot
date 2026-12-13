// 第六阶段 D8/D9：外部动作统一事务边界。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { PermissionError, SharedConfirmationLayer2, StateError } from '../lib/layer2.mjs';
import { ShardedStore } from '../lib/store2.mjs';

const WORKER = join(import.meta.dirname, 'helpers', 'worker.mjs');
const mkdir = () => mkdtempSync(join(tmpdir(), 's6-ext-'));
const entries = (dir) => new ShardedStore(dir).entries();

test('begin 持久化：新实例仍能看到未完成动作', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  a.beginExternal({ tool: 'shell', summary: '读文件' });
  const b = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const pending = b.pendingExternals();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].tool, 'shell');
});

test('提交推进 revision，重复提交幂等且不再推进', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const h = a.beginExternal({ tool: 'shell' });
  const first = a.commitExternal(h, { outcome: 'ok' });
  const rev1 = a.revision();
  const second = a.commitExternal(h, { outcome: 'ok' });
  assert.equal(second.id, first.id, '重复提交返回同一条记录');
  assert.equal(a.revision(), rev1, '幂等提交不能再推进 revision');
  assert.equal(entries(d).filter((e) => e.kind === 'external-done').length, 1);
});

test('进程在动作中途被杀：重启后能识别未完成，并允许正常提交', async () => {
  const d = mkdir();
  new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const child = spawn(process.execPath, [WORKER, 'external-begin', d, 'shell', '半途中断'], { stdio: 'ignore' });
  await new Promise((resolve) => child.on('exit', resolve));

  const fresh = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const pending = fresh.pendingExternals();
  assert.equal(pending.length, 1, '重启后必须识别未完成的外部动作');
  fresh.commitExternal(pending[0].handle);
  assert.equal(fresh.pendingExternals().length, 0);
});

test('撤销后提交：抛错、记 irreversible、绝不写 done', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const h = a.beginExternal({ tool: 'shell' });
  a.revokeActor();
  assert.throws(() => a.commitExternal(h), PermissionError);
  const list = entries(d);
  assert.equal(list.filter((e) => e.kind === 'external-done').length, 0);
  const irr = list.filter((e) => e.kind === 'irreversible');
  assert.equal(irr.length, 1);
  assert.equal(irr[0].state, 'may-have-executed');
  // 再提交一次也不能变成成功，irreversible 保持一条
  assert.throws(() => a.commitExternal(h), PermissionError);
  assert.equal(entries(d).filter((e) => e.kind === 'irreversible').length, 1);
});

test('不存在的 handle 提交：抛 StateError，不落记录', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  assert.throws(() => a.commitExternal('nope'), StateError);
  assert.equal(entries(d).filter((e) => e.kind.startsWith?.('external')).length, 0);
});
