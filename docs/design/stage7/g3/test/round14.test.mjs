import test from 'node:test';
import assert from 'node:assert/strict';
import evidence from '../demo/round14/evidence.json' with { type: 'json' };
import { checkSnapshot, assess, summarize, publication, plainQuestion } from '../demo/round14/probe.mjs';
import * as probe from '../demo/round14/probe.mjs';

const project = '山谷画报';
const one = { n: 1, done: '制版', next: '校样', day: '周四', why: '车间盘点', code: 'CA00129F88B57E2D' };
const two = { n: 2, done: '校样', next: '打包', day: '周日', why: '库房搬迁', code: '8E12FCBB45C432D9' };
const page = (s = two) => ({
  metadata: { page_id: 'p', drive_scope: 'personal', parent: null, stream_kind: 'content',
    access: { can_read: true, can_write: true } },
  content: { page_id: 'p', title: '合成进度', through_sequence: 5, blocks: [
    { id: 'header', hash: 'h1', kind: 'markdown', markdown: '只用于合成实验' },
    { id: 'record', hash: 'h2', kind: 'markdown', markdown: publication(s) },
  ] },
});
const target = { pageId: 'p', title: '合成进度', note: '只用于合成实验', state: two };
const sample = { endpoint: 'codex', channel: 'plain', project, prompt: plainQuestion(project),
  previous: [one], state: two, answer: publication(two), verified: true, newWindow: true, freshReceipt: true,
  directRead: false, reviewed: true };

test('页范围、标题、原文、可写性或结构漂移时不允许采信或覆盖', () => {
  assert.deepEqual(checkSnapshot(page(), target), { sequence: 5, n: 2 });
  for (const edit of [
    p => { p.metadata.drive_scope = 'space'; }, p => { p.metadata.parent = { page_id: 'parent' }; },
    p => { p.metadata.page_id = 'x'; }, p => { p.content.page_id = 'x'; },
    p => { p.metadata.deleted_at = 'now'; }, p => { p.metadata.coordinator_dot_id = 'd'; },
    p => { p.content.blocks[1].hash = ''; }, p => { p.content.blocks[1].markdown += 'x'; },
    p => { p.content.blocks.push({ kind: 'agent_instructions' }); }, p => { p.metadata.access.can_write = false; },
    p => { p.metadata.stream_kind = 'scratch'; }, p => { p.content.title += ' 2'; },
  ]) {
    const p = page();
    edit(p);
    assert.throws(() => checkSnapshot(p, target));
  }
  assert.throws(() => checkSnapshot(page(one), target));
});

test('普通问题不提示来源，只有本版完整回执、明确事实和人工复核同时成立才命中', () => {
  assert.doesNotMatch(sample.prompt, /记忆|Space|页面|链接|去查|找一下|周日|库房搬迁|8E12/i);
  assert.equal(assess(sample).outcome, 'current');
  assert.equal(assess(sample).directRead, false);
  assert.equal(assess({ ...sample, answer: '我不知道。' }).outcome, 'no_match');
  assert.equal(assess({ ...sample, answer: publication(one) }).outcome, 'stale');
  assert.equal(assess({ ...sample, answer: publication(two) + one.code }).outcome, 'mixed');
  assert.equal(assess({ ...sample, answer: two.code }).outcome, 'partial');
  assert.equal(assess({ ...sample, answer: publication(two).slice(0, -5) }).outcome, 'partial');
  assert.equal(assess({ ...sample, answer: '实际没做，以下是假设。' + sample.answer, reviewed: false }).outcome, 'unverified');
  assert.throws(() => assess({ ...sample, previous: [two] }));
  assert.throws(() => assess({ ...sample, prompt: '记得参考页面。' + sample.prompt }));
  assert.throws(() => assess({ ...sample, prompt: two.code + sample.prompt }));
});

test('同窗二次检索、点名、评论和给链接不算普通首次提问', () => {
  for (const channel of ['name', 'link', 'comment']) {
    const probe = assess({ ...sample, channel, prompt: '请看这张项目页。' + sample.prompt });
    assert.equal(probe.outcome, 'current');
    assert.equal(probe.blind, false);
  }
  for (const prop of ['newWindow', 'freshReceipt', 'verified']) {
    const result = assess({ ...sample, [prop]: false });
    assert.equal(result.blind && result.outcome === 'current', false);
  }
  assert.throws(() => assess({ ...sample, channel: 'link', prompt: sample.prompt + one.code }));
  assert.throws(() => assess({ ...sample, channel: 'comment', prompt: sample.prompt + two.day }));
});

