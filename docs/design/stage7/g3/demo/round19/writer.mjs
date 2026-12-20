// 可信控制端的单项目账本。模型只获得 read 返回的两项数据，不能调用写入方法。
// 进度永远由本机获批事件派生。展示页只充当核对依据，任何路径都不从它导入事实。
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { bodyCommitment as digest } from '../../../protocol-tests/v4/hash.mjs';
import { inspect, proposed, toolReceipt, verifyChange } from '../round18/page.mjs';
import { blankView, step } from './fold.mjs';
import { propose, validTopic } from './intake.mjs';
import { createLog, viewLog, append } from './journal.mjs';

const lifetime = 15 * 60 * 1000;
const initial = blankView().text;
const known = id => typeof id === 'string' && id.trim() === id && id.length > 0 && id !== 'unavailable';
const requireThat = (ok, error) => { if (!ok) throw new Error(error); };
const exact = (obj, keys) => obj && same(Object.keys(obj).sort(), keys.sort());

export function create(file, { topic, pin, snapshot }) {
  const page = inspect(snapshot, pin);
  requireThat(known(pin.publisher), 'invalid_publisher');
  requireThat(validTopic(topic) && pin.title.includes(topic) && page.blocks[0].markdown.includes(topic)
    && page.seq === 0 && page.blocks[2].markdown === initial, 'not_new_project');
  createLog(file, { type: 'start', version: 1, topic, pin, page });
}

function ticketFor(state, event) {
  const { page, pin, view } = state;
  const before = view.text;
  requireThat(before === page.blocks[2].markdown, 'quarantine');
  const after = step(view, event.edit).text;
  if (before === after) return null;
  return { id: event.id, pageId: page.id, title: pin.title, sequence: page.seq,
    revision: view.record.rev, via: event.edit.via, kind: event.edit.kind, before, after,
    target: digest(page), source: event.source, expires: event.time + lifetime };
}

function pendingDecision(state, id) {
  const item = state.requests.get(id);
  requireThat(item && !item.consumed, 'unknown_or_consumed');
  return item;
}

function fresh(state, snapshot) {
  requireThat(!state.pending, 'unverified_publication');
  requireThat(same(state.page, inspect(snapshot, state.pin)), 'quarantine');
}

function permit(state, ticket, time) {
  requireThat(time >= ticket.expires - lifetime && time < ticket.expires, 'expired');
  requireThat(!state.pending && ticket.revision === state.view.record.rev
    && ticket.target === digest(state.page), 'stale');
}

// 写事件和回执分开。失去网络或响应时，账本会留在 pending，绝不再次交出补丁。
function advance(state, event) {
  const { id, type, time } = event;
  requireThat(Number.isSafeInteger(time) && time > 0, 'invalid_time');
  if (type === 'unchanged') {
    requireThat(!state.pending && event.base === state.view.record.rev
      && !state.turns.has(event.turn), 'duplicate_offer');
    state.turns.set(event.turn, event.source);
    return;
  }
  if (type === 'offer') {
    requireThat(!state.pending && !state.requests.has(id) && !state.turns.has(event.turn), 'duplicate_offer');
    const ticket = ticketFor(state, event);
    requireThat(ticket && ticket.revision === event.base, 'invalid_offer');
    state.requests.set(id, { ticket, edit: event.edit, consumed: false });
    state.turns.set(event.turn, event.source);
    return;
  }
  if (type === 'recheck') {
    const prior = pendingDecision(state, event.previous);
    requireThat(time >= prior.ticket.expires, 'not_expired');
    requireThat(!state.pending && !state.requests.has(id) && prior.ticket.revision === state.view.record.rev
      && prior.ticket.target === digest(state.page), 'stale');
    prior.consumed = true;
    const ticket = { ...prior.ticket, id, expires: time + lifetime };
    state.requests.set(id, { ticket, edit: prior.edit, consumed: false });
    return;
  }
  if (type === 'published') {
    requireThat(state.pending && state.pending.id === id, 'wrong_ticket');
    const { after, delta, receipt } = event;
    const patch = state.pending.patch;
    const result = verifyChange(state.page, after, delta, patch);
    requireThat(result.effect === 'changed' && result.actor === 'owner', 'unproved_change');
    // 新账本创建时绑定。首轮实验的旧账本只能从历史回执重建，再独立对照控制端记录。
    const { conversation_id: publisher, tool_call_id: call } = delta.changes[0].actor_summary;
    requireThat(known(publisher) && (state.publisher === undefined || publisher === state.publisher)
      && known(call) && !state.calls.has(call), 'wrong_publisher');
    state.publisher = publisher;
    state.calls.add(call);
    const changed = delta.changed_blocks[0];
    requireThat((delta.stream_kind ?? 'content') === 'content'
      && (changed.markdown === undefined || changed.markdown === after.blocks[2].markdown), 'wrong_evidence');
    requireThat(toolReceipt(receipt, after, patch)
      && (receipt.page_id === undefined || receipt.page_id === after.id)
      && (receipt.stream_kind === undefined || receipt.stream_kind === 'content')
      && (receipt.tool_call_id === undefined || receipt.tool_call_id === call)
      && (receipt.update_id === undefined || (known(receipt.update_id)
        && receipt.update_id === delta.changes[0].update_id))
      && (receipt.commit_status === undefined || receipt.commit_status === 'committed')
      && (receipt.through_sequence === undefined || receipt.through_sequence === after.seq), 'missing_receipt');
    state.page = after;
    state.pending = null;
    return;
  }
  const request = pendingDecision(state, id);
  request.consumed = true;
  if (type === 'decline') { state.declined++; return; }
  if (type === 'cancel') { state.cancelled++; return; }
  requireThat(type === 'accept', 'unknown_event');
  permit(state, request.ticket, time);
  state.view = step(state.view, request.edit);
  requireThat(state.view.text === request.ticket.after, 'invalid_offer');
  state.pending = { id, patch: proposed(state.page, 'progress', request.ticket.after) };
}

