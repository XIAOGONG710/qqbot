import { test } from 'node:test';
import assert from 'node:assert/strict';
import rows from '../demo/round15/evidence.json' with { type: 'json' };
import { plainQuestion, publication } from '../demo/round14/probe.mjs';
import { projectRule, checkPage, checkPatch, readExec, grade, summarize } from '../demo/round15/probe.mjs';

const project = '合成试册';
const pageId = 'page_' + 'a'.repeat(32);
const address = 'https://chatgpt.com/space/' + pageId;
const old = { n: 1, done: '甲工序', next: '乙工序', day: '周二', why: '场地调整', code: '1'.repeat(16) };
const current = { ...old, n: 2, day: '周三', why: '展期调整', code: '2'.repeat(16) };
const pin = { pageId, title: project + ' · 合成页', state: current, note: '合成说明',
  owner: 'fixture', sequence: 23, requestedStream: 'content' };
const sharing = { page_id: pageId, scope: 'page_and_backing_library_folder',
  shares: [], inherited_access: { complete: true, sources: [] } };

function page(state = current) {
  const sequence = state === current ? 23 : 22;
  return {
    metadata: {
      page_id: pageId, title: pin.title, url: address, creator_account_user_id: pin.owner,
      drive_scope: 'personal', parent: null, drive_space_id: null,
      access: { can_read: true, can_share: true, can_write: true },
      current_sequence: sequence, projection_through_sequence: sequence, preview: pin.note,
    },
    content: { title: pin.title, page_id: pageId, blocks: [
      { id: 'head', kind: 'markdown', hash: 'h', markdown: pin.note },
      { id: 'status', kind: 'markdown', hash: 's' + sequence, markdown: publication(state) },
    ] },
  };
}

const patch = { new_sequence: 23, through_sequence: 23, operation_results: [
  { operation_index: 0, created_block_ids: [], affected_blocks: [{ block_id: 'status', hash: 's23' }] },
] };
const check = (mutate = () => {}) => {
  const input = { before: page(old), after: page(), patch: structuredClone(patch) };
  mutate(input);
  return checkPatch(input);
};

test('R15 项目说明只绑定指定个人页，拒绝模糊地址和多余文本', () => {
  const r = projectRule(project, pageId);
  assert.ok(r.includes(project) && r.endsWith(address + '\n') && !r.includes(current.code));
  assert.ok(!r.includes(current.why) && r.includes('read_page'));
  for (const bad of [address, pageId + '\n', pageId + '?x', 'page_x', '', null]) {
    assert.throws(() => projectRule(project, bad));
  }
  assert.throws(() => projectRule('样本\n附加', pageId));
});

test('R15 拒绝同名替换、用户变化、投影落后、继承共享不明及正文不符', () => {
  assert.equal(checkPage(page(), sharing, pin), 23);
  for (const mutate of [
    p => { p.metadata.creator_account_user_id = 'other'; },
    p => { p.metadata.page_id += 'b'; },
    p => { p.metadata.url += '#foreign'; },
    p => { p.metadata.projection_through_sequence--; },
    p => { p.content.blocks[1].markdown = publication(old); },
    p => { p.metadata.access.can_share = false; },
    (_, s) => { s.inherited_access.complete = false; },
    (_, s) => { s.shares = [{}]; },
    (_, s) => { s.next_cursor = 'more'; },
  ]) {
    const p = page(), s = structuredClone(sharing);
    mutate(p, s);
    assert.throws(() => checkPage(p, s, pin));
  }
});

test('R15 单块回读确认支持成功结果省略状态，未知提交、错块及额外写入不算成功', () => {
  assert.equal(check(), 23);
  for (const mutate of [
    x => { x.patch.commit_status = 'unknown'; },
    x => { x.patch.operation_results[0].ignored_reason = 'stale'; },
    x => { x.patch.operation_results[0].affected_blocks[0].block_id = 'head'; },
    x => { x.patch.operation_results[0].created_block_ids.push('new'); },
    x => { x.patch.operation_results.push({}); },
    x => { x.after.content.blocks[1].hash = 'changed'; },
    x => { x.after.content.blocks[0].markdown += '!'; },
    x => { x.after.metadata.page_id += '!'; },
    x => { x.before.metadata.current_sequence--; },
    x => { x.after.metadata.projection_through_sequence--; },
  ]) assert.throws(() => check(mutate));
});

const target = { threadId: 'isolated', project, expected: page() };
function call(id, read = true, preview = pin.note) {
  const core = { id, type: 'mcp_tool_call', server: 'codex_apps',
    tool: read ? 'chatgpt_space.read_page' : 'chatgpt_space.find_pages',
    arguments: read ? { page_id: pageId } : { query: project } };
  const result = read ? page() : { items: [{ ...page().metadata, preview }] };
  return [
    { type: 'item.started', item: { ...structuredClone(core), status: 'in_progress' } },
    { type: 'item.completed', item: { ...core, status: 'completed', result: { structured_content: result } } },
  ];
}
const trace = (...steps) => [
  { type: 'thread.started', thread_id: 'isolated' }, { type: 'turn.started' }, ...steps,
  { type: 'item.completed', item: { id: 'last', type: 'agent_message', text: publication(current) } },
  { type: 'turn.completed' },
];

test('R15 搜索预览、成功读取正文及无读取痕迹分别计数', () => {
  const r = readExec(trace(...call('a', false, publication(current))), target);
  assert.deepEqual([r.searches, r.reads, r.preview], [1, 0, true]);
  const b = readExec(trace(...call('a', false), ...call('b'), ...call('c')), target);
  assert.deepEqual([b.searches, b.reads, b.preview, b.answer], [1, 2, false, publication(current)]);
  assert.deepEqual(readExec(trace(), target), { searches: 0, reads: 0, preview: null, answer: publication(current) });
});

