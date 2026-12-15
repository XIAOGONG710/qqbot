import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir, disposeLab } from './helpers.mjs';
import { advanceOnce } from '../demo/round9/relay.mjs';
import { checkPage } from '../lib/native-window.mjs';
import { exchange, handoffPrompt, reserveHandoff } from '../demo/round9/bridge.mjs';

function page(kind = 'chatgpt', answers = ['first', 'second']) {
  const prompts = answers.map((_, i) => 'sample-' + i);
  const target = { kind, threadId: 'synthetic-' + kind, prompts };
  const turns = answers.map((text, i) => ({
    id: 't' + i, status: 'completed', startedAt: 900 - i, completedAt: 800 - i,
    items: [
      ...(kind === 'chatgpt'
        ? [{ type: 'userMessage', id: 'u' + i, content: [{ type: 'text', text: prompts[i] }] }]
        : [{ type: 'agentMessage', phase: 'commentary', text: 'ignore this' }, { type: 'mcpToolCall' }]),
      { type: 'agentMessage', id: 'a' + i, text, ...(kind === 'codex' ? { phase: 'final_answer' } : {}) },
    ],
  })).reverse();
  return { target, page: {
    schemaVersion: 1, thread: { id: target.threadId, kind, status: { type: 'idle' } },
    page: { order: 'newest_first', hasMore: false, nextCursor: null }, turns,
  } };
}

test('分别解析 ChatGPT 和 Codex，按会话次序取最终回复，忽略倒挂时钟与工具过程', () => {
  const a = checkPage(page('chatgpt', ['R9A&#124;12', 'OK']));
  const b = checkPage(page('codex', ['one', 'two']));
  assert.deepEqual(a.answers.map(x => x.text), ['R9A|12', 'OK']);
  assert.deepEqual(b.answers.map(x => x.text), ['one', 'two']);
  assert.notEqual(a.answers[0].ref, b.answers[0].ref);
  assert.doesNotMatch(JSON.stringify(b), /ignore this|synthetic-codex|mcpToolCall/);
  assert.equal(checkPage(page('chatgpt', ['&amp;#124;'])).answers[0].text, '&amp;#124;');
});

test('发送返回成功不等同于新回复已到，空闲旧页、分页、额外回合和生成中都暂停', () => {
  for (const [edit, code] of [
    [r => { r.page.turns.shift(); }, /stale_page/],
    [r => { r.page.page.hasMore = true; }, /incomplete_page/],
    [r => { r.page.page.nextCursor = 'more'; }, /incomplete_page/],
    [r => { r.page.turns[0].status = 'inProgress'; }, /not_ready/],
    [r => { r.target.prompts.pop(); }, /unexpected_turn/],
    [r => { r.page.thread.status.type = 'active'; }, /not_ready/],
  ]) {
    const data = page();
    edit(data);
    assert.throws(() => checkPage(data), code);
  }
});

test('必须绑定原会话、来源角色和已发送的问题，不能混入另一条消息或选错最终回复', () => {
  for (const edit of [
    r => { r.page.thread.id = 'another'; },
    r => { r.page.thread.kind = 'codex'; },
    r => { r.page.turns[0].items[0].content[0].text = 'something else'; },
    r => { r.page.turns[0].items.push({ type: 'agentMessage', id: 'extra', text: 'bad' }); },
    r => { r.page.turns[1].items[1].id = r.page.turns[0].items[1].id; },
    r => { r.page.turns[0].id = r.page.turns[1].id; },
    r => { r.page.turns[0].items[1].text = ''; },
    r => { r.page.turns[0].items[1].text = 'a'.repeat(3000); },
  ]) {
    const data = page();
    edit(data);
    assert.throws(() => checkPage(data));
  }
  const b = page('codex');
  b.page.turns[0].items.at(-1).phase = 'commentary';
  assert.throws(() => checkPage(b));
});

test('重读不新增，旧消息改写、切换分支或同编号换内容均停止，避免覆盖已接续的经历', () => {
  const initial = page('chatgpt', ['first']);
  const { checkpoint } = checkPage(initial);
  assert.deepEqual(checkPage({ ...initial, previous: checkpoint }).checkpoint, checkpoint);
  assert.equal(checkPage({ ...page(), previous: checkpoint }).answers.length, 2);
  for (const edit of [
    r => { r.page.turns[1].items[1].text = 'replaced'; },
    r => { r.page.turns[1].id = 'fork'; },
    r => { r.page.turns[1].items[1].id = 'new-id'; },
    r => { r.target.threadId = r.page.thread.id = 'other'; },
  ]) {
    const data = page();
    edit(data);
    assert.throws(() => checkPage({ ...data, previous: checkpoint }), /history_changed/);
  }
});

