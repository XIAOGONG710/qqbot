import test from 'node:test';
import assert from 'node:assert/strict';
import { readerOptions, allowRead } from '../demo/round19/reader.mjs';
import { create, preview, decide, settle, read } from '../demo/round19/writer.mjs';
import { fixture, topic, initial, proof, location, v1 } from './round19-fixtures.mjs';

const current = { threadId: 'local', turnId: 'read1' };
const request = () => ({ method: 'item/tool/call', id: 7, params: {
  ...current, tool: 'read_exhibit_progress', arguments: {}, namespace: null, callId: 'read-call',
} });
function setup(t) {
  const file = location(t), config = fixture(), base = config.snapshot;
  config.snapshot.page.content.blocks[1].markdown = '取件柜号：未知';
  create(file, config);
  const ticket = preview(file, initial(), base);
  decide(file, { ticket, decision: 'accept' }, base);
  const proof1 = proof(base, v1);
  settle(file, ticket.id, proof1);
  return { file, snapshot: proof1.snapshot };
}

test('R19 隔离会话工具声明只给一个无参数查询，不能传入路径或变更', () => {
  const params = readerOptions('isolated-folder', topic);
  assert.equal(params.ephemeral, true);
  assert.equal(params.isolatedDynamicTools, true);
  assert.ok(params.baseInstructions?.trim().length > 0, 'server requires explicit base instructions');
  assert.ok(params.developerInstructions?.trim().length > 0, 'server requires explicit developer instructions');
  assert.equal(params.sandbox, 'read-only');
  assert.equal(params.approvalPolicy, 'on-request');
  assert.equal(params.dynamicTools.length, 1);
  const [spec] = params.dynamicTools;
  assert.equal(spec.name, 'read_exhibit_progress');
  assert.deepEqual(spec.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  assert.doesNotMatch(JSON.stringify(params), /sqlite|DEMO9090|周三|板材缺货|page_/);
  assert.throws(() => readerOptions('ok', '合成\n加一行'));
});

test('R19 当前轮只能读取一次，工具结果不带账本、旧值、目标地址或待审票据', async t => {
  const { file, snapshot } = setup(t);
  const handle = allowRead(current, () => ({ file, snapshot }));
  const reply = await handle(request());
  assert.equal(reply.id, 7);
  assert.equal(reply.result.success, true);
  assert.deepEqual(reply.result.contentItems, [{ type: 'inputText', text: '取件柜号：未知\n' + v1 }]);
  assert.doesNotMatch(JSON.stringify(reply), /sqlite|page_id|source|expires|thread-|owner|hash/);
  await assert.rejects(handle(request()), /closed/);
  assert.equal(read(file, snapshot).revision, 1);
});

test('R19 不匹配的工具、另一话题、批量取数、非空参数均在加载页面前被拒绝', async () => {
  for (const change of [
    p => { p.method = 'mcpServer/elicitation/request'; },
    p => { p.params.threadId = 'other'; }, p => { p.params.turnId = 'turn2'; },
    p => { p.params.tool = 'write'; }, p => { p.params.arguments = { id: 'other' }; },
    p => { p.params.arguments = { approve: true }; }, p => { p.params.namespace = 'other'; },
    p => { p.params.more = true; }, p => { delete p.params.callId; },
  ]) {
    let loads = 0;
    const handle = allowRead(current, () => { loads++; });
    const req = request();
    change(req);
    await assert.rejects(handle(req), /wrong_request/);
    await assert.rejects(handle(request()), /closed/);
    assert.equal(loads, 0);
  }
});

test('R19 取数时才校验展示页，漂移、反向旧版或异步重入不向读者提供内容', async t => {
  const { file, snapshot } = setup(t);
  const broken = structuredClone(snapshot);
  broken.page.content.blocks[2].markdown = '已过期';
  const handle = allowRead(current, async () => ({ file, snapshot: broken }));
  const first = handle(request());
  await assert.rejects(handle(request()), /closed/);
  await assert.rejects(first, /quarantine/);
});

test('R19 候选本身和页面其他字段不能混入动态工具结果', async t => {
  const file = location(t), config = fixture();
  config.snapshot.page.content.blocks[1].markdown = '这里包含另一条未批准信息';
  create(file, config);
  const handle = allowRead(current, async () => ({ file, snapshot: config.snapshot }));
  await assert.rejects(handle(request()), /unknown_supplement/);
});
