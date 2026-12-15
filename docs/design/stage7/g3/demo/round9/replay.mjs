// 在本机复核两个已完成的合成测试会话。只返回去标识的比对结果。
import { checkPage } from '../../lib/native-window.mjs';
import { makeTempDir, disposeLab } from '../../test/helpers.mjs';
import { advanceOnce } from './relay.mjs';
import { steps } from './bridge.mjs';

function prefix({ target, page }, length) {
  return {
    target: { ...target, prompts: target.prompts.slice(0, length), turnIds: target.turnIds?.slice(0, length) },
    page: { ...page, turns: page.turns.slice(-length) },
  };
}

export async function replay(input) {
  const { A, B, sourceRead } = structuredClone(input);
  const a = checkPage(A).answers.map(row => row.text.split('|'));
  const b = checkPage(B).answers.map(row => row.text.split('|'));
  if (a.length !== 4 || b.length !== 4) throw new Error('incomplete_session');
  const [seed, reverse] = A.target.prompts;
  const [blind, direct] = B.target.prompts;
  // 检查可观察的提示词，不能排除平台提供的不可见上下文。
  const initial = a[0].slice(1);
  if (initial.length !== 4 || !b[1][5]) throw new Error('invalid_frame');
  if (initial.some(value => !value || blind.includes(value) || direct.includes(value))
    || [seed, reverse].some(p => p.includes(a[0][1])) || reverse.includes(b[1][5])
    || A.target.prompts[2].includes(a[2][2]) || B.target.prompts[2].includes(b[2][5])) throw new Error('not_blind');

  // 若题面既附带答案又破坏了标识的分隔，优先报告盲测已失效。
  if (sourceRead?.tool !== 'read_thread' || sourceRead.status !== 'completed'
    || !direct.includes('read_thread') || !direct.split(/[\s，。]+/u).includes(A.target.threadId)) {
    throw new Error('read_unconfirmed');
  }

  const dir = makeTempDir('g3-r9-replay-');
  try {
    let handoffsMatched = 0;
    for (const [i, j, side] of steps.slice(0, -1)) {
      const destination = side === 'A' ? A : B;
      const { send, synced } = await advanceOnce(dir, { A: prefix(A, i), B: prefix(B, j) });
      const position = destination === A ? i : j;
      if (!synced || send?.threadId !== destination.target.threadId ||
        send.prompt !== destination.target.prompts[position]) throw new Error('outbound_mismatch');
      handoffsMatched++;
    }
    const end = await advanceOnce(dir, { A, B });
    const repeated = await advanceOnce(dir, { A, B });
    if (![end, repeated].every(r => r.synced && r.retracted && r.send === null)) throw new Error('not_terminal');
    return {
      turns: { chatgpt: a.length, codex: b.length },
      controls: { codexBeforeRead: b[0][0], chatBeforeReceipt: a[1][0] },
      readCompleted: sourceRead.status === 'completed',
      directFieldsMatched: initial.filter((v, i) => v === b[1][i + 1]).length,
      receiptMatched: b[1][5] === a[2][1],
      correctionMatched: a[2].slice(2).every((v, i) => v === b[2][i + 1]),
      handoffsMatched, finalDecision: b[3][1],
      progressPreserved: b[2].slice(5).every((v, i) => v === a[3][i + 1] && v === b[3][i + 2]),
      terminalReplay: repeated.send === null,
    };
  } finally { disposeLab(dir); }
}
