// 第八轮，仅用于合成实验。调用者是受信控制进程，requester 不接受模型输入。
// 所有选择都在来源进程内完成，输出中不包含原账本、授权、密钥和被过滤记录。
import { verifyGrant } from './keys.mjs';

const key = (kind, id) => JSON.stringify([kind, id]);
const label = x => typeof x === 'string' && x.trim() !== '' && x.length <= 128;
const text = x => typeof x === 'string' && x.trim() !== '';
const strings = x => Array.isArray(x) && x.every(text);

function allowedEvents(records, requester, devices, now) {
  const ids = new Set();
  for (const { kind, id, payload: p } of records) {
    if (kind !== 'authorization' || p.state !== 'active' || p.grantee !== requester
      || p.purpose !== 'memory:read' || !Array.isArray(p.scope)
      || typeof p.expires_at !== 'string' || !(Date.parse(p.expires_at) > now)
      || !verifyGrant(p, id, devices, now).ok) continue;
    for (const target of p.scope) {
      if (typeof target === 'string' && target.startsWith('raw_event:')) ids.add(target.slice('raw_event:'.length));
    }
  }
  return ids;
}

function select({ kind, id, rev, payload: p }) {
  if (!label(id) || p.body_enc || p.body_cipher) return null;
  const base = { kind, id, rev };
  if (kind === 'raw_event' && text(p.content?.text)) {
    const actor = ['user', 'assistant'].includes(p.actor?.kind) ? p.actor.kind : 'unknown';
    return { ...base, actor, text: p.content.text };
  }
  if (kind === 'claim' && ['active', 'disputed'].includes(p.status)
      && text(p.statement) && strings(p.evidence) && p.evidence.length) {
    const epistemic = ['user_confirmed', 'user_correction', 'model_inference'].includes(p.epistemic)
      ? p.epistemic : 'unverified';
    return { ...base, status: p.status, epistemic, text: p.statement,
      refs: p.evidence.map(id => ({ kind: 'raw_event', id })) };
  }
  if (kind === 'episode' && p.state === 'active' && text(p.summary) && strings(p.events) && p.events.length) {
    return { ...base, text: p.summary, refs: p.events.map(id => ({ kind: 'raw_event', id })) };
  }
  if (kind === 'task' && text(p.goal) && Array.isArray(p.source_refs) && p.source_refs.length
      && p.source_refs.every(r => label(r?.kind) && label(r?.id))
      && strings(p.completed ?? []) && strings(p.pending ?? [])) {
    return { ...base, state: p.state, goal: p.goal, completed: p.completed ?? [], pending: p.pending ?? [],
      refs: p.source_refs.map(({ kind, id }) => ({ kind, id })) };
  }
  return null;
}

// 从可见原文向上求闭包。缺一项来源、话题不一致或循环依赖的结论均不展示。
function grounded(items) {
  const visible = new Map();
  let size;
  do {
    size = visible.size;
    for (const item of items) {
      if (item.refs?.some(r => !visible.has(key(r.kind, r.id)))) continue;
      visible.set(key(item.kind, item.id), item);
    }
  } while (visible.size !== size);
  return [...visible.values()];
}

export function memoryView({ records, readable, localOwner, devices }, { owner, requester, topic, focus }) {
  const local = localOwner !== undefined;
  const all = Array.from(records);
  const identities = all.filter(r => r.kind === 'identity');
  if (![owner, requester, topic].every(label) || identities.length !== 1 || identities[0].id !== owner
      || identities[0].payload.state !== 'active' || !readable('identity', owner)
      || (local ? localOwner !== owner || owner !== requester : all.some(r => r.owner !== owner))) {
    return { ok: false, code: 'invalid_memory_scope' };
  }
  if (focus !== undefined && (requester !== owner || !label(focus?.id)
      || !['task', 'claim', 'episode'].includes(focus.kind))) {
    return { ok: false, code: 'invalid_memory_scope' };
  }
  const available = r => !r.deleted && readable(r.kind, r.id);
  const shared = requester === owner ? null : allowedEvents(
    all.filter(r => r.kind === 'authorization' && available(r)), requester, devices, Date.now());
  // 显式纠正只影响当前视图。即使纠正被撤回，先前的决定也不会自动复活。
  const replaced = new Set(all.filter(r => r.kind === 'raw_event' && r.payload.actor?.kind === 'user'
    && r.payload.topic === topic && label(r.payload.supersedes_event)).map(r => r.payload.supersedes_event));
  // 已知任务的窗口只循其显式来源查找。未指定目标时保留完整话题或返回超限。
  const scoped = new Map();
  for (const r of all) {
    if (r.payload.topic !== topic || (r.kind === 'raw_event' && replaced.has(r.id))) continue;
    if (shared && (r.kind !== 'raw_event' || !shared.has(r.id))) continue;
    scoped.set(key(r.kind, r.id), r);
  }
  const candidates = [];
  const pending = new Set(focus ? [key(focus.kind, focus.id)] : scoped.keys());
  // Set 的迭代包含新加入的依赖，相同引用只处理一次。
  for (const k of pending) {
    const r = scoped.get(k);
    if (!r || !available(r)) continue;
    const item = select(r);
    if (!item) continue;
    candidates.push(item);
    if (candidates.length > 64 || item.refs?.length > 64) return { ok: false, code: 'memory_budget' };
    if (focus) for (const ref of item.refs ?? []) pending.add(key(ref.kind, ref.id));
  }
  const items = grounded(candidates);
  const complete = !focus || items.some(i => i.kind === focus.kind && i.id === focus.id);
  const view = { owner, topic, items: complete ? items : [] };
  if (Buffer.byteLength(JSON.stringify(view)) > 8192) return { ok: false, code: 'memory_budget' };
  return { ok: true, view };
}
