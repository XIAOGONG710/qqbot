// 单一权威发布。原始投影先落盘，只有任务版本成功引用它才对窗口生效。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openWindow } from '../../lib/continuity.mjs';
import { startPair, restartAuthority, restartReplica } from '../../test/helpers.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const owner = 'idn_lab_R11';
const ensure = (ok, why) => { if (!ok) throw new Error(why); };
const taskId = topic => 'work-' + topic;

function apply(previous, event) {
  if (!previous) {
    ensure(event.type === 'start', 'missing_start');
    return { topic: event.topic, key: event.key, version: 1, done: [event.done], next: event.next,
      due: event.due, receipt: null, history: [] };
  }
  ensure(previous.topic === event.topic, 'wrong_topic');
  const s = { ...previous, version: previous.version + 1 };
  switch (event.type) {
    case 'withdraw':
      ensure(s.due === event.from && s.version === 2, 'wrong_date');
      s.history = [{ 事件: '改期', 原定: event.from, 改为: event.to, 原因: event.cause },
        { 事件: '撤回交期', 原因: null }];
      s.due = null;
      break;
    case 'progress':
      ensure(s.key === event.key && s.next === event.done && !s.receipt, 'wrong_work');
      s.done = [...s.done, s.next];
      s.next = event.next;
      s.receipt = event.receipt;
      break;
    case 'confirm':
      ensure(s.due === null, 'date_already_set');
      s.due = event.due;
      s.history = [...s.history, { 事件: '重新确定交期', 交期: event.due, 原因: event.cause }];
      break;
    default: throw new Error('unknown_event');
  }
  return s;
}

function project(views, topic) {
  const items = views[0]?.items ?? [];
  const task = items.find(i => i.kind === 'task' && i.id === taskId(topic));
  ensure(task?.goal === topic && task.rev === task.refs.length, 'unavailable_task');
  let state;
  for (const { kind, id } of task.refs) {
    const row = items.find(r => r.kind === kind && r.id === id);
    ensure(kind === 'raw_event' && row, 'unavailable_source');
    const event = JSON.parse(row.text);
    ensure(id === digest(event) && event.topic === topic, 'invalid_source');
    state = apply(state, event);
  }
  ensure(state.version === task.rev && isDeepStrictEqual(task.completed, state.done)
    && isDeepStrictEqual(task.pending, [state.next]), 'diverged');
  return { state, refs: task.refs };
}

export async function journal(seed) {
  const pair = await startPair('g3-r11-', { owner, disposable: true });
  const commit = async op => {
    const r = await pair.a.send({ cmd: 'commit', op });
    ensure(r.ok, r.code ?? 'commit_failed');
    return r.result;
  };
  async function using(worker, topic, fn) {
    const win = openWindow({ owner, worker, focus: { kind: 'task', id: taskId(topic) } });
    return win.ask(topic, views => fn(project(views, topic)));
  }
  async function read(topic) {
    const a = await using(pair.a, topic, x => x);
    const b = await using(pair.b, topic, x => x);
    ensure(a.ok && b.ok && isDeepStrictEqual(a.value, b.value), 'not_caught_up');
    return a.value;
  }
  async function append(event, current) {
    const next = apply(current?.state, event);
    const topic = event.topic, id = digest(event);
    const kind = 'raw_event';
    // 事件是已校验的合成字段，时间使用合成时钟，保持相同输入的重复写入可识别。
    await commit({ op: 'create', kind, id, op_id: 'source-' + id, payload: {
      topic, source_ref: event.ref, projection: true,
      channel: event.type === 'progress' ? 'codex' : 'chatgpt',
      actor: event.type === 'confirm' ? { kind: 'user', id: 'p_fixture' } : { kind: 'assistant' },
      event_time: new Date(Date.UTC(2026, 11, 16, 0, next.version)).toISOString(),
      content: { text: JSON.stringify(event) },
    } });
    const refs = [...(current?.refs ?? []), { kind, id }];
    const saved = await commit({ op: current ? 'update' : 'create', kind: 'task', id: taskId(topic),
      op_id: 'publish-' + id, expected_rev: next.version - 1,
      payload: { topic, goal: topic, completed: next.done, pending: [next.next], source_refs: refs } });
    ensure(saved.rev === next.version, 'unexpected_revision');
    return next.version;
  }
  const close = () => pair.cleanup();
  try {
    for (const row of seed) await append(row, row.type === 'start' ? undefined : await read(row.topic));
    await read('溪桥展');
  } catch (e) { await close(); throw e; }

  return {
    close, append, inspect: async topic => (await read(topic)).state,
    whileCurrent: (topic, fn) => using(pair.b, topic, fn),
    async restart() {
      const { a, b } = pair;
      await b.stop();
      await a.stop();
      ensure(a.exited && b.exited, 'still_running');
      pair.a = await restartAuthority(pair.aDir, pair.port, { owner });
      pair.b = await restartReplica(pair.bDir, pair.port, { owner });
      ensure(pair.a.pid !== a.pid && pair.b.pid !== b.pid, 'not_restarted');
      await read('溪桥展');
      await read('竹桥展');
    },
  };
}
