// A01/A03/A09：合法记录走完整编码往返，不手补字段。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toWire, fromWire, makeBatch, verifyBatch, makeAck, verifyAck, WireError, recordCommitment } from './wire.mjs';
import { VECTORS } from './hash.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const examples = fs
  .readFileSync(path.resolve(here, '../../schemas/examples/records.jsonl'), 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));

const auth = examples.find((r) => r.kind === 'authorization' && r.grant_epoch === 3);
const retr = examples.find((r) => r.kind === 'retraction');
const rawA = examples.find((r) => r.kind === 'raw_event');
const claim = examples.find((r) => r.kind === 'claim');

test('合法授权正例往返后 grant_epoch 仍是 3，不会被补成 0', () => {
  const w = toWire(auth);
  assert.equal(w.grant_epoch, 3);
  const back = fromWire(w);
  assert.equal(back.grant_epoch, 3);
  assert.equal(back.state, auth.state);
});

test('撤回正例往返后 target.id 完整，target_id 指向同一个对象', () => {
  const w = toWire(retr);
  assert.equal(w.target_id, retr.target.id);
  assert.equal(fromWire(w).target.id, retr.target.id);
});

test('每条合法样例都能往返且承诺一致', () => {
  for (const rec of examples) {
    const w = toWire(rec);
    assert.equal(w.protocol, 'stage7.wire/1');
    assert.doesNotThrow(() => fromWire(w));
    assert.equal(recordCommitment(w), w.hash);
  }
});

test('缺 grant_epoch 的授权被拒收，错误码是 missing_field，不是填 0', () => {
  const w = toWire(auth);
  delete w.payload.grant_epoch;
  w.grant_epoch = null;
  assert.throws(() => fromWire(w), (e) => e instanceof WireError && e.code === 'missing_field');
});

test('缺 target.id 的撤回被拒收', () => {
  const w = toWire(retr);
  delete w.payload.target;
  w.target_id = null;
  assert.throws(() => fromWire(w), (e) => e.code === 'missing_field');
});

test('信封字段与 payload 不一致时拒收（投影篡改）', () => {
  const w = toWire(auth);
  w.grant_epoch = 4;
  assert.throws(() => fromWire(w), (e) => e.code === 'projection_mismatch' || e.code === 'hash_mismatch');
});

test('正文只改一个字，记录承诺就变（第三轮曾完全相同）', () => {
  const a = toWire({ ...rawA, content: { text: '今天下雨' } });
  const b = toWire({ ...rawA, content: { text: '今天下雪' } });
  assert.notEqual(a.hash, b.hash);
  assert.throws(() => fromWire({ ...b, hash: a.hash }), (e) => e.code === 'hash_mismatch');
});

test('独立 SHA-256 向量固定，换实现必须重算并解释', () => {
  assert.equal(VECTORS.empty, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(VECTORS.abc, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(VECTORS.nullFields.length, 64);
  assert.equal(VECTORS.nested.length, 64);
});

test('同 seq 原批可取回，重打包不会改变摘要', () => {
  const mk = () => makeBatch({ stream: 's', from_instance: 'A', incarnation: 1, seq: 1, auth_epoch: 1, records: [toWire(rawA)] });
  assert.equal(mk().batch_hash, mk().batch_hash);
});

test('同批同 ID 两版不递增时发送前拒绝', () => {
  const r = toWire(claim);
  assert.throws(
    () => makeBatch({ stream: 's', from_instance: 'A', incarnation: 1, seq: 1, auth_epoch: 1, records: [r, { ...r }] }),
    (e) => e.code === 'ambiguous_batch',
  );
});

test('同 ID 合法新版本可以同批', () => {
  const v1 = toWire(claim);
  const v2 = toWire({ ...claim, rev: claim.rev + 1, status: 'disputed' });
  const b = makeBatch({ stream: 's', from_instance: 'A', incarnation: 1, seq: 1, auth_epoch: 1, records: [v1, v2] });
  assert.equal(b.records.length, 2);
});

test('回执摘要绑定原批摘要与确认位置', () => {
  const batch = makeBatch({ stream: 's', from_instance: 'A', incarnation: 1, seq: 1, auth_epoch: 1, records: [toWire(rawA)] });
  const ack = makeAck({ stream: 's', to_instance: 'B', seq: 1, batch_hash: batch.batch_hash, status: 'applied' });
  verifyAck(ack);
  assert.throws(() => verifyAck({ ...ack, seq: 2 }), (e) => e.code === 'ack_hash_mismatch');
});

test('批次里改动任一记录的 payload，批次摘要随之改变', () => {
  const base = makeBatch({ stream: 's', from_instance: 'A', incarnation: 1, seq: 1, auth_epoch: 1, records: [toWire(rawA)] });
  const tamperedWire = toWire({ ...rawA, content: { text: '改过' } });
  assert.notEqual(base.records[0].hash, tamperedWire.hash);
  assert.throws(() => verifyBatch({ ...base, records: [tamperedWire], record_hashes: [tamperedWire.hash] }), (e) => e.code === 'batch_hash_mismatch');
  assert.throws(() => verifyBatch({ ...base, records: [tamperedWire] }), (e) => e.code === 'record_hashes_mismatch');
});
