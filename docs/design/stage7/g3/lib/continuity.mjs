// 合成实验中的窗口适配器。控制器在创建窗口时固定身份与可询问的副本。
// 消费者只收到按来源分组的必要记录，不能选择 requester 或拿到进程控制句柄。
import { isDeepStrictEqual } from 'node:util';

export function openWindow({ owner, worker, peers = [], focus }) {
  const target = focus === undefined ? undefined : { kind: focus?.kind, id: focus?.id };
  if (target && peers.length) throw new Error('focus_requires_own_window');
  if (!['authority', 'replica'].includes(worker.role)) throw new Error('unknown_window');
  const sources = [{ owner, worker }, ...peers.map(p => ({ owner: p.owner, worker: p.worker }))];
  if (new Set(sources.map(s => s.owner)).size !== sources.length) throw new Error('duplicate_owner');
  if (peers.some(p => p.worker.role !== 'replica')) throw new Error('replica_required');

  async function collect(topic) {
    if (typeof topic !== 'string' || !topic.trim()) return null;
    const results = await Promise.all(sources.map(s => s.worker.send({
      cmd: 'memory', owner: s.owner, requester: owner, topic, focus: target,
    })));
    const views = [];
    for (const [i, r] of results.entries()) {
      const s = sources[i];
      if (!r.ok || (s.worker.role === 'replica' && !r.caughtUp)
          || r.view?.owner !== s.owner || r.view.topic !== topic) return null;
      if (r.view.items.length) views.push(r.view);
    }
    return Buffer.byteLength(JSON.stringify(views)) <= 8192 ? views : null;
  }

  return Object.freeze({
    async ask(topic, generate) {
      const before = await collect(topic);
      if (!before) return { ok: false, code: 'context_unavailable' };
      const value = await generate(structuredClone(before));
      // 返回答案前再查一次。已经交给模型的数据无法追缴，变化时不再发布旧答案。
      const after = await collect(topic);
      if (!isDeepStrictEqual(before, after)) return { ok: false, code: 'context_changed' };
      return { ok: true, value };
    },
  });
}