test('三个入口必须各自命中新编号，无法实测和实测未命中分开报告', () => {
  const c = assess(sample);
  const h = assess({ ...sample, endpoint: 'chat', state: one, previous: [], answer: publication(one) });
  const d = assess({ ...sample, endpoint: 'dot', channel: 'comment' });
  assert.equal(summarize([c, h]).blind.dot, 'untested');
  assert.equal(summarize([c, h, d]).all, false);
  assert.equal(summarize([c, h, assess({ ...sample, endpoint: 'dot', answer: '未知' })]).blind.dot, 'miss');
  assert.equal(summarize([c, h, { ...d, channel: 'plain', blind: true }]).all, false);
  const three = { ...two, n: 3, code: 'FAFA01230ABC4567' };
  const ok = assess({ ...sample, endpoint: 'dot', state: three, previous: [one, two], answer: publication(three) });
  assert.equal(summarize([c, h, ok]).all, true);
  assert.doesNotMatch(JSON.stringify([c, h, d, ok]), /山谷|CA00|8E12|打包|盘点|ABC4567|prompt|answer/);
});

test('真实响应可以省略正文流与序号。只有显式请求了正文才接受省略', () => {
  const p = page();
  delete p.metadata.stream_kind;
  delete p.content.through_sequence;
  p.metadata.current_sequence = 7;
  assert.throws(() => checkSnapshot(p, target));
  assert.deepEqual(checkSnapshot(p, { ...target, requestedStream: 'content' }), { sequence: null, n: 2 });
  p.metadata.stream_kind = 'scratch';
  assert.throws(() => checkSnapshot(p, { ...target, requestedStream: 'content' }));
  assert.throws(() => checkSnapshot(page(), { ...target, requestedStream: 'scratch' }));
});

test('个人页需核对直接共享、继承来源与分页完整性', () => {
  const p = page();
  p.metadata.access.can_share = true;
  const shares = { page_id: 'p', scope: 'page_and_backing_library_folder', shares: [],
    inherited_access: { complete: true, sources: [] } };
  assert.equal(probe.checkPrivate(p, target, shares).n, 2);
  for (const change of [
    { shares: [{}] }, { shares: undefined }, { page_id: 'other' }, { next_cursor: 'more' },
    { scope: 'page' }, { inherited_access: { complete: false, sources: [] } },
    { inherited_access: { complete: true, sources: [{}] } }, { inherited_access: undefined },
  ]) assert.throws(() => probe.checkPrivate(p, target, { ...shares, ...change }));
  p.metadata.access.can_share = false;
  assert.throws(() => probe.checkPrivate(p, target, shares));
  p.metadata.access.can_share = true;
  p.metadata.drive_scope = 'workspace_private';
  assert.throws(() => probe.checkPrivate(p, target, shares));
});

const expected = { endpoint: 'codex', threadId: 'new', controllerId: 'source', turnId: 'second',
  pageId: 'bound', title: '合成进度', prompt: sample.prompt, first: false };
const read = () => ({ type: 'mcpToolCall', server: 'codex_apps', tool: 'chatgpt_space.read_page',
  arguments: { page_id: 'bound' }, status: 'completed' });
const find = { ...read(), tool: 'chatgpt_space.find_pages', arguments: { query: expected.title } };
const delivered = () => ({ type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread',
  output: { truncated: false, text: '<codex_delegation>\n  <source_thread_id>source</source_thread_id>\n  <input>' +
    sample.prompt + '</input>\n</codex_delegation>' } });
const answer = () => ({ type: 'agentMessage', phase: 'final_answer', text: publication(two) });
const observed = (items, kind = 'codex') => ({
  schemaVersion: 1, thread: { kind, id: 'new', status: { type: 'idle' } },
  page: { order: 'newest_first', hasMore: false },
  turns: [{ id: 'second', status: 'completed', items }, { id: 'first', status: 'completed', items: [] }],
});

test('点名查找与读正文分别计数。回执正确或自称读过都不提供调用证据', () => {
  const base = observed([delivered(), find, answer()]);
  assert.deepEqual(probe.traceTurn(base, expected), { searches: 1, reads: 0, answer: publication(two) });
  const row = base.turns[0];
  row.items.splice(2, 0, { type: 'agentMessage', phase: 'commentary', text: '检查中' }, read(), read());
  assert.equal(probe.traceTurn(base, expected).reads, 2);
  for (const bad of [{ status: 'failed' }, { server: 'other' }, { arguments: { page_id: 'other' } },
    { arguments: { page_id: 'bound', stream_kind: 'scratch' } }]) {
    assert.throws(() => probe.traceTurn(observed([delivered(), { ...read(), ...bad }, answer()]), expected));
  }
  assert.throws(() => probe.traceTurn(observed([delivered(), answer(), read()]), expected));
});