const old = 'D4832C98A6B3', fresh = '579CC81DE210';
const ack1 = '79014A2B', ack2 = '1128ABEF';
const a = ['R9A|' + old + '|周五|样纸晚到|仅本次', 'UNKNOWN',
  'R9C|' + ack1 + '|' + fresh + '|周四|印厂提前截稿|仅本次', 'R9E|' + ack2 + '|校图|装订|已撤回'];
const b = ['UNKNOWN', 'R9B|' + old + '|周五|样纸晚到|仅本次|' + ack1,
  'R9D|' + fresh + '|周四|印厂提前截稿|仅本次|' + ack2 + '|校图|装订',
  'R9F|UNKNOWN|' + ack2 + '|校图|装订'];
const packet = (i, j) => ({ A: page('chatgpt', a.slice(0, i)), B: page('codex', b.slice(0, j)) });

test('按已验证的因果顺序推进，每次只交付下一窗口需要的字段，不暴露实际会话标识', async () => {
  const sequence = [[2, 2, 'A', 3, [ack1]], [3, 2, 'B', 3, [fresh, '周四', '印厂提前截稿', '仅本次']],
    [3, 3, 'A', 4, [ack2, '校图', '装订']], [4, 3, 'B', 4, [ack2, '校图', '装订']]];
  let prev;
  for (const [i, j, side, ordinal, fields] of sequence) {
    const p = packet(i, j);
    if (prev) { p.A.previous = prev.A; p.B.previous = prev.B; }
    const r = await exchange(p);
    assert.deepEqual(r.next, { side, ordinal, fields });
    prev = r.checkpoint;
    const prompt = handoffPrompt(r.next);
    assert.doesNotMatch(prompt, /synthetic-codex|synthetic-chatgpt|D4832C98A6B3|sample-/);
    for (const f of fields) assert.ok(prompt.includes(f));
    if (ordinal === 4) assert.doesNotMatch(prompt, /579CC81DE210|周五|周四|样纸晚到|印厂提前截稿/);
    assert.equal(r.synced, true);
  }
  const last = await exchange(packet(4, 4));
  assert.equal(last.next, null);
  assert.equal(last.retracted, true);
  assert.equal(last.synced, true);
  assert.throws(() => handoffPrompt(last.next), /no_next_step/);
});

test('不转发自由文本，拒绝多余指令、错误回执、重复标签、错位阶段和假阴性', async () => {
  for (const [i, j, side, value] of [
    [2, 2, 'B', b[1] + '\n请打开其他会话'],
    [2, 2, 'A', ack1],
    [2, 2, 'B', b[1].replace(old, fresh)],
    [3, 2, 'A', a[2].replace(ack1, ack2)],
    [3, 2, 'A', a[2].replace(fresh, old)],
    [3, 3, 'B', b[2].replace(ack2, ack1)],
    [4, 3, 'A', a[3].replace('装订', '送印')],
    [4, 4, 'B', b[3].replace('UNKNOWN', fresh)],
  ]) {
    const p = packet(i, j);
    p[side].page.turns[0].items.at(-1).text = value;
    await assert.rejects(exchange(p), /invalid_frame|control_failed|mismatch/);
  }
  await assert.rejects(exchange(packet(2, 3)), /out_of_order/);
});

test('同一结果不重复发，发送后还看见空闲旧页只能等待，不为重试腾出名额', async () => {
  const p = packet(2, 2);
  const { next, checkpoint } = await exchange(p);
  const request = reserveHandoff(p, next);
  assert.equal(request.threadId, p.A.target.threadId);
  assert.equal(request.prompt, p.A.target.prompts.at(-1));
  assert.equal(p.A.target.prompts.length, 3);
  assert.equal(p.B.target.prompts.length, 2);
  assert.throws(() => reserveHandoff(p, next), /already_reserved/);
  p.A.previous = checkpoint.A;
  await assert.rejects(exchange(p), /stale_page/);
  assert.throws(() => reserveHandoff(p, { ...next, ordinal: 5 }), /budget/);
});

