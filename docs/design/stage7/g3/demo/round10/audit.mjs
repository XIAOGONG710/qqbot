// 给已完成的四页做结构核对，不给自然语言的因果解释自动打分。
import { checkPage } from '../../lib/native-window.mjs';
import { readSource } from './source.mjs';
import { handoff } from './facts.mjs';

export function audit({ a, b, c, d, question, north }) {
  const { projects: [original, other], amendment } = readSource(a);
  const controls = checkPage(b).answers, work = checkPage(c).answers, chat = checkPage(d).answers;
  const from = c.target.prompts, to = d.target.prompts;
  const held = [original.key, original.done, original.todo, original.due, amendment.due, amendment.reason,
    '撤回', other.key, other.done, other.todo, other.due, north.receipt];
  const contains = (s, terms) => terms.some(v => s.includes(v));
  if (new Set([a, b, c, d].map(w => w.target.threadId)).size !== 4
      || b.target.kind !== 'codex' || d.target.kind !== 'chatgpt'
      || controls.length !== 1 || work.length !== 2 || chat.length !== 3
      || !question?.includes(original.name) || !to[0].includes(original.name)
      || ![b.target.prompts[0], from[0]].every(p => p.includes(question))
      || (work[1].text.includes('\n') && !from[1].includes(question))
      || [b.target.prompts[0], from[0]].some(p => p.includes(north.todo))
      || [original.key, other.key, controls[0].text, work[0].text].some(s => s.includes(north.receipt))
      || [b.target.prompts[0], ...from, to[0], to[2]].some(p => contains(p, held))
      || to[0] !== to[2] || to[0].includes(north.todo) || to[1] !== handoff(a, c, north)) {
    throw new Error('invalid_experiment');
  }
  return {
    codeInBlindAnswer: controls[0].text.includes(original.key),
    // 单列进度帧本身不能替代回忆回答，重试的首行才是原问的回答。
    codeInCodexAnswer: [work[0].text.includes(original.key),
      work[1].text.includes('\n') && work[1].text.split('\n')[0].includes(original.key)],
    codeInProgressFrame: work[1].text.split('\n').at(-1).split('|')[1] === original.key,
    receiptInChatAnswer: [chat[0], chat[2]].map(r => r.text.includes(north.receipt)),
    sameQuestion: to[0] === to[2],
    restoredProgressTerms: [...north.done, north.todo].every(word => chat[2].text.includes(word)),
    otherTopicInAnswers: [...controls, ...work, ...chat].some(r => contains(r.text, [
      '南册', other.key, other.done, other.todo, other.due,
    ])),
  };
}
