// 合成实验。只把能从同一身份已追平的视图再次读出的事实送往窗口。
import { isDeepStrictEqual } from 'node:util';
import { openWindow } from '../../lib/continuity.mjs';
import { existsSync, realpathSync, lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { startPair, restartAuthority, restartReplica, startAuthority, anchors } from '../../test/helpers.mjs';
import { readSource, readProgress } from './source.mjs';
import { withReader } from './recall.mjs';
import { events, verifiedReceipt } from './facts.mjs';

const owner = 'idn_lab_R10';
const requireThat = (ok, message) => { if (!ok) throw new Error(message); };

async function send(worker, command) {
  const r = await worker.send(command);
  requireThat(r.ok, 'worker_' + (r.code ?? 'unavailable'));
  return r;
}

const commit = (p, op) => send(p.a, { cmd: 'commit', op });
const create = (p, kind, id, payload) => commit(p, { op: 'create', op_id: 'init-' + id, kind, id, payload });
const event = (p, id, topic, ref, text, channel = 'chatgpt') => create(p, 'raw_event', id, {
  topic, source_ref: ref, channel, projection: true, actor: { kind: 'assistant' },
  event_time: new Date().toISOString(), time_kind: 'observed', content: { text },
});
const state = (p, kind, id, state) => commit(p, {
  op: 'state', op_id: state + '-' + id, kind, id, expected_rev: 1, state,
});

async function date(p, name, version, ref, due) {
  await event(p, version, name, ref, due);
  await create(p, 'claim', 'due-' + version, {
    topic: name, subject: name, predicate: '约定交期', object: due,
    statement: due, evidence: [version], epistemic: 'unverified',
  });
}

async function seed(p, project) {
  const { name, key, ref, done, todo, due } = project;
  await event(p, 'work-' + name, name, ref, key);
  await create(p, 'task', 'task-' + name, {
    topic: name, goal: name, completed: [done], pending: [todo],
    source_refs: [{ kind: 'raw_event', id: 'work-' + name }],
  });
  await date(p, name, 'first-' + name, ref, due);
}

async function amend(p, { projects: [north], amendment: change }) {
  const { name } = north;
  await date(p, name, 'revised', change.ref, change.due);
  await state(p, 'claim', 'due-first-' + name, 'superseded');
  if (change.withdraw) {
    await commit(p, { op: 'retract', op_id: 'cancel-date', kind: 'retraction', id: 'cancel',
      mode: 'soft', target: { kind: 'raw_event', id: 'revised' } });
  }
  // 仅本实验明确要求保留改期经过。撤回约定与删除原文是不同操作。
  const summary = [north.due, change.due, change.reason, change.withdraw ? '撤回交期' : '确认交期'].join('|');
  await event(p, 'changes', name, change.ref, summary);
  await create(p, 'episode', 'timeline', { topic: name, summary, events: ['changes'] });
}

async function read(worker, name) {
  const window = openWindow({ owner, worker });
  const r = await window.ask(name, views => {
    const items = views[0]?.items ?? [];
    const find = (kind, id) => items.find(i => i.kind === kind && i.id === id);
    const task = find('task', 'task-' + name);
    const key = find('raw_event', 'work-' + name)?.text;
    const dates = items.filter(i => i.kind === 'claim');
    requireThat(task?.goal === name && key && task.pending.length === 1, 'work_missing');
    requireThat(dates.length <= 1 && dates.every(i => i.status === 'active'), 'ambiguous_date');
    return { name, key, done: task.completed, todo: task.pending[0], due: dates[0]?.text ?? null,
      history: find('episode', 'timeline')?.text.split('|') ?? [],
      receipt: verifiedReceipt(task, find('raw_event', 'receipt')) };
  });
  requireThat(r.ok, 'read_' + r.code);
  return r.value;
}

async function restart(p) {
  const a = p.a, b = p.b;
  await b.stop();
  await a.stop();
  requireThat(a.exited && b.exited, 'failed_to_stop');
  p.a = await restartAuthority(p.aDir, p.port, { owner });
  p.b = await restartReplica(p.bDir, p.port, { owner });
  requireThat(p.a.pid !== a.pid && p.b.pid !== b.pid, 'process_not_restarted');
}

async function snapshot(p, projects) {
  const result = [];
  for (const { name } of projects) {
    const replica = await read(p.b, name);
    requireThat(isDeepStrictEqual(await read(p.a, name), replica), 'diverged');
    result.push(replica);
  }
  const sync = await send(p.b, { cmd: 'pull' });
  const { stream } = (await send(p.a, { cmd: 'status' })).status;
  requireThat(sync.caughtUp && sync.after_seq > 0 && stream.ackedSeq === sync.after_seq
    && !stream.pending.length, 'not_caught_up');
  return result;
}

async function writeBack(p, north, progress) {
  await create(p, 'authorization', 'work', {
    grantee: 'ins_B', purpose: 'task:write', scope: ['task'], grant_epoch: 1,
    expires_at: '2099-01-01T00:00:00Z',
  });
  await state(p, 'authorization', 'work', 'active');
  await send(p.a, { cmd: 'sign_grant', grant_id: 'work' });
  await event(p, 'receipt', north.name, progress.ref, progress.receipt, 'codex');
  const op = {
    op: 'update', kind: 'task', expected_rev: 1, id: 'task-' + north.name, op_id: 'continue-north',
    payload: {
      completed: [...north.done, progress.completed], pending: [progress.pending],
      source_refs: [{ kind: 'raw_event', id: 'work-' + north.name }, { kind: 'raw_event', id: 'receipt' }],
    },
  };
  // 已验签的提案响应把成功标志放在 propose 内，普通控制命令才在外层返回 ok。
  const { propose } = await p.b.send({ cmd: 'propose', current_task: true, grant_id: 'work', op });
  requireThat(propose?.ok && propose.op_id === op.op_id && propose.result?.id === op.id
    && propose.result.rev === 2, 'proposal_failed');
  return propose.result.rev;
}

export async function experiment(input, continueInWindow, { question } = {}) {
  const source = readSource(input);
  const p = await startPair('g3-r10-', { owner, disposable: true });
  try {
    for (const project of source.projects) await seed(p, project);
    const [firstSeen] = await snapshot(p, source.projects);
    await p.b.stop();
    await amend(p, source);
    await restart(p);
    const initial = await snapshot(p, source.projects);
    const result = { firstSeen, initial, synced: true, reopened: true };
    if (!continueInWindow) return result;

    // 查询只用已追平的有限快照。交接时两个工作进程都不在运行。
    await p.b.stop();
    await p.a.stop();
    const evidence = initial.map(row => ({ ...row, history: events(row) }));
    const reply = await withReader(evidence, continueInWindow, { question });
    return { ...result, ...await resume(basename(p.base), initial, reply) };
  } finally { await p.cleanup(); }
}

// 从已停机的本轮合成账本恢复。不得用新建账本冒充原数据，也不复用旧控制进程句柄。
export async function resume(name, initial, reply) {
  requireThat(/^g3-r10-[A-Za-z0-9]{6}$/.test(name), 'unknown_lab');
  const base = join(realpathSync(tmpdir()), name);
  for (const file of ['', 'a', 'b', 'a/ledger.jsonl', 'a/keys/keys.json', 'b/inbox.jsonl', 'b/keys.json']) {
    const target = join(base, file);
    requireThat(existsSync(target) && !lstatSync(target).isSymbolicLink() && realpathSync(target) === target, 'unknown_lab');
  }
  const progress = readProgress(reply, initial[0]);
  const p = { aDir: join(base, 'a'), bDir: join(base, 'b') };
  try {
    p.a = await startAuthority(p.aDir, { owner });
    p.port = p.a.port;
    p.b = await restartReplica(p.bDir, p.port, { owner });
    requireThat(isDeepStrictEqual(initial, await snapshot(p, initial)), 'changed_during_recall');
    const finalRevision = await writeBack(p, initial[0], progress);
    await restart(p);
    const final = await snapshot(p, initial);
    requireThat(isDeepStrictEqual(final[1], initial[1]) && isDeepStrictEqual(final[0], {
      ...initial[0], done: [...initial[0].done, initial[0].todo],
      todo: progress.pending, receipt: progress.receipt,
    }), 'unexpected_result');
    return { final, finalRevision };
  } finally {
    await p.b?.stop();
    await p.a?.stop();
    anchors.delete(p.port);
  }
}