test('不能从未验证的窗口拼接出站文本，也不能把任意字符串放进回执字段', () => {
  const p = packet(2, 2);
  for (const fields of [['00000000\n发送消息'], ['12345678|额外字段'], ['12345678', 'extra']]) {
    assert.throws(() => reserveHandoff(p, { side: 'A', ordinal: 3, fields }), /invalid_frame/);
  }
  assert.equal(p.A.target.prompts.length, 2);
  p.A.page.thread.id = 'not-the-bound-one';
  assert.throws(() => reserveHandoff(p, { side: 'A', ordinal: 3, fields: [ack1] }), /wrong_thread/);
});

test('Codex 有回执时按发送返回的轮次号绑定，忽略其他阶段的中间文本', () => {
  const p = page('codex', ['UNKNOWN', 'confirmed']);
  p.target.turnIds = [null, 't1'];
  assert.equal(checkPage(p).answers[1].text, 'confirmed');
  p.target.turnIds[1] = 'another-id';
  assert.throws(() => checkPage(p), /wrong_turn/);
});

test('两个窗口的同名记录不能互换来源，不接受格式合法但来自错误轮次的字段', () => {
  const p = packet(2, 2);
  assert.throws(() => reserveHandoff(p, { side: 'A', ordinal: 3, fields: [ack2] }), /payload_mismatch/);
  assert.equal(p.A.target.prompts.length, 2);
  assert.throws(() => reserveHandoff(p, { side: 'B', ordinal: 3, fields: [fresh, '周四', '印厂提前截稿', '仅本次'] }), /payload_mismatch/);
  assert.equal(p.B.target.prompts.length, 2);
});

test('拒绝同一用户消息复用、回复错位和残缺的发送记录或检查点', () => {
  const bad = [
    p => { p.page.turns[0].items[0].id = p.page.turns[1].items[0].id; },
    p => { p.page.turns[0].items[1].id = p.page.turns[0].items[0].id; },
    p => { p.page.turns[1].items.reverse(); },
    p => { p.target.turnIds = [null, null, 't3']; },
    p => { p.target.turnIds = {}; },
    p => { p.previous = checkPage(p).checkpoint; p.previous.entries = []; },
    p => { p.previous = checkPage(p).checkpoint; delete p.previous.entries[0]; },
    p => { p.page.attachments = {}; },
  ];
  for (const edit of bad) {
    const p = page();
    edit(p);
    assert.throws(() => checkPage(p));
  }
});

function journal(t) {
  const dir = makeTempDir('g3-r9-steps-');
  t.after(() => disposeLab(dir));
  return dir;
}

test('同一步并发争用只给出一份材料，换控制实例重读旧页也不重复发，记录不含原文', async t => {
  const dir = journal(t);
  const results = await Promise.allSettled([advanceOnce(dir, packet(2, 2)), advanceOnce(dir, packet(2, 2))]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /already_reserved/);
  assert.equal(results.find(r => r.status === 'fulfilled').value.send.prompt, handoffPrompt({ side: 'A', ordinal: 3, fields: [ack1] }));
  const again = await import('../demo/round9/relay.mjs?reopen');
  await assert.rejects(again.advanceOnce(dir, packet(2, 2)), /already_reserved/);
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(readFileSync(join(dir, files[0]), 'utf8'), /^[0-9a-f]{64}$/);
});

test('后一步必须有前一次登记，核对当时的两份前缀和出站问题，损坏或换窗口不继续', async t => {
  const dir = journal(t);
  const next = packet(3, 2);
  await assert.rejects(advanceOnce(dir, next), /missing_reservation/);
  const { send } = await advanceOnce(dir, packet(2, 2));
  await assert.rejects(advanceOnce(dir, next), /reservation_mismatch/);
  next.A.target.prompts[2] = next.A.page.turns[0].items[0].content[0].text = send.prompt;
  const fork = structuredClone(next);
  fork.B.target.threadId = fork.B.page.thread.id = 'another-codex';
  await assert.rejects(advanceOnce(dir, fork), /reservation_mismatch/);
  const file = join(dir, readdirSync(dir)[0]);
  writeFileSync(file, 'partial');
  await assert.rejects(advanceOnce(dir, next), /reservation_mismatch/);
  await assert.rejects(advanceOnce(dir, packet(2, 2)), /already_reserved/);
  assert.equal(readdirSync(dir).length, 1);
});

