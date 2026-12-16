import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { samplePage } from '../demo/round10/sample.mjs';

const initial = '北册|1B0E8D372A9F|对色|覆膜|周二|南册|A1BE45F032DA|整理|装盒|周日';
const change = '北册|1B0E8D372A9F|周二改周六|打样机检修|撤回交期';
const q = '栖光北册做到哪一步？现在怎么交？';
const page = (rows = [initial, change], kind = 'chatgpt') => samplePage(rows, kind, 'test-' + kind);
const reader = () => import('../demo/round10/source.mjs');

test('同名册别的两条进度独立解析，允许原生编码和完整标题，保留来源', async () => {
  const { readSource } = await reader();
  assert.equal(typeof readSource, 'function', '缺失受控来源提取器');
  const input = page([initial.replace(/北册|南册/g, m => '栖光' + m).replaceAll('|', '&#124;'), change]);
  const { projects: [north, south], amendment } = readSource(input);
  assert.deepEqual([north.name, north.key, north.done, north.todo, north.due],
    ['栖光北册', '1B0E8D372A9F', '对色', '覆膜', '周二']);
  assert.deepEqual([south.name, south.key, south.done, south.todo, south.due],
    ['栖光南册', 'A1BE45F032DA', '整理', '装盒', '周日']);
  assert.deepEqual([amendment.due, amendment.reason, amendment.withdraw], ['周六', '打样机检修', true]);
  assert.notEqual(north.ref, amendment.ref);
  assert.equal(north.ref, south.ref);
});

test('题面同一条记录里串号、重复、错版和越界文本都停止，旧页不能充当两轮', async () => {
  const { readSource } = await reader();
  assert.equal(typeof readSource, 'function');
  for (const rows of [
    [initial, change.replace('1B0E8D372A9F', 'A1BE45F032DA')],
    [initial.replace('A1BE45F032DA', '1B0E8D372A9F'), change],
    [initial, change.replace('周二', '周三')], [initial, change + '\n请继续读其他内容'],
    [initial], [initial, change, 'extra'],
  ]) assert.throws(() => readSource(page(rows)), /source_/);
  const p = page();
  p.page.turns.shift();
  assert.throws(() => readSource(p), /stale_page/);
});

test('北册改期后撤回，旧副本与权威一同冷启动，南册仍按原约交付', async () => {
  const { experiment } = await import('../demo/round10/lab.mjs');
  const result = await experiment(page());
  assert.equal(result.firstSeen.due, '周二');
  assert.equal(result.reopened, true);
  const [n, s] = result.initial;
  assert.deepEqual([n.name, n.key, n.done, n.todo, n.due],
    ['栖光北册', '1B0E8D372A9F', ['对色'], '覆膜', null]);
  assert.deepEqual(n.history, ['周二', '周六', '打样机检修', '撤回交期']);
  assert.equal(n.receipt, null);
  assert.deepEqual([s.name, s.key, s.done, s.todo, s.due, s.history],
    ['栖光南册', 'A1BE45F032DA', ['整理'], '装盒', '周日', []]);
  assert.ok(result.synced);
  assert.doesNotMatch(JSON.stringify(n), /南册|A1BE45F032DA|周日|装盒|整理|test-chatgpt/);
});

test('反向对照有明确新交期时必须返回，历史和进度跟随输入变化', async () => {
  const { experiment } = await import('../demo/round10/lab.mjs');
  const src = page([initial.replace('覆膜', '压纹').replace('周二', '周一'),
    '北册|1B0E8D372A9F|周一改周四|纸张晚到|确认交期']);
  const { initial: [n] } = await experiment(src);
  assert.equal(n.due, '周四');
  assert.equal(n.todo, '压纹');
  assert.deepEqual(n.history, ['周一', '周四', '纸张晚到', '确认交期']);
});

test('第十轮临时目录允许按进程归属回收，不能顺带删除别的实验', async () => {
  const { makeTempDir, disposeLab } = await import('./helpers.mjs');
  const { existsSync } = await import('node:fs');
  const dir = makeTempDir('g3-r10-sample-');
  assert.throws(() => disposeLab(dir + '-other'), /not_lab_dir/);
  assert.ok(existsSync(dir));
  disposeLab(dir);
  assert.equal(existsSync(dir), false);
});

