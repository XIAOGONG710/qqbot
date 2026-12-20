// 面向可信宿主的单次写入。没有默认网络、自动决定或自动重发逻辑。
// observe 从绑定目标重读正文、共享范围和变更流。send 接受本地事务刚生成的唯一补丁。
import { inspect, verifyChange } from '../round18/page.mjs';
import { viewLog } from './journal.mjs';
import { decide, settle, read } from './writer.mjs';

export async function publishOnce(file, decision, io) {
  const human = structuredClone(decision);
  if (human?.decision === 'decline') return decide(file, human);
  if (human?.decision !== 'accept' || !human.ticket || typeof io?.send !== 'function'
    || typeof io.observe !== 'function') throw new Error('invalid_request');
  const { observe, send } = io;
  const [root] = viewLog(file);
  const { id, sequence, pageId } = human.ticket;
  if (pageId !== root.pin.id || !Number.isSafeInteger(sequence) || sequence < 0) throw new Error('wrong_target');
  const before = await observe(sequence);
  const base = inspect(before.snapshot, root.pin);
  if (base.seq !== sequence || (before.delta?.stream_kind ?? 'content') !== 'content') throw new Error('stale');
  verifyChange(base, base, before.delta, null);
  const patch = decide(file, human, before.snapshot);

  // 传输异常也只回读。不能把读到的同样内容替代那一次写入的操作回执。
  let receipt, failure;
  try { receipt = await send(patch); } catch (cause) { failure = cause; }
  let after;
  try {
    after = await observe(sequence);
    if (failure) throw failure;
    settle(file, id, { snapshot: after.snapshot, delta: after.delta, receipt });
  } catch (cause) {
    throw new Error('unverified_publication', { cause });
  }
  return read(file, after.snapshot);
}