function rebuild([root, ...events]) {
  requireThat(root?.type === 'start' && root.version === 1 && root.page.seq === 0
    && root.page.blocks[2].markdown === initial, 'wrong_book');
  const state = { ...root, requests: new Map(), turns: new Map(), view: blankView(),
    pending: null, declined: 0, cancelled: 0, publisher: root.pin.publisher, calls: new Set() };
  for (const event of events) advance(state, event);
  requireThat(known(state.publisher), 'invalid_publisher');
  return state;
}

// 控制端恢复时重新出具同一变更的预览。不能续用旧票、替人决定或重发已派发的请求。
export function recheck(file, previous, input, snapshot) {
  let next;
  append(file, log => {
    const state = rebuild(log);
    fresh(state, snapshot);
    const prior = pendingDecision(state, previous?.id);
    requireThat(same(previous, prior.ticket) && exact(input, ['message', 'scope'])
      && same(prior.edit, propose(input.scope, input.message))
      && input.scope.topic === state.topic && digest(input.message) === prior.ticket.source
      && state.turns.get(digest(input.scope)) === prior.ticket.source, 'different_offer');
    const event = { type: 'recheck', id: randomUUID(), previous: previous.id, time: Date.now() };
    advance(state, event);
    next = state.requests.get(event.id).ticket;
    return event;
  });
  return next;
}

export function status(file) {
  const state = rebuild(viewLog(file));
  return { revision: state.view.record.rev, published: state.page.seq, pending: state.pending?.id ?? null,
    declined: state.declined, cancelled: state.cancelled };
}

function checkedView(file, snapshot) {
  const state = rebuild(viewLog(file));
  fresh(state, snapshot);
  return state.view;
}

export function read(file, snapshot) {
  const { record, text } = checkedView(file, snapshot);
  return { revision: record.rev, text };
}

// 控制端的答复出口只收当前字段，绝不把留存历史的 record 交出。
export function currentFields(file, snapshot) {
  const { record, origins } = checkedView(file, snapshot);
  const facts = {};
  for (const [name, field] of Object.entries(record.facts)) {
    const item = { status: field.status };
    if (field.status === 'confirmed') item.value = field.value;
    if (origins[name]) item.origin = origins[name];
    facts[name] = item;
  }
  return { revision: record.rev, changeId: record.changeId, facts };
}

export function preview(file, input, snapshot) {
  if (!exact(input, ['scope', 'message'])) return null;
  const { scope, message } = input;
  const edit = propose(scope, message);
  let ticket = null;
  append(file, log => {
    const state = rebuild(log);
    fresh(state, snapshot);
    if (!edit || scope.topic !== state.topic) return null;
    const turn = digest(scope), source = digest(message);
    if (state.turns.has(turn)) throw new Error(state.turns.get(turn) === source ? 'repeated_turn' : 'turn_conflict');
    const event = { type: 'offer', id: randomUUID(), time: Date.now(), turn, source, edit, base: state.view.record.rev };
    ticket = ticketFor(state, event);
    // 当下同值的正式陈述也可能重送。只留去重所需的摘要，避免以后当作新的反向更正。
    return ticket ? event : { type: 'unchanged', turn, source, base: event.base, time: event.time };
  });
  return ticket;
}

// 仅由控制端转交具体的一次人工决定。票据匹配不等同于人类身份认证。
export function decide(file, human, snapshot) {
  requireThat(exact(human, ['ticket', 'decision']) && ['accept', 'decline'].includes(human.decision), 'no_decision');
  let patch = null, rejected;
  append(file, log => {
    const state = rebuild(log);
    const id = human.ticket?.id;
    const { ticket } = pendingDecision(state, id);
    requireThat(same(ticket, human.ticket), 'ticket_mismatch');
    const event = { type: human.decision, time: Date.now(), id };
    if (human.decision === 'decline') return event;
    try {
      permit(state, ticket, event.time);
      fresh(state, snapshot);
    } catch (error) {
      rejected = error;
      return { ...event, type: 'cancel', reason: error.message };
    }
    advance(state, event);
    patch = state.pending.patch;
    return event;
  });
  if (rejected) throw rejected;
  return patch;
}

// 只处理已经收集到的三类独立证据。缺证据可稍后重新核对，不再调用外部写操作。
export function settle(file, id, { snapshot, receipt, delta }) {
  append(file, log => {
    const state = rebuild(log);
    const after = inspect(snapshot, state.pin);
    const event = { type: 'published', id, time: Date.now(), after, receipt, delta };
    advance(state, event);
    return event;
  });
}
