// 离线核验宿主观测值。只报告可重复检查的条件，因果解释和平台内部机制不自动判分。
import { isDeepStrictEqual as same } from 'node:util';
import { createLab, workRequest } from './lab.mjs';
import { checkPage } from './ports.mjs';
import { sourceEvents, progressEvent, correctionEvent } from './route.mjs';

const verify = ok => { if (!ok) throw new Error('invalid_experiment'); };
const hasAny = (text, words) => words.some(word => text.includes(word));
const expectedOrder = ['initialize','thread/start','turn/start','thread/start','turn/start',
  'turn/start','thread/inject_items','turn/start'];

export async function replay({ a, d, e, f, blind, codex, chat, turnTexts, requestOrder, injections, initMatches }) {
  const [source, other, moved] = sourceEvents(a);
  const initial = checkPage(a).answers;
  const delivered = checkPage(d).answers, fresh = checkPage(e).answers, desktop = checkPage(f).answers;
  const [before, after, confirmed] = delivered.map(v => v.text);
  const [first, work, follow] = codex.map(i => i.got);
  const [q, raw, edit] = d.target.prompts;
  const receipt = progressEvent(work.answer, 'fixture');
  const change = correctionEvent(edit, source.topic, 'fixture');
  verify(delivered.length === 3 && fresh.length === 1 && desktop.length === 1 && change
    && d.target.kind === 'chatgpt' && e.target.kind === 'chatgpt' && f.target.kind === 'codex'
    && new Set([a.target.threadId, d.target.threadId, e.target.threadId, f.target.threadId,
      blind.thread, first.thread]).size === 6 && codex.length === 3 && chat.length === 2);
  verify(same(requestOrder, expectedOrder) && same(turnTexts, [blind.echo, first.echo, workRequest, follow.echo])
    && same(initMatches, [false, true].map(context => ({ context, other: false, ephemeral: true })))
    && injections.length === 1 && injections[0].endsWith(codex[2].dispatch.context)
    && same([blind.echo, work.echo, e.target.prompts[0]], [first.echo, workRequest, q])
    && f.target.prompts[0].endsWith(q) && raw.startsWith(q + '\n'));
  const withheld = [source.key, source.done, source.next, source.due, moved.to, moved.cause,
    other.key, other.done, other.next, other.due, receipt.receipt, receipt.next, change.due, change.cause];
  verify([first.echo, follow.echo, q, f.target.prompts[0]].every(p =>
    !hasAny(p, withheld) && !/查记忆|查记录|请检索|读取历史|撤回交期|回忆一下/u.test(p)));
  verify(!hasAny(follow.echo, [source.topic, other.topic]) && !raw.includes(source.key)
    && [before, first.answer, blind.answer, source.key, other.key].every(p => !p.includes(receipt.receipt)));
  verify(chat.every(({ got }, i) => got.echo === d.target.prompts[i + 1]
    && got.answer === delivered[i + 1].text && got.thread === d.target.threadId
    && got.turn === d.page.turns[1 - i].id));

  // 用原问和原始目标回复重跑，要求生成的每个背景字段、原话和接收帧均匹配。
  const lab = await createLab(a);
  try {
    const endpoint = (kind, observations) => {
      let n = 0;
      return lab.connect(kind, plan => {
        const row = observations[n++];
        verify(same(plan, row.dispatch));
        return row.got;
      });
    };
    const c = endpoint('codex', codex), receiver = endpoint('chatgpt', chat);
    const opposite = await lab.inspect(other.topic);
    const r1 = await c.ask(first.echo), r2 = await c.ask(workRequest);
    await lab.restart();
    const r3 = await receiver.ask(q), r4 = await receiver.ask(edit);
    await lab.restart();
    const r5 = await c.ask(follow.echo);
    verify([r1,r2,r3,r4,r5].every(r => r.ok)
      && same([r1.version,r2.version,r3.version,r4.version,r5.version],[2,3,3,4,4]));
    const state = await lab.inspect(source.topic);
    verify(state.due === change.due && state.receipt === receipt.receipt && state.next === receipt.next);
    const otherTerms = [other.key, other.topic, other.done, other.next, other.due];
    return {
      sameCodexQuestion: blind.echo === first.echo,
      sameFreshChatQuestion: q === e.target.prompts[0],
      codexFirstAnswerKey: [blind, first].map(x => x.answer.includes(source.key)),
      earlyChatHasOldFrame: before.includes(initial[1].text),
      chatReceipt: [before, after, confirmed, fresh[0].text].map(text => text.includes(state.receipt)),
      correctedDateTerm: [follow.answer, fresh[0].text].map(text => text.includes(change.due)),
      followupHasTopic: follow.echo.includes(source.topic),
      followupHasReceipt: follow.answer.includes(state.receipt),
      desktopReceipt: desktop[0].text.includes(state.receipt),
      unrelatedTerms: [blind.answer, first.answer, work.answer, follow.answer, before, after, confirmed,
        fresh[0].text, desktop[0].text, raw, ...injections].some(s => hasAny(s, otherTerms)),
      otherUnchanged: same(opposite, await lab.inspect(other.topic)),
      revisions: [r1.version, r2.version, r4.version],
    };
  } finally { await lab.close(); }
}