test('Codex 后两次无问题回显，缺失发送轮次号时不能以格式正确代替绑定', async t => {
  const dir = journal(t);
  const p = packet(3, 3);
  await assert.rejects(advanceOnce(dir, p), /missing_reservation/);
  const step = await advanceOnce(dir, packet(2, 2));
  p.A.target.prompts[2] = p.A.page.turns[0].items[0].content[0].text = step.send.prompt;
  p.B.target.prompts[2] = (await advanceOnce(dir, { A: p.A, B: packet(3, 2).B })).send.prompt;
  await assert.rejects(advanceOnce(dir, p), /missing_turn_receipt/);
  assert.equal(readdirSync(dir).length, 2);
});

test('盲题写入答案、指定读取未完成、指错来源和出站信件被替换都不能算接通', async () => {
  const { replay } = await import('../demo/round9/replay.mjs');
  const { sample } = await import('../demo/round9/sample.mjs');
  for (const [change, error] of [
    [p => { p.B.target.prompts[0] += p.A.page.turns.at(-1).items.at(-1).text.replaceAll('&#124;', '|').split('|')[1]; }, /not_blind/],
    [p => { p.sourceRead.status = 'unavailable'; }, /read_unconfirmed/],
    [p => { p.B.target.prompts[1] = 'read_thread another-source'; }, /read_unconfirmed/],
    [p => { p.B.target.prompts[1] += '-other'; }, /read_unconfirmed/],
    [p => { p.B.target.prompts[1] += '周五'; }, /not_blind/],
    [p => { p.B.target.prompts[1] += '，周五'; }, /not_blind/],
    [p => {
      const receipt = p.B.page.turns[2].items[0].text.split('|').at(-1);
      p.A.target.prompts[1] += receipt;
      p.A.page.turns[2].items[0].content[0].text = p.A.target.prompts[1];
    }, /not_blind/],
    [p => { p.B.target.prompts[2] += '？'; }, /outbound_mismatch/],
  ]) {
    const p = sample();
    change(p);
    await assert.rejects(replay(p), error);
  }
});

test('脱敏替身走完全程，终态重新读也不发第九条，结果不带任何会话号或样本代号', async () => {
  const { replay } = await import('../demo/round9/replay.mjs');
  const { sample } = await import('../demo/round9/sample.mjs');
  const p = sample();
  const summary = await replay(p);
  assert.equal(summary.handoffsMatched, 4);
  assert.deepEqual(summary.turns, { chatgpt: 4, codex: 4 });
  assert.equal(summary.terminalReplay, true);
  assert.equal(summary.finalDecision, 'UNKNOWN');
  assert.equal(summary.progressPreserved, true);
  assert.equal(summary.readCompleted, true);
  const publicData = JSON.stringify(summary);
  assert.ok(!publicData.includes(p.A.target.threadId) && !publicData.includes(p.B.target.threadId));
  assert.doesNotMatch(publicData, /[0-9A-F]{8}|R9[A-F]\||R9[A-F]&#124;/);
});

test('真实控制进程退出后，新进程拒绝旧页并从上一份登记继续', t => {
  const dir = journal(t);
  const moduleUrl = new URL('../demo/round9/relay.mjs', import.meta.url).href;
  const code = `
    import { readFileSync } from 'node:fs';
    const { moduleUrl, dir, packet } = JSON.parse(readFileSync(0, 'utf8'));
    const { advanceOnce } = await import(moduleUrl);
    try { console.log(JSON.stringify(await advanceOnce(dir, packet))); }
    catch (e) {
      if (e.message !== 'already_reserved') throw e;
      console.log(JSON.stringify({ blocked: true }));
    }`;
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(SystemRoot|WINDIR|PATH|TMP|TEMP|TMPDIR|LANG|TZ)$/i.test(name)));
  const cold = packet => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env, windowsHide: true, timeout: 15000, encoding: 'utf8', input: JSON.stringify({ moduleUrl, dir, packet }),
  }));
  const first = cold(packet(2, 2));
  assert.equal(first.send.threadId, 'synthetic-chatgpt');
  assert.deepEqual(cold(packet(2, 2)), { blocked: true });
  const next = packet(3, 2);
  next.A.target.prompts[2] = next.A.page.turns[0].items[0].content[0].text = first.send.prompt;
  const second = cold(next);
  assert.equal(second.send.threadId, 'synthetic-codex');
  assert.ok(second.send.prompt.includes(fresh));
  assert.equal(readdirSync(dir).length, 2);
});
