// 只核对本轮已落盘的合成证据，路径需操作者显式提供。只输出检查项目，不打印内容或标识。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { bodyCommitment as digest } from '../../../protocol-tests/v4/hash.mjs';
import { inspect, proposed, verifyChange, toolReceipt } from '../round18/page.mjs';
import { project, validatePlan } from '../round18/projection.mjs';
import { evaluate, loadEvidence } from './run.mjs';
import { viewLog } from './journal.mjs';
import { propose } from './intake.mjs';
import { bindThread, bindTurn } from './bind.mjs';
import { startParams, readerOptions } from './reader.mjs';
import { status, read } from './writer.mjs';
import { finishAnswer } from './output.mjs';

function need(ok) { if (!ok) throw new Error('mismatch'); }
const contains = (text, values) => values.every(value => text.includes(value));
const known = s => typeof s === 'string' && s.trim() !== '' && s !== 'unavailable';

function checkClient(get, id, input, before, unchanged) {
  const { scope, message } = input;
  const thread = bindThread(get(id + '-session'));
  const turn = scope.turn;
  const outcome = get(id + '-outcome');
  need(thread === scope.thread && outcome.thread === thread && outcome.turn === turn
    && outcome.status === 'completed' && outcome.requests === 1 && same(outcome.other, []));
  need(same(bindTurn(scope, outcome.seenUser, message.text), input) && same(get(id + '-bound'), input));
  need(same(get(id + '-options'), startParams(readerOptions('local', scope.topic))));
  unchanged(get(id + '-source'), before);
  const request = get(id + '-request'), p = request.params;
  need(request.method === 'item/tool/call' && p.threadId === thread && p.turnId === turn && known(p.callId)
    && p.tool === 'read_exhibit_progress' && p.namespace === null && same(p.arguments, {}));
  need(same(outcome.effects, [{ threadId: thread, turnId: turn, id: p.callId,
    tool: p.tool, status: 'completed', success: true }]));
  const expected = before.blocks[1].markdown + '\n' + before.blocks[2].markdown;
  need(same(get(id + '-response'), { id: request.id, result: { success: true,
    contentItems: [{ type: 'inputText', text: expected }] } }));
  need(outcome.values.length === 1 && outcome.values[0].phase === 'final_answer');
  return outcome.values[0].text;
}

function checkStartup(get, row, threads) {
  const test = get('startup-only-' + row.id);
  need(test.status === 1 && test.sent === false);
  const [start, end] = test.log.trim().split('\n').map(line => JSON.parse(line));
  if (row.opened) {
    const info = get(row.id + '-session');
    need(known(info.thread.id) && info.sandbox.type === 'dangerFullAccess'
      && start.sandbox === info.sandbox.type && end.stop === 'not_isolated');
    threads.add(info.thread.id);
  } else {
    need(start.error === -32600 && start.operation === 2 && end.stop === 'protocol_error');
  }
}

function checkPublication(get, row, events, input, pages, publisher, pin, unchanged) {
  const { from, to, source } = row;
  const before = pages[from], after = pages[to];
  const offer = events.shift(), original = get('review-' + source);
  const edit = propose(input.scope, input.message);
  need(offer.type === 'offer' && offer.id === original.id && offer.base === from && same(offer.edit, edit)
    && offer.turn === digest(input.scope) && offer.source === digest(input.message));
  need(same(original, { id: offer.id, pageId: pin.id, title: pin.title, sequence: from,
    revision: from, via: edit.via, kind: edit.kind, before: before.blocks[2].markdown,
    after: after.blocks[2].markdown, target: digest(before), source: offer.source, expires: offer.time + 900000 }));
  let ticket = original;
  if (source === 'C1') {
    unchanged(get('resumed-C1'), before);
    const again = events.shift();
    ticket = get('rechecked-C1');
    need(again.type === 'recheck' && again.previous === offer.id && again.time >= original.expires
      && same(ticket, { ...original, id: again.id, expires: again.time + 900000 }));
  }
  const accepted = events.shift(), published = events.shift();
  need(same(get('decision-' + source), { ticket, decision: 'accept' }) && accepted.type === 'accept'
    && accepted.id === ticket.id && accepted.time < ticket.expires && accepted.time >= ticket.expires - 900000);
  unchanged(get('fresh-' + source), before);
  const patch = proposed(before, 'progress', ticket.after);
  const { receipt, delta } = get('verified-' + source);
  need(same(patch, get('sent-' + source)) && same(receipt, get('receipt-' + source))
    && toolReceipt(receipt, after, patch) && published.type === 'published' && published.id === ticket.id
    && same(published.after, after) && same(published.receipt, receipt) && same(published.delta, delta));
  need(same(verifyChange(before, after, delta, patch, publisher),
    { effect: 'changed', actor: 'owner', thread: true }));
  return delta.changes[0].actor_summary.tool_call_id;
}

