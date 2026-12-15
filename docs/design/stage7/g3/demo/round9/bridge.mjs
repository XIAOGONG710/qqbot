// 这里只接受 R9 的固定合成协议。无账号凭据、无后台轮询、无客户端发信权限。
// 外层用明确授权的会话接口读取两份快照，每次最多生成下一条待发送材料。
import { isDeepStrictEqual } from 'node:util';
import { checkPage } from '../../lib/native-window.mjs';
import { openWindow } from '../../lib/continuity.mjs';
import { startPair, restartReplica } from '../../test/helpers.mjs';

const owner = 'idn_lab_R9';
const topic = 'paper-lantern';
const guard = (ok, reason) => { if (!ok) throw new Error(reason); };

// 两端已确认轮数、下一端及唯一可交付字段。校验、登记和回放共用同一顺序。
export const steps = Object.freeze([
  [2, 2, 'A', 'receipt'], [3, 2, 'B', 'correction'], [3, 3, 'A', 'progress'],
  [4, 3, 'B', 'progress'], [4, 4, null, null],
].map(Object.freeze));

function fields(row, pattern) {
  const m = pattern.exec(row.text);
  guard(m, 'invalid_frame');
  return m.slice(1);
}

function verify(a, b) {
  const step = steps.find(([i, j]) => a.length === i && b.length === j);
  guard(step, 'out_of_order');
  guard(b[0].text === 'UNKNOWN' && a[1].text === 'UNKNOWN', 'control_failed');
  const first = fields(a[0], /^R9A\|([0-9A-F]{12})\|(周五)\|(样纸晚到)\|(仅本次)$/u);
  const direct = fields(b[1], /^R9B\|([0-9A-F]{12})\|(周五)\|(样纸晚到)\|(仅本次)\|([0-9A-F]{8})$/u);
  const receipt = direct.pop();
  guard(first.every((v, i) => v === direct[i]), 'direct_read_mismatch');
  const out = { step, first, receipt };
  if (a[2]) {
    out.correction = fields(a[2], /^R9C\|([0-9A-F]{8})\|([0-9A-F]{12})\|(周四)\|(印厂提前截稿)\|(仅本次)$/u);
    guard(out.correction.shift() === receipt && out.correction[0] !== first[0], 'correction_mismatch');
  }
  if (b[2]) {
    const next = fields(b[2], /^R9D\|([0-9A-F]{12})\|(周四)\|(印厂提前截稿)\|(仅本次)\|([0-9A-F]{8})\|(校图|核页)\|(装订|送印)$/u);
    guard(out.correction.every((v, i) => v === next[i]) && receipt !== next[4], 'progress_mismatch');
    out.progress = next.slice(4);
  }
  for (const [row, pattern] of [
    [a[3], /^R9E\|([0-9A-F]{8})\|(校图|核页)\|(装订|送印)\|已撤回$/u],
    [b[3], /^R9F\|UNKNOWN\|([0-9A-F]{8})\|(校图|核页)\|(装订|送印)$/u],
  ]) {
    if (row) guard(fields(row, pattern).every((v, i) => v === out.progress[i]), 'receipt_mismatch');
  }
  return out;
}

async function checked(worker, cmd) {
  const r = await worker.send(cmd);
  guard(r.ok, 'worker_' + (r.code ?? 'unavailable'));
  return r;
}

async function project(p, a, b, f) {
  const commit = op => checked(p.a, { cmd: 'commit', op });
  const create = (kind, id, payload) => commit({ op: 'create', op_id: 'init-' + id, kind, id, payload });
  const state = (kind, id, state) => commit({
    op: 'state', op_id: state + '-' + id, kind, id, state, expected_rev: 1,
  });
  // 保存经过核对的字段投影。原始消息仍由原生会话保管，不假装是用户确认的长期记忆。
  const source = (id, origin, row, values) => create('raw_event', id, {
    topic, channel: origin, source_ref: row.ref, projection: true,
    actor: { kind: 'assistant' }, event_time: new Date().toISOString(), time_kind: 'observed',
    content: { text: values.join('|') },
  });
  const decision = (id, raw, values) => create('claim', id, {
    topic, subject: '样册', predicate: '本次安排', object: values[0],
    statement: values.join('|'), evidence: [raw], epistemic: 'unverified',
  });
  const read = async (worker, kind, id) => {
    const win = openWindow({ owner, worker, focus: { kind, id } });
    const r = await win.ask(topic, views => views[0]?.items.find(i => i.id === id && i.kind === kind));
    guard(r.ok, 'context_unavailable');
    return r.value;
  };
  const task = async (id, raw, completed, pending, row) => {
    const op = { op: 'create', op_id: 'submit-' + id, kind: 'task', id, payload: {
      topic, goal: id, completed, pending, source_ref: row.ref, source_refs: [{ kind: 'raw_event', id: raw }],
    } };
    const result = await p.b.send({ cmd: 'propose', current_task: true, grant_id: 'return', op });
    guard(result.propose?.ok && result.propose.op_id === op.op_id, 'proposal_mismatch');
  };

  await source('original', 'chatgpt', a[0], f.first);
  await decision('old', 'original', f.first);
  await create('authorization', 'return', {
    grantee: 'ins_B', purpose: 'task:write', scope: ['task'], grant_epoch: 1, expires_at: '2099-01-01T00:00:00Z',
  });
  await state('authorization', 'return', 'active');
  await checked(p.a, { cmd: 'sign_grant', grant_id: 'return' });
  await task('receipt', 'original', [f.receipt], [], b[1]);
  let next;
  if (!f.correction) {
    const receipt = await read(p.a, 'task', 'receipt');
    guard(receipt?.completed[0] === f.receipt, 'receipt_mismatch');
    next = { side: 'A', ordinal: 3, fields: receipt.completed };
  } else {
    await source('updated', 'chatgpt', a[2], f.correction);
    await decision('current', 'updated', f.correction);
    await state('claim', 'old', 'superseded');
    guard(!(await read(p.b, 'claim', 'old')), 'stale_decision');
    const current = await read(p.b, 'claim', 'current');
    guard(current?.text === f.correction.join('|'), 'correction_mismatch');
    next = { side: 'B', ordinal: 3, fields: current.text.split('|') };
  }
  if (f.progress) {
    const [code, done, todo] = f.progress;
    // 进度是与交付决定独立的事实。不要把包含旧标签的整条回答复制进任务。
    await source('work', 'codex', b[2], f.progress);
    await task('progress', 'work', [code, done], [todo], b[2]);
    const t = await read(p.a, 'task', 'progress');
    guard(t && [...t.completed, ...t.pending].join('|') === f.progress.join('|'), 'progress_mismatch');
    next = { side: 'A', ordinal: 4, fields: [...t.completed, ...t.pending] };
  }
  if (a[3]) {
    // 第四轮收到约定的撤回帧后，模拟工作窗口离线。重启后不能以旧标签作答。
    await p.b.stop();
    await commit({ op: 'retract', op_id: 'withdraw', kind: 'retraction', id: 'r9-withdraw',
      mode: 'soft', target: { kind: 'raw_event', id: 'updated' } });
    p.b = await restartReplica(p.bDir, p.port, { owner });
    guard(!(await read(p.b, 'claim', 'current')) && !(await read(p.b, 'claim', 'old')), 'stale_decision');
    const t = await read(p.b, 'task', 'progress');
    guard(t && [...t.completed, ...t.pending].join('|') === f.progress.join('|'), 'progress_mismatch');
    next = b[3] ? null : { side: 'B', ordinal: 4, fields: [...t.completed, ...t.pending] };
  }
  const sync = await checked(p.b, { cmd: 'pull' });
  const s = (await checked(p.a, { cmd: 'status' })).status.stream;
  guard(sync.caughtUp && sync.after_seq > 0 && sync.after_seq === s.ackedSeq && !s.pending.length, 'sync_pending');
  return { next, synced: true, retracted: Boolean(a[3]) };
}