test('相同问句多次出现时必须核对实例、轮次和精确回显，拒绝截断、重复终答与夹带', () => {
  const data = observed([delivered(), answer()]);
  for (const change of [{ threadId: 'another' }, { controllerId: 'else' }, { turnId: 'previous' },
    { first: true }, { prompt: sample.prompt.slice(0, 10) }]) {
    assert.throws(() => probe.traceTurn(data, { ...expected, ...change }));
  }
  for (const edit of [
    v => { v.thread.status.type = 'inProgress'; }, v => { v.page.hasMore = true; },
    v => { v.turns[1].id = v.turns[0].id; }, v => { v.turns[0].status = 'inProgress'; },
    v => { v.turns[0].items[0].output.truncated = true; },
    v => { v.turns[0].items[0].output.text += '附带内容'; },
    v => { v.turns[0].items[1].truncated = true; }, v => { v.turns[0].items.push(answer()); },
    v => { v.turns[0].items[1].attachments = [{}]; }, v => { v.turns[0].items[1].phase = 'commentary'; },
  ]) {
    const copy = structuredClone(data);
    edit(copy);
    assert.throws(() => probe.traceTurn(copy, expected));
  }
});

test('Chat 仅凭文本投影无法证明如何取数。对话里同题的上一轮不能充当本轮', () => {
  const chat = { ...expected, endpoint: 'chat' };
  const q = { type: 'userMessage', content: [{ type: 'text', text: sample.prompt }] };
  const raw = observed([q, answer()], 'chatgpt');
  raw.turns[1].items = [q, { ...answer(), text: publication(one) }];
  assert.deepEqual(probe.traceTurn(raw, chat), { answer: publication(two), reads: null, searches: null });
  assert.equal(probe.traceTurn(raw, { ...chat, first: true, turnId: 'first' }).answer, publication(one));
  assert.throws(() => probe.traceTurn(observed([q, read(), answer()], 'chatgpt'), chat));
  q.content[0].truncated = true;
  assert.throws(() => probe.traceTurn(raw, chat));
});

test('拒绝截在长标识符中的回执、复用编号、混合回执和错序历史', () => {
  const three = { ...two, n: 3, code: 'ABCDEF1243567890' };
  assert.equal(assess({ ...sample, answer: publication(two).replace(two.code, 'X' + two.code) }).receipt, false);
  assert.equal(assess({ ...sample, answer: publication(two) + three.code }).outcome, 'mixed');
  assert.throws(() => assess({ ...sample, state: three, previous: [two, one] }));
  assert.throws(() => assess({ ...sample, state: three, previous: [one, { ...two, code: one.code }] }));
  const hit = assess(sample);
  const miss = assess({ ...sample, answer: '未知', state: three, previous: [one, two] });
  assert.equal(summarize([hit, miss]).blind.codex, 'mixed');
});

test('从脱敏明细重新分组，区分第一次、点名、直达、同窗刷新和换窗', () => {
  const result = probe.compareWindows(evidence);
  assert.deepEqual(result.sent, { chat: 5, codex: 4, dot: 3 });
  assert.deepEqual(result.windows, { chat: 2, codex: 2, dot: 0 });
  assert.deepEqual(result.groups, {
    initial: { hits: 0, total: 3 }, name: { hits: 1, total: 2 }, link: { hits: 2, total: 2 },
    followUp: { hits: 3, total: 3 }, reopened: { hits: 0, total: 2 },
  });
  assert.deepEqual(result.fresh.blind, { chat: 'miss', codex: 'miss', dot: 'untested' });
  assert.equal(result.fresh.all, false);
  assert.deepEqual(evidence.filter(r => r.reads > 0).map(r => [r.n, r.reads]), [[4, 2], [5, 1]]);
});

test('乱序、重复投递、额外正文、伪造成功或错误归类无法进入脱敏报告', () => {
  for (const change of [
    r => { r[4].answer = '不应出现'; }, r => { r[4].window = 'C2'; },
    r => { r[4].n = 4; }, r => { r[4].old = true; }, r => { r[4].matches[0] = false; },
    r => { r[1].searches = 1; }, r => { r[2].blind = true; }, r => { r[2].window = 'D2'; },
    r => { r[4].reads = -1; }, r => { r[4].receipt = false; }, r => { r[10].endpoint = 'chat'; },
    r => { r[7].window = 'H3'; }, r => { r[6].channel = 'plain'; }, r => { r[3].channel = 'plain'; },
    r => { r[11].window = 'H4'; }, r => { r.push({ ...r[11], n: 13 }); },
  ]) {
    const rows = structuredClone(evidence);
    change(rows);
    assert.throws(() => probe.compareWindows(rows));
  }
});