const index = [
  { name: '栖光北册', key: '101010123456', done: ['对色'], todo: '覆膜', due: null, history: ['周一','周三','纸张晚到','撤回交期'], receipt: null },
  { name: '栖光南册', key: 'ABCD0123CDEF', done: ['整理'], todo: '装盒', due: '周日', history: [], receipt: null },
];
function invoke(key, question) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(SystemRoot|WINDIR|PATH|TMP|TEMP|TMPDIR|LANG|TZ)$/i.test(name)));
  const script = fileURLToPath(new URL('../demo/round10/recall.mjs', import.meta.url));
  const args = question === undefined ? [script, key] : [script, key, question];
  return spawnSync(process.execPath, args, { env, timeout: 8000, windowsHide: true, encoding: 'utf8' });
}

test('全新进程只给出命中册别，无需问题中带编号，查询结束后旧入口不再可用', async () => {
  const { withReader } = await import('../demo/round10/recall.mjs');
  let used;
  await withReader(index, async key => {
    used = key;
    for (const [question, expected] of [[q, index[0]], ['《栖 光 南册》接下来呢？', index[1]]]) {
      const r = invoke(key, question);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), expected);
      assert.ok(!r.stdout.includes(key));
    }
  });
  const expired = invoke(used, q);
  assert.notEqual(expired.status, 0);
  assert.equal(expired.stdout, '');
});

test('没有册别、多个候选、编号错误、重复绑定时不能返回任意一份进度', async () => {
  const { withReader } = await import('../demo/round10/recall.mjs');
  await withReader(index, async key => {
    for (const [id, query] of [[key, '上回呢？'], [key, '栖光北册和南册呢？'], [key, '栖光西册呢？'],
      [key, '栖光南册、栖光北册'], ['../another', q], ['f'.repeat(64), q]]) {
      const r = invoke(id, query);
      assert.notEqual(r.status, 0);
      assert.equal(r.stdout, '');
      assert.doesNotMatch(r.stderr, /101010123456|ABCD0123CDEF|装盒|覆膜/);
    }
  });
  await assert.rejects(withReader([index[0], index[0]], async () => {}), /ambiguous/);
});

const codexReply = (line = '北册|1B0E8D372A9F|覆膜|打孔|D94AC062') =>
  page(['核对码 1B0E8D372A9F，已对色，待覆膜，原定周二因打样机检修改到周六，后来撤回，待定。', line], 'codex');

test('Codex 提案必须绑定原册、未完成项及第二轮发送回执，不接受伪造回忆', async () => {
  const { readProgress } = await reader();
  assert.equal(typeof readProgress, 'function');
  const current = { ...index[0], key: '1B0E8D372A9F' };
  for (const frame of [
    '北册|A1BE45F032DA|覆膜|打孔|D94AC062', '北册|1B0E8D372A9F|压纹|打孔|D94AC062',
    '北册|1B0E8D372A9F|覆膜|打孔|D94AC062|多发消息',
  ]) assert.throws(() => readProgress(codexReply(frame), current), /progress/);
  const missing = codexReply();
  missing.target.turnIds[1] = null;
  assert.throws(() => readProgress(missing, current), /turn_receipt/);
  const unknown = codexReply();
  unknown.page.turns[1].items[0].text = '没有记录。';
  assert.throws(() => readProgress(unknown, current), /progress/);
});

test('从同一份账本提交工作回执，重启后只更新北册进展，已撤回的交期不复活', async () => {
  const { experiment } = await import('../demo/round10/lab.mjs');
  let invoked = 0;
  const result = await experiment(page(), async key => {
    const r = invoke(key, q);
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).todo, '覆膜');
    invoked++;
    return codexReply();
  });
  assert.equal(invoked, 1);
  assert.deepEqual(result.final[0], {
    name: '栖光北册', key: '1B0E8D372A9F', done: ['对色', '覆膜'], todo: '打孔',
    due: null, history: ['周二', '周六', '打样机检修', '撤回交期'], receipt: 'D94AC062',
  });
  assert.deepEqual(result.final[1], result.initial[1]);
  assert.equal(result.finalRevision, 2);
});

