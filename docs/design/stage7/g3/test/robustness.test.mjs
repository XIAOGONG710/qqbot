// G3 稳健性：副本快照损坏/陈旧/被篡改、inbox 截断；权威账本尾部损坏。全部真子进程重启验证
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startPair, startAuthority, restartReplica, restartAuthority, commitRaw } from './helpers.mjs';

test('G3-R1 副本快照损坏：不当作空状态，从 inbox 链式日志重建后内容仍在', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  const sy = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(sy.ok, true, JSON.stringify(sy));
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 1);

  await p.b.stop();
  fs.writeFileSync(path.join(p.bDir, 'state.json'), '{broken json', 'utf8');
  p.b = await restartReplica(p.bDir, p.port);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.ok(sb.recovered.state, '必须记录快照损坏：' + JSON.stringify(sb.recovered));
  assert.equal(sb.lastAppliedSeq, 1, '进度不得倒退');
  assert.equal(sb.records, 2);
  const rd = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' });
  assert.equal(rd.ok, true, JSON.stringify(rd));
  assert.equal(rd.record.payload.content.text, '一');
});

test('G3-R2 旧副本快照恢复：快照落后于 inbox 时不直接用旧快照，从 inbox 重放追平', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  const oldSnap = fs.readFileSync(path.join(p.bDir, 'state.json'), 'utf8');

  await commitRaw(p.a, 'ev2', '二');
  const sy2 = await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  assert.equal(sy2.ok, true, JSON.stringify(sy2));
  let sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 2);

  await p.b.stop();
  fs.writeFileSync(path.join(p.bDir, 'state.json'), oldSnap, 'utf8');
  p.b = await restartReplica(p.bDir, p.port);
  sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.lastAppliedSeq, 2, '旧快照不得让进度倒退：' + JSON.stringify(sb));
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev2' })).ok, true);
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' })).ok, true);
});

test('G3-R3 副本快照被篡改（校验和不符）：隔离后从 inbox 重放，读到原值', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '原始正文');
  await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  await p.b.stop();
  const snap = JSON.parse(fs.readFileSync(path.join(p.bDir, 'state.json'), 'utf8'));
  const rec = snap.records.find((r) => r.kind === 'raw_event');
  rec.payload.content.text = '被篡改';
  fs.writeFileSync(path.join(p.bDir, 'state.json'), JSON.stringify(snap), 'utf8');
  p.b = await restartReplica(p.bDir, p.port);
  const sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.recovered.state, 'checksum_mismatch', JSON.stringify(sb.recovered));
  assert.equal(sb.lastAppliedSeq, 1);
  const rd = await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' });
  assert.equal(rd.ok, true);
  assert.equal(rd.record.payload.content.text, '原始正文', '不得使用被篡改的快照');
  assert.ok(fs.readdirSync(p.bDir).some((f) => f.includes('state.json.corrupt')), '损坏副本应隔离保留');
});

test('G3-R4 副本 inbox 尾部截断：截到最后有效记录，进度与内容保留，损坏副本另存', async (t) => {
  const p = await startPair();
  t.after(() => p.cleanup());
  await commitRaw(p.a, 'ev1', '一');
  await p.a.send({ cmd: 'sync', timeoutMs: 3000 });
  await p.b.stop();
  const inboxFile = path.join(p.bDir, 'inbox.jsonl');
  const before = fs.readFileSync(inboxFile, 'utf8');
  fs.appendFileSync(inboxFile, '{"seq":99,"prev":"x","data":{"half', 'utf8');
  p.b = await restartReplica(p.bDir, p.port);
  const sb = (await p.b.send({ cmd: 'status' })).status;
  assert.equal(sb.recovered.inbox?.reason, 'bad_json', JSON.stringify(sb.recovered));
  assert.equal(sb.recovered.inbox.kept, 1);
  assert.equal(sb.lastAppliedSeq, 1);
  assert.equal(fs.readFileSync(inboxFile, 'utf8'), before, '日志应被截回最后有效记录');
  assert.equal((await p.b.send({ cmd: 'read', kind: 'raw_event', id: 'ev1' })).ok, true);
});

test('G3-R5 权威账本尾部损坏：重启截回最后有效记录，已提交内容不丢，seq 不倒退', async (t) => {
  const dir = (await import('./helpers.mjs')).makeTempDir();
  const a = await startAuthority(dir);
  t.after(async () => { await a.stop(); });
  await commitRaw(a, 'ev1', '一');
  const stBefore = (await a.send({ cmd: 'status' })).status;
  await a.stop();
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), '{"seq":50,"prev":"bad', 'utf8');
  const a2 = await restartAuthority(dir, a.port);
  const stAfter = (await a2.send({ cmd: 'status' })).status;
  assert.ok(stAfter.recovered_log, '损坏必须被记录');
  assert.equal(stAfter.seq, stBefore.seq);
  const rd = await a2.send({ cmd: 'get', kind: 'raw_event', id: 'ev1' });
  assert.equal(rd.record.id, 'ev1');
  assert.equal(rd.readable, true);
  await a2.stop();
});