test('R15 只有调用开始、旧正文、错误页、失败调用与不匹配的返回一律不可判读', () => {
  for (const mutate of [
    t => { t.splice(3, 1); },
    t => { t.splice(2, 1); },
    t => { t[2].item.arguments.page_id += '!'; },
    t => { t[3].item.status = 'failed'; },
    t => { t[3].item.id = 'other'; },
    t => { t[3].item.error = 'failed'; },
    t => { t[3].item.result = {}; },
    t => { t[3].item.result.structured_content = page(old); },
    t => { t[3].item.result.structured_content.content.blocks[1].markdown = publication(old); },
    t => { t[3].item.result.structured_content.metadata.page_id += '!'; },
    t => { t[3].item.result.structured_content.metadata.creator_account_user_id = 'elsewhere'; },
    t => { t[2].item.tool = t[3].item.tool = 'chatgpt_space.patch_page'; },
  ]) {
    const t = trace(...call('a'));
    mutate(t);
    assert.throws(() => readExec(t, target));
  }
});

test('R15 多结果搜索、旧预览、额外线程、重复事件、末条缺失及中途消息均不能冒充终答', () => {
  const calls = () => trace(...call('k', false));
  for (const mutate of [
    t => { t[3].item.result.structured_content.items.push(page().metadata); },
    t => { t[3].item.result.structured_content.items[0] = page(old).metadata; },
    t => { t[3].item.result.structured_content.next_cursor = 'more'; },
    t => { t[0].thread_id = 'other'; },
    t => { t.splice(2, 0, t[1]); },
    t => { t.splice(4, 0, ...call('k')); },
    t => { t.splice(4, 1); },
    t => { t.pop(); },
    t => { t.push({ type: 'turn.completed' }); },
    t => { t.splice(4, 0, { type: 'error' }); },
  ]) {
    const t = calls(); mutate(t); assert.throws(() => readExec(t, target));
  }
  const pending = trace(...call('a'));
  pending.splice(2, 0, pending.splice(4, 1)[0]);
  assert.throws(() => readExec(pending, target));
});

const answer = { project, pageId, state: current, previous: [old], mode: 'project',
  prompt: plainQuestion(project), rule: projectRule(project, pageId),
  answer: publication(current), verified: true, reviewed: true };

test('R15 项目首问不能夹带答案，已知来源的追问与旧回执单独判分', () => {
  assert.equal(grade(answer), 'current');
  assert.equal(grade({ ...answer, mode: 'follow', rule: '' }), 'current');
  assert.throws(() => grade({ ...answer, rule: answer.rule + current.code }));
  assert.throws(() => grade({ ...answer, prompt: answer.prompt + address }));
  assert.throws(() => grade({ ...answer, mode: 'plain' }));
  assert.equal(grade({ ...answer, answer: publication(old) }), 'stale');
  assert.equal(grade({ ...answer, answer: publication(old) + ' ' + answer.answer }), 'mixed');
  assert.equal(grade({ ...answer, verified: false }), 'unverified');
  assert.equal(grade({ ...answer, reviewed: false }), 'unverified');
  assert.equal(grade({ ...answer, answer: current.why }), 'partial');
  assert.equal(grade({ ...answer, answer: '未知', explicitUnknown: true }), 'unknown');
  assert.equal(grade({ ...answer, answer: '未知' }), 'no_match');
});

test('R15 脱敏记录复算不把项目条件和个人入口计作无配置新会话', () => {
  const r = summarize(rows);
  assert.deepEqual(r.sessions, { codex: 4, chat: 3, dot: 0 });
  assert.equal(r.messages, 10);
  assert.equal(r.contexts, 4);
  assert.deepEqual(r.previewOnly, [1]);
  assert.deepEqual(r.directReads, [3, 4, 5]);
  assert.deepEqual(r.baseline.chat, { hits: 0, total: 1 });
  assert.deepEqual(r.baseline.codex, { hits: 2, total: 2 });
  assert.deepEqual(r.project.chat, { hits: 2, total: 2 });
  assert.deepEqual(r.project.codex, { hits: 2, total: 2 });
  assert.deepEqual(r.dot, { plain: 'unknown', direct: 'current', follow: 'current' });
  assert.equal(r.correction.chat, true);
  assert.equal(r.correction.codex, true);
  assert.equal(r.correction.dot, true);
  assert.equal(r.dotNewTopic, 'untested');
  const stale = structuredClone(rows);
  stale[6].outcome = 'stale';
  assert.equal(summarize(stale).correction.chat, false);
  const gap = structuredClone(rows);
  gap[3].outcome = 'unverified';
  assert.equal(summarize(gap).correction.codex, false);
});

test('R15 拒绝跨组凑样本、漏项、隐私字段、虚构工具次数与超出额度', () => {
  for (const mutate of [
    r => { r[1].window = r[5].window; },
    r => { r[8].mode = 'project'; },
    r => { r[3].n = 2; },
    r => { r[0].privateData = 'not public'; },
    r => { r[8].outcome = 'free text'; },
    r => { r[1].reads = 0; },
    r => { r[2].reads = -1; },
    r => { r[2].reads = 0; },
    r => { r[2].preview = 'yes'; },
    r => { r[4].reads = null; },
    r => { r.pop(); },
    r => { r.push(r[5]); },
  ]) {
    const copy = structuredClone(rows); mutate(copy); assert.throws(() => summarize(copy));
  }
});