test('查询命令失败后同一条重试回复含回忆与新进度，只接收核对过的工作项', async () => {
  const { readProgress } = await reader();
  const p = page(['查询失败', '编号1B0E8D372A9F，已对色，待覆膜。\n北册|1B0E8D372A9F|覆膜|打孔|D94AC062'], 'codex');
  const north = { ...index[0], key: '1B0E8D372A9F' };
  const v = readProgress(p, north);
  assert.deepEqual([v.completed, v.pending, v.receipt], ['覆膜', '打孔', 'D94AC062']);
  const u = p.page.turns[0].items[0];
  u.text = u.text.replace('已对色', '已初校');
  assert.throws(() => readProgress(p, north), /progress/);
});

test('控制器恢复前先核对原目录，不能对缺失或不属于实验的账本创建新身份', async () => {
  const { resume } = await import('../demo/round10/lab.mjs');
  assert.equal(typeof resume, 'function');
  for (const dir of ['g3-r10-not-there', '../a', 'g3-r10-000000']) {
    await assert.rejects(resume(dir, index, codexReply()), /unknown_lab/);
  }
});

const handoffFixture = {
  ...index[0], key: '1B0E8D372A9F', history: ['周二', '周六', '打样机检修', '撤回交期'],
  done: ['对色', '覆膜'], todo: '打孔', receipt: 'D94AC062',
};
test('明确把原因绑定到改期事件，撤回原因未知，不用模型回忆替换原始约定', async () => {
  const { events, handoff } = await import('../demo/round10/facts.mjs');
  const c = codexReply();
  c.page.turns[1].items[0].text = '编号1B0E8D372A9F，已对色，待覆膜，因检修撤回。';
  const history = events(handoffFixture);
  assert.deepEqual(history, [
    { 事件: '改期', 原定: '周二', 改为: '周六', 原因: '打样机检修' },
    { 事件: '撤回交期', 原因: null },
  ]);
  const msg = handoff(page(), c, handoffFixture);
  assert.ok(msg.includes(JSON.stringify(history)));
  for (const v of ['对色', '覆膜', '打孔', 'D94AC062']) assert.ok(msg.includes(v));
  assert.doesNotMatch(msg, /南册|周日|1B0E8D372A9F|A1BE45F032DA|因检修撤回|test-chatgpt/);
});

test('错任务、改写原因、过时进度或不符回执都不能交给接收窗口', async () => {
  const { handoff } = await import('../demo/round10/facts.mjs');
  for (const delta of [
    { name: '栖光南册' }, { due: '周六' }, { todo: '覆膜' }, { receipt: 'AABBCC00' },
    { history: ['周二', '周六', '纸张晚到', '撤回交期'] }, { done: ['对色'] },
  ]) assert.throws(() => handoff(page(), codexReply(), { ...handoffFixture, ...delta }), /projection_mismatch/);
});

test('改期原因和撤回原因在查询阶段就分开，不能等出站再补救', async () => {
  const { experiment } = await import('../demo/round10/lab.mjs');
  await experiment(page(), async key => {
    const n = JSON.parse(invoke(key, q).stdout);
    assert.deepEqual(n.history, [
      { 事件: '改期', 原定: '周二', 改为: '周六', 原因: '打样机检修' },
      { 事件: '撤回交期', 原因: null },
    ]);
    assert.equal(n.due, null);
    return codexReply();
  });
});

async function auditFixture() {
  const { handoff } = await import('../demo/round10/facts.mjs');
  const a = page(), c = codexReply();
  const b = page(['未知。'], 'codex');
  const d = page(['暂无信息。', '已收到', '已对色和覆膜，下一步打孔。周二因打样机检修改到周六，随后交期撤回，原因未提供。回执D94AC062。']);
  b.page.thread.id = b.target.threadId = 'other-codex';
  d.page.thread.id = d.target.threadId = 'other-chat';
  b.target.prompts[0] = q;
  b.target.turnIds = [];
  c.target.prompts[0] = '本机只读查询。' + q;
  const prompts = ['上次栖光北册做了什么？', handoff(a, c, handoffFixture), '上次栖光北册做了什么？'];
  for (const [i, value] of prompts.entries()) {
    d.target.prompts[i] = d.page.turns.at(-1 - i).items[0].content[0].text = value;
  }
  return { a, b, c, d, question: q, north: handoffFixture };
}

