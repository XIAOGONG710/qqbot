// 仅供合成演练。控制器固定同一空目录，跨进程共用，不能为重试换目录。
// 只记录核对过的前缀和下一条问题的联合摘要。这里没有客户端发送能力。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPage } from '../../lib/native-window.mjs';
import { exchange, reserveHandoff, steps } from './bridge.mjs';

function mark(checkpoint, index, prompt) {
  const [a, b, side] = steps[index];
  const prefix = (s, n) => [checkpoint[s].scope, checkpoint[s].entries.slice(0, n)];
  return createHash('sha256').update(JSON.stringify([
    'round9', prefix('A', a), prefix('B', b), side, prompt,
  ])).digest('hex');
}

function confirm(file, expected) {
  let saved;
  try { saved = readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') throw new Error('missing_reservation');
    throw e;
  }
  if (saved !== expected) throw new Error('reservation_mismatch');
}

export async function advanceOnce(dir, input) {
  const packet = structuredClone(input);
  const { A, B } = packet;
  const cp = { A: checkPage(A).checkpoint, B: checkPage(B).checkpoint };
  const index = steps.findIndex(([a, b]) => a === cp.A.entries.length && b === cp.B.entries.length);
  if (index < 0) throw new Error('out_of_order');
  const file = n => join(dir, 'step-' + n + '.sha256');
  for (let i = 0; i < index; i++) {
    const [a, b, side] = steps[i];
    const ordinal = side === 'A' ? a : b;
    const target = packet[side].target;
    // 这两次 Codex 发送没有问题回显，必须由宿主提供发送返回的轮次号。
    if (side === 'B' && !target.turnIds?.[ordinal]) throw new Error('missing_turn_receipt');
    confirm(file(i), mark(cp, i, target.prompts[ordinal]));
  }

  const { next, synced, retracted } = await exchange(packet);
  const send = next ? reserveHandoff(packet, next) : null;
  const digest = mark(cp, index, send?.prompt ?? null);
  try {
    // 先占位再返回待发内容。写到一半或下游超时都不释放名额。
    writeFileSync(file(index), digest, { flag: 'wx', mode: 0o600, flush: true });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (send) throw new Error('already_reserved');
    confirm(file(index), digest); // 终态可重复核对，不会产生新的发送内容。
  }
  return { send, synced, retracted };
}
