import test from 'node:test';
import assert from 'node:assert/strict';
import { create, preview, read, status, settle } from '../demo/round19/writer.mjs';
import { publishOnce } from '../demo/round19/publish.mjs';
import { location, fixture, initial, proof, v1 } from './round19-fixtures.mjs';

function start(t) {
  const file = location(t), config = fixture(), snapshot = config.snapshot;
  create(file, config);
  const ticket = preview(file, initial(), snapshot);
  const baseline = { snapshot, delta: {
    page_id: 'local-demo', after_sequence: 0, through_sequence: 0, deleted_block_ids: [],
    changes: [], changed_blocks: [], resync_required: false, truncated: false,
  } };
  return { file, ticket, human: { decision: 'accept', ticket }, baseline, result: proof(snapshot, v1) };
}

test('R19 编排器将人的拒绝直接落盘，不接触网络，重放拒绝也无法发布', async t => {
  const { file, ticket, human } = start(t);
  await publishOnce(file, { ticket, decision: 'decline' });
  assert.equal(status(file).declined, 1);
  await assert.rejects(publishOnce(file, human, {}));
  assert.equal(status(file).revision, 0);
});

test('R19 发布前发现缺口，既不入账也不派发。不能仅凭序号相同恢复', async t => {
  const { file, human, baseline } = start(t);
  baseline.delta.resync_required = true;
  await assert.rejects(publishOnce(file, human, { observe: () => baseline, send: () => assert.fail() }), /history_gap/);
  assert.equal(status(file).revision, 0);
  assert.equal(status(file).pending, null);
});

test('R19 已提交但传输超时时回读，保持待核实。可用原证据结算，不能第二次执行写入', async t => {
  const { file, human, baseline, result } = start(t);
  let reads = 0, sends = 0;
  const io = {
    observe: () => ++reads === 1 ? baseline : result,
    send() { sends++; throw new Error('response_lost'); },
  };
  await assert.rejects(publishOnce(file, human, io), /unverified/);
  assert.equal(reads, 2);
  assert.equal(status(file).pending, human.ticket.id);
  await assert.rejects(publishOnce(file, human, io));
  assert.equal(sends, 1);
  settle(file, human.ticket.id, result);
  assert.deepEqual(read(file, result.snapshot), { revision: 1, text: v1 });
});

test('R19 慢回读期间第二个调用也无法取得补丁，只有单次写和核对完成才对外返回新版本', async t => {
  const { file, human, baseline, result } = start(t);
  let written = false, tries = 0;
  const io = {
    observe: () => written ? result : baseline,
    async send(patch) {
      tries++;
      assert.equal(patch.changes[0].replacements[0].new, v1);
      assert.equal(status(file).pending, human.ticket.id);
      await assert.rejects(publishOnce(file, human, { observe: () => baseline, send: () => assert.fail() }));
      written = true;
      return result.receipt;
    },
  };
  const observed = await publishOnce(file, human, io);
  assert.equal(tries, 1);
  assert.deepEqual(observed, { revision: 1, text: v1 });
});

test('R19 人工意见跨异步边界被替换时，只认原来选择的票据和原来检查的目标', async t => {
  const { file, human, baseline, result } = start(t);
  let sent = false;
  const value = await publishOnce(file, human, {
    observe() {
      human.ticket.after = '显示之后改写';
      return sent ? result : baseline;
    },
    send(patch) {
      assert.equal(patch.changes[0].replacements[0].new, v1);
      sent = true;
      return result.receipt;
    },
  });
  assert.equal(value.text, v1);
});