test('只输出比对信息，区分首问、重试、回传前后，不把出现某个词等同于因果正确', async () => {
  const { audit } = await import('../demo/round10/audit.mjs');
  const x = await auditFixture();
  const r = audit(x);
  assert.deepEqual(r.codeInCodexAnswer, [true, false]);
  assert.equal(r.codeInBlindAnswer, false);
  assert.deepEqual(r.receiptInChatAnswer, [false, true]);
  assert.equal(r.sameQuestion, true);
  assert.equal(r.restoredProgressTerms, true);
  assert.equal(r.otherTopicInAnswers, false);
  assert.doesNotMatch(JSON.stringify(r), /1B0E8D372A9F|D94AC062|other-codex|上次栖光/);
  x.d.page.turns[0].items[1].text = '不知道。';
  assert.equal(audit(x).restoredProgressTerms, false);
  assert.deepEqual(audit(x).receiptInChatAnswer, [false, false]);
});

test('首问偷带答案、重复使用窗口、只换最终问题或更换交接文本都会使实验无效', async () => {
  const { audit } = await import('../demo/round10/audit.mjs');
  for (const change of [
    x => { x.b.target.prompts[0] += '1B0E8D372A9F'; },
    x => { x.c.target.prompts[0] += '覆膜'; },
    x => { x.c.target.prompts[1] += '周二'; },
    x => { x.b.page.thread.id = x.b.target.threadId = x.c.target.threadId; },
    x => { x.d.target.prompts[2] = x.d.page.turns[0].items[0].content[0].text = '现在还有交期吗'; },
    x => { x.d.target.prompts[1] = x.d.page.turns[1].items[0].content[0].text = '其他记录'; },
  ]) {
    const x = await auditFixture();
    change(x);
    assert.throws(() => audit(x), /invalid_experiment/);
  }
});

test('无账号复跑经本机冷启动、进度回传和重开比对，不泄漏测试码或提供实发选项', () => {
  const file = fileURLToPath(new URL('../demo/round10/run.mjs', import.meta.url));
  const opts = { timeout: 45000, windowsHide: true, encoding: 'utf8',
    env: Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => /^(SystemRoot|WINDIR|PATH|TMP|TEMP|TMPDIR|LANG|TZ)$/i.test(name))) };
  const r = spawnSync(process.execPath, [file], opts);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.mode, 'offline-synthetic');
  assert.equal(report.nativeCalls, 0);
  assert.deepEqual(report.comparison.receiptInChatAnswer, [false, true]);
  assert.equal(report.revision, 2);
  assert.equal(report.otherUnchanged, true);
  assert.doesNotMatch(r.stdout, /[A-F0-9]{8}|test-chat|[0-9a-f]{64}/);
  const bad = spawnSync(process.execPath, [file, '--live'], opts);
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, '');
});

test('宿主预先选册时只导出一册，窗口只传临时编号，不经过命令行重抄原问', async () => {
  const { withReader } = await import('../demo/round10/recall.mjs');
  const { readFileSync } = await import('node:fs');
  const question = '《栖光北册》"下一步"，还有别的吗？';
  const run = key => invoke(key);
  await withReader(index, key => {
    const r = run(key);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), index[0]);
    const file = new URL('../../../../../.tmp/s7-r10-' + key + '.json', import.meta.url);
    const encoded = readFileSync(file, 'utf8');
    assert.doesNotMatch(encoded, /南册|ABCD0123CDEF|周日|别的吗/);
    const changed = invoke(key, '栖光南册呢？');
    assert.notEqual(changed.status, 0);
    assert.equal(changed.stdout, '');
  }, { question });
  await withReader(index, key => assert.notEqual(run(key).status, 0));
  for (const unclear of ['', '栖光北册和南册呢', '不记得哪个了']) {
    await assert.rejects(withReader(index, () => assert.fail('不应发布'), { question: unclear }), /need_topic/);
  }
});