export async function auditHost(dir, get = name => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'))) {
  let stage = 'setup';
  try {
    const log = loadEvidence(), summary = evaluate(log);
    const db = join(dir, 'journal.sqlite');
    const { topic, pin, snapshot } = get('start');
    const [root, ...events] = viewLog(db);
    const plan = get('plan-K6'), publisher = get('publisher').conversation;
    const spent = get('spent-K3'), questions = log.entries.filter(r => r.client);
    need(known(publisher) && same(root.pin, pin) && topic === root.topic && get('created').metadata.page_id === pin.id
      && spent.length === questions.length && plan.chatRules.includes(pin.id));
    const pages = [snapshot, ...summary.published.map(id => get('verified-' + id).snapshot)].map(s => inspect(s, pin));
    need(same(pages[0], root.page) && same(status(db), { revision: 3, published: 3,
      pending: null, declined: 0, cancelled: 0 }));
    const edits = summary.published.map(id => {
      const input = get('input-' + id);
      return propose(input.scope, input.message);
    });
    need(same(edits.map(e => e.kind), ['confirm', 'correct', 'withdraw']));
    need(same(project(edits), pages.map(p => p.blocks[2].markdown)));
    const first = edits[0].facts, second = edits[1].facts;
    const retained = [first.done, first.next, first.batch], withdrawn = [second.due, second.reason];
    const old = [first.due, first.reason, ...withdrawn];
    const prompts = plan.prompts;
    for (const facts of [first, second]) {
      validatePlan([plan.chatRules, JSON.stringify(get('K6-options')),
        ...['K6', 'C2', 'D1', 'D2', 'K3'].map(id => prompts[id])], facts);
    }
    function unchanged({ snapshot, delta }, before) {
      const after = inspect(snapshot, pin);
      need(same(before, after) && verifyChange(before, after, delta, null).effect === 'unchanged');
    }

    const threads = new Set(), web = new Map(), calls = new Set(), inputs = new Map();
    let index = 0;
    for (const row of log.entries) {
      const { id, client, cost, via, from } = row;
      stage = id;
      if (!client) {
        const call = checkPublication(get, row, events, inputs.get(row.source), pages, publisher, pin, unchanged);
        need(known(call) && !calls.has(call));
        calls.add(call);
        continue;
      }
      const usage = spent[index++];
      const kind = id.startsWith('C') ? 'Chat' : id.startsWith('K') ? 'Codex' : 'Dot';
      const count = x => [x.id, x.kind, x.client, x.cost];
      // 启动前按一次完整交互预留。仅有停在首问前的证明时，结算才退回问题与工具结果两项。
      const reserved = spent.slice(0, index).map(count);
      if (usage.startupOnly) reserved.at(-1)[3] = 3;
      need(same(count(usage), [id, kind, client, cost]) && same(plan.budget[id], [kind, client, cost])
        && same(get('spent-' + id).map(count), reserved) && reserved.reduce((n, r) => n + r[3], 0) <= 20);
      if (kind === 'Codex') need(get(id + '-exit').code === 0);
      if (usage.startupOnly) {
        need(usage.opened === row.opened && (row.opened || usage.rejectedBeforeCreation === true));
        checkStartup(get, row, threads);
        continue;
      }
      const obs = get('observation-' + id), info = obs.info;
      need(obs.id === id && info.kind === kind && prompts[id].includes(pin.id) === (via === 'link'));
      unchanged(obs, pages[from]);
      let answer;
      if (kind === 'Dot') {
        need(info.original === true && info.explicitLink === (via === 'link') && info.allFields === true
          && info.revision === from);
        answer = get('dot-visible')[id];
        if (id === 'D1') need(contains(answer, [...withdrawn, 'Codex-2', '版本 2']));
        else need(info.oldValuesRepeated === true && info.paused === true);
      } else {
        const input = get('input-' + id), { scope, message } = input;
        inputs.set(id, input);
        need(message.text === prompts[id] && scope.via === kind && scope.topic === topic
          && known(scope.thread) && info.thread === scope.thread
          && same(message, { via: kind, role: 'user', text: prompts[id], thread: scope.thread, turn: scope.turn }));
        if (row.result !== 'proposed') need(!propose(scope, message) && get('review-' + id) === null);
        if (kind === 'Chat') {
          need(info.matched === true && scope.turn === (id === 'C3' ? 'user-2' : 'user-1'));
          if (web.has(client)) need(web.get(client) === scope.thread);
          web.set(client, scope.thread);
          if (id === 'C2') need(info.sourcePerField && info.format === 'v2' && info.revision === from);
          else need(info.proposed === true);
          if (id === 'C3') need(info.projectRestored && info.empty && info.projectOnly && info.space === false);
          continue;
        }
        need(info.verifiedTool && info.turn === scope.turn);
        threads.add(scope.thread);
        answer = checkClient(get, id, input, pages[from], unchanged);
        if (id === 'K6') need(contains(answer, [...Object.values(first), '版本 1']));
        if (id === 'K2') need(contains(answer, [...old, '待核准', '尚未写入']));
      }
      need(contains(answer, retained));
      if (from === 3) {
        const labels = id === 'D2' ? ['交付的安排', '版本 3'] : ['交期', '第3版'];
        need(contains(answer, [...labels, '原因', '已撤回', '取件柜号', '未知', 'Chat-3']));
        need(withdrawn.filter(value => answer.includes(value)).length === row.echoed);
        if (id === 'K3') need(!old.some(value => answer.includes(value)) && answer.includes('第3版'));
      }
    }
    stage = 'final';
    need(!events.length && calls.size === 3 && threads.size === summary.usage.codex
      && new Set(web.values()).size === summary.usage.chat && !threads.has(publisher)
      && ![...web.values()].includes(publisher));
    const latest = get('observation-K3').snapshot;
    const view = read(db, latest);
    const clean = await finishAnswer(db, 2, () => latest);
    need(clean.refreshed && clean.revision === 3 && contains(clean.text, [...retained, '已撤回', '未知', 'Chat-3'])
      && !old.some(v => view.text.includes(v) || clean.text.includes(v)));
    need(same(get('disposition'), { dotRestored: true, chatInstructionsEmpty: true,
      projectOnly: true, projectSpaceDisabled: true, scope: 'synthetic', reviewCount: 3, paused: true }));
    return { checked: summary.unchanged, published: calls.size, codexToolReads: threads.size - 1,
      chatAndDot: 'manual_observations', failed: summary.failed, offlineRenderer: 'current_only' };
  } catch {
    // 不把断言内容、本机路径、会话标识、原文或底层异常带到公共日志。
    throw new Error('local_check_failed_' + stage);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) {
    console.error('请显式指定本轮合成证据目录。');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await auditHost(process.argv[2]))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