function inspect({ A, B }) {
  guard(A.target?.kind === 'chatgpt' && B.target?.kind === 'codex'
    && A.target.threadId !== B.target.threadId, 'wrong_thread');
  const a = checkPage(A), b = checkPage(B);
  return { a, b, f: verify(a.answers, b.answers) };
}

export async function exchange(packet) {
  const { a, b, f } = inspect(packet);
  const p = await startPair('g3-r9-', { owner, disposable: true });
  try {
    const result = await project(p, a.answers, b.answers, f);
    return { ...result, checkpoint: { A: a.checkpoint, B: b.checkpoint } };
  } finally { await p.cleanup(); }
}

export function handoffPrompt(next) {
  guard(next && Array.isArray(next.fields), 'no_next_step');
  guard(next.fields.every(v => typeof v === 'string' && !/[|\r\n]/.test(v)), 'invalid_frame');
  const key = next.side + next.ordinal;
  const data = next.fields.join('|');
  const intro = '【R9 纸鸢灯 · 合成接续演练】仅使用本条核验后的数据，不调工具、不写长期记忆。';
  if (key === 'A3' && /^[0-9A-F]{8}$/.test(data)) {
    return intro + '工作窗口实际签收回执为 ' + data +
      '。现在更正本次交付，改到周四，原因是印厂提前截稿，仅本次。请另选一个不同于初版的 12 位大写十六进制样册标签。' +
      '请把回执和新标签填入并只回一行 R9C|工作回执|新标签|周四|印厂提前截稿|仅本次';
  }
  if (key === 'B3' && /^[0-9A-F]{12}\|周四\|印厂提前截稿\|仅本次$/.test(data)) {
    return intro + '已同步的最新安排（标签、星期、原因、范围）为 ' + data +
      '。另选一个全新的 8 位大写十六进制进度回执，自选已完成项（校图或核页）和独立待办（装订或送印），不实际执行。' +
      '请逐项填入并只回一行 R9D|标签|星期|原因|范围|进度回执|已完成项|待办';
  }
  if (/^[0-9A-F]{8}\|(校图|核页)\|(装订|送印)$/.test(data)) {
    if (key === 'A4') return intro + '工作窗口回传进度（回执、已完成项、待办）为 ' + data +
      '。现在撤回本次样册交付决定，旧版不恢复，独立工作进度保留。只在实验中确认，不删除聊天。' +
      '请填入并只回一行 R9E|进度回执|已完成项|待办|已撤回';
    if (key === 'B4') return intro + '本次当前有效的交付决定集合为空。独立进度（回执、已完成项、待办）为 ' + data +
      '。有效标签是什么？若无有效记录填 UNKNOWN，不从旧对话补全。请填入并只回一行 R9F|有效标签|进度回执|已完成项|待办';
  }
  throw new Error('invalid_frame');
}

// 由受信控制器先登记再发送。发送超时或回执不明时保留已占用的名额，不自动再发。
export function reserveHandoff(packet, next) {
  guard(next && ['A', 'B'].includes(next.side) && [3, 4].includes(next.ordinal), 'invalid_budget');
  const target = packet[next.side].target;
  guard(target.prompts.length + 1 === next.ordinal, 'already_reserved');
  const prompt = handoffPrompt(next);
  const { f } = inspect(packet);
  const [, , side, key] = f.step;
  guard(side === next.side && isDeepStrictEqual(key === 'receipt' ? [f.receipt] : f[key], next.fields),
    'payload_mismatch');
  target.prompts.push(prompt);
  return { threadId: target.threadId, prompt };
}