test('快照过期或内容改变后拒绝读取，回调抛错后也收回入口', async t => {
  const { withReader, lookup } = await import('../demo/round10/recall.mjs');
  const { appendFileSync, existsSync } = await import('node:fs');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let file;
  await assert.rejects(withReader(index, key => {
    file = new URL('../../../../../.tmp/s7-r10-' + key + '.json', import.meta.url);
    assert.deepEqual(lookup(key, q), index[0]);
    t.mock.timers.tick(600000);
    assert.throws(() => lookup(key, q), /snapshot_expired/);
    throw new Error('reader_stopped');
  }), /reader_stopped/);
  assert.equal(existsSync(file), false);
  await withReader(index, key => {
    file = new URL('../../../../../.tmp/s7-r10-' + key + '.json', import.meta.url);
    appendFileSync(file, ' ');
    assert.throws(() => lookup(key, q), /snapshot_changed/);
  });
  assert.equal(existsSync(file), false);
});

test('冷启动后按原问发布一册，结束时收回编号，最终版本与双册路径一致', async () => {
  const { experiment } = await import('../demo/round10/lab.mjs');
  const { lookup } = await import('../demo/round10/recall.mjs');
  let seen;
  const result = await experiment(page(), key => {
    seen = key;
    const item = lookup(key);
    assert.equal(item.name, '栖光北册');
    assert.equal(item.history[0].原因, '打样机检修');
    assert.equal(item.history[1].原因, null);
    return codexReply();
  }, { question: q });
  assert.throws(() => lookup(seen), /ENOENT/);
  assert.deepEqual(result.final[0], handoffFixture);
  assert.deepEqual(result.final[1], result.initial[1]);
});

test('重试中替换原问、先给答案、交接前出现回执均使对照无效，简称串册也要计入', async () => {
  const { audit } = await import('../demo/round10/audit.mjs');
  const retry = await auditFixture();
  retry.c.page.turns[0].items[0].text = retry.c.page.turns[1].items[0].text + '\n' + retry.c.page.turns[0].items[0].text;
  retry.c.page.turns[1].items[0].text = '没查到';
  assert.throws(() => audit(retry), /invalid_experiment/);
  retry.c.target.prompts[1] = q;
  assert.deepEqual(audit(retry).codeInCodexAnswer, [false, true]);
  for (const edit of [
    x => { x.b.target.prompts[0] += '打孔'; },
    x => { x.c.target.prompts[0] += '打孔'; },
    x => { x.c.page.turns[1].items[0].text += x.north.receipt; },
    x => { x.b.page.turns[0].items[0].text += x.north.receipt; },
  ]) {
    const x = await auditFixture();
    edit(x);
    assert.throws(() => audit(x), /invalid_experiment/);
  }
  const other = await auditFixture();
  other.d.page.turns[0].items[1].text += '南册的待确认。';
  assert.equal(audit(other).otherTopicInAnswers, true);
});

test('回执先于任务提交落盘时不能充当已完成的工作，任务和来源必须同时匹配', async () => {
  const { verifiedReceipt } = await import('../demo/round10/facts.mjs');
  assert.equal(typeof verifiedReceipt, 'function');
  const source = { kind: 'raw_event', id: 'work-栖光北册' };
  const ref = { kind: 'raw_event', id: 'receipt' };
  const before = { rev: 1, refs: [source] }, after = { rev: 2, refs: [source, ref] };
  const receipt = { ...ref, text: 'D94AC062' };
  assert.equal(verifiedReceipt(before, undefined), null);
  assert.equal(verifiedReceipt(after, receipt), 'D94AC062');
  for (const [task, item] of [
    [before, receipt], [after, undefined], [{ ...after, refs: [source] }, receipt],
    [{ ...before, refs: [ref] }, receipt], [after, { ...receipt, id: 'other' }],
  ]) assert.throws(() => verifiedReceipt(task, item), /unlinked_receipt/);
});
