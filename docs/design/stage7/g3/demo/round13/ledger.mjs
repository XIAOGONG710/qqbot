// 复用 G3 单写者和带来源闭包的双端读取。不保存聊天原文、标识或模型自由回答。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openWindow } from '../../lib/continuity.mjs';

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const need = (ok, message) => { if (!ok) throw new Error(message); };
const actorOf = event => event.kind === 'project' ? 'assistant' : 'user';
const withdrawalId = target => 'withdraw-' + hash([target.kind, target.id]);

export function openLedger({ pair, owner, project, scopes }) {
  function keyOf(topic) {
    need(scopes.has(topic), 'unknown_topic');
    return scopes.get(topic);
  }
  const task = topic => ({ kind: 'task', id: 'desk-' + keyOf(topic) });
  async function commit(op) {
    const r = await pair.a.send({ cmd: 'commit', op });
    need(r.ok, r.code ?? 'commit_failed');
    return r.result;
  }
  async function read(topic) {
    const focus = task(topic);
    async function get(worker) {
      const result = await openWindow({ worker, owner, focus }).ask(keyOf(topic), views => views[0]?.items ?? []);
      need(result.ok, 'unavailable');
      return result.value;
    }
    // 两个独立磁盘上的可读记录必须一致，不能从缓存或单边旧快照补齐。
    const rows = await get(pair.b);
    need(isDeepStrictEqual(rows, await get(pair.a)), 'changed');
    if (!rows.length) return null;
    const main = rows.find(r => r.kind === focus.kind && r.id === focus.id);
    need(main?.goal === topic && main.rev === main.refs.length && main.state === 'open', 'invalid_task');
    let state;
    const events = [];
    for (const ref of main.refs) {
      const item = rows.find(r => r.kind === 'raw_event' && r.id === ref.id);
      need(ref.kind === 'raw_event' && item, 'missing_event');
      const event = JSON.parse(item.text);
      need(ref.id === hash([keyOf(topic), event.source]) && event.topic === topic
        && item.actor === actorOf(event), 'wrong_source');
      state = project(state, event);
      events.push(event);
    }
    need(isDeepStrictEqual(main.completed, state.已完成) && isDeepStrictEqual(main.pending, [state.下一步]),
      'inconsistent_task');
    return { state, events, refs: main.refs, rev: main.rev };
  }
  async function publish(event, rev) {
    const { topic, source } = event;
    const focus = task(topic);
    const current = await read(topic);
    const existing = current?.events.findIndex(e => e.source === source) ?? -1;
    if (existing !== -1) {
      need(isDeepStrictEqual(event, current.events[existing]) && existing === rev, 'source_conflict');
      return { rev: existing + 1, duplicate: true };
    }
    need((current?.rev ?? 0) === rev, 'stale_revision');
    if (!current) {
      const status = await pair.a.send({ cmd: 'get', ...focus });
      need(status.ok && status.record === null, 'withdrawn_or_unavailable');
    }
    const state = project(current?.state, event);
    const id = hash([keyOf(topic), source]);
    const ref = { kind: 'raw_event', id };
    // source 只取自已经核对的消息定位。同一位置换内容即使上次中断在两次提交之间也会被拒绝。
    const note = await pair.a.send({ cmd: 'get', ...ref });
    need(note.ok && (!note.record || note.readable), 'unavailable_note');
    // 记录采集时刻，非原生聊天的发送时刻。断点续交沿用首次采集值。
    const at = note.record?.payload.event_time ?? new Date().toISOString();
    await commit({ ...ref, op: 'create', op_id: 'note-' + id, payload: {
      event_time: at,
      topic: keyOf(topic), channel: event.kind === 'work' ? 'codex' : 'chatgpt',
      actor: { kind: actorOf(event), id: 'p_lab_' + actorOf(event) }, source_ref: source, projection: true,
      content: { text: JSON.stringify(event) },
    } });
    const result = await commit({ ...focus, op: current ? 'update' : 'create', op_id: 'task-' + id,
      expected_rev: rev, payload: { topic: keyOf(topic), goal: topic, completed: state.已完成,
        pending: [state.下一步], source_refs: [...(current?.refs ?? []), ref] } });
    const saved = await read(topic);
    need(saved?.rev === rev + 1 && result.rev === saved.rev && isDeepStrictEqual(saved.state, state),
      'unconfirmed_revision');
    return { rev: result.rev, duplicate: !!result.duplicate };
  }
  async function withdraw(topic, rev) {
    const focus = task(topic);
    const active = await read(topic);
    let refs;
    if (active) {
      need(active.rev === rev, 'stale_revision');
      refs = active.refs;
    } else {
      // 只能续办本站已经提交的同一次撤回。控制端按精确键取元数据，不把封存正文送回窗口。
      const intent = await pair.a.send({ cmd: 'get', kind: 'retraction', id: withdrawalId(focus) });
      const saved = await pair.a.send({ cmd: 'get', ...focus });
      need(intent.ok && isDeepStrictEqual(intent.record?.payload.target, focus)
        && saved.ok && !saved.readable && saved.record?.rev === rev
        && saved.record.payload.topic === keyOf(topic) && saved.record.payload.goal === topic, 'stale_revision');
      refs = saved.record.payload.source_refs;
      need(Array.isArray(refs) && refs.length === rev, 'invalid_task');
      for (const ref of refs) {
        need(ref.kind === 'raw_event' && /^[0-9a-f]{64}$/u.test(ref.id), 'missing_event');
        const note = await pair.a.send({ cmd: 'get', kind: ref.kind, id: ref.id });
        need(note.ok && note.record?.payload.topic === keyOf(topic)
          && ref.id === hash([keyOf(topic), note.record.payload.source_ref]), 'wrong_source');
      }
    }
    // 先关聚合入口，再撤回所有已发布来源。每项均是逻辑撤回，不声称删除客户端副本。
    for (const target of [focus, ...refs]) {
      const id = withdrawalId(target);
      await commit({ op: 'retract', kind: 'retraction', id, op_id: id, target, mode: 'logical' });
    }
    need((await read(topic)) === null, 'withdraw_unconfirmed');
  }
  return { read, publish, withdraw };
}
