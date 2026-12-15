// G3 连续上下文合成演示（本地、确定性、真实独立子进程）
// 运行：node docs/design/stage7/g3/demo/run.mjs
// 只使用合成夹具与回环端口，不连接真实服务、不读真实档案；输出写入同目录 demo-output.txt。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, startAuthority, startReplica, sleep } from '../test/helpers.mjs';
import { sha256Hex } from '../lib/durable.mjs';
import { EXPORT_V1, EXPORT_V1_NEW, EXPORT_V2, IDENTITY_FIXTURES } from './fixtures.mjs';
import { buildContext, templateAnswer } from './context.mjs';
import { SharedRetrieval } from './shared-retrieval.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outLines = [];
const say = (s = '') => { outLines.push(s); console.log(s); };
const head = (n, t) => say(`\n=== ${n} ${t} ===`);

const base = makeTempDir('g3-demo-');
const procs = [];
const qaDir = path.join(base, 'q-authority');
const qbDir = path.join(base, 'q-work-window');
const mDir = path.join(base, 'm-authority');
const lDir = path.join(base, 'l-authority');
let oldB = null;

try {
  const A = await startAuthority(qaDir, { owner: 'idn_owner_Q', instance: 'ins_A' });
  procs.push(A);
  let B = await startReplica(qbDir, A.port, { instance: 'ins_B' });
  procs.push(B);
  const bKeys = JSON.parse(fs.readFileSync(path.join(qbDir, 'keys.json'), 'utf8'));
  const paired = await A.send({ cmd: 'pair_peer', key_id: bKeys.sig.key_id, public_key: bKeys.sig.public_key, instance: 'ins_B' });
  if (!paired.ok) throw new Error(`pair_peer failed: ${JSON.stringify(paired)}`);
  const M = await startAuthority(mDir, { owner: 'idn_owner_M', instance: 'ins_M' });
  procs.push(M);
  const L = await startAuthority(lDir, { owner: 'idn_owner_L', instance: 'ins_L' });
  procs.push(L);

  async function syncAll() {
    for (let i = 0; i < 400; i += 1) {
      const r = await A.send({ cmd: 'sync', timeoutMs: 6000 }, { timeoutMs: 12000 });
      if (!r.ok && r.sent === false && r.reason === 'noop') break;
      if (!r.ok) throw new Error(`sync failed: ${JSON.stringify(r)}`);
      if (!r.acked) throw new Error(`sync not acked: ${JSON.stringify(r)}`);
    }
    const p = await B.send({ cmd: 'pull', timeoutMs: 15000 }, { timeoutMs: 20000 });
    if (!p.ok) throw new Error(`pull failed: ${JSON.stringify(p)}`);
    return p;
  }

  async function grantFields() {
    const g = await A.send({ cmd: 'get', kind: 'authorization', id: 'G-work' });
    const st = await A.send({ cmd: 'status' });
    if (!g.ok || !g.record) throw new Error('G-work missing');
    return { grant_epoch: g.record.payload.grant_epoch, auth_epoch: st.status.authEpoch, state: g.record.payload.state, rev: g.record.rev };
  }

  async function proposeB(op) {
    const g = await grantFields();
    const res = await B.send({ cmd: 'propose', op, grant_id: 'G-work', grant_epoch: g.grant_epoch, auth_epoch: g.auth_epoch }, { timeoutMs: 8000 });
    return res.propose ?? res;
  }

  async function commitIdentityConfig(proc, owner, version, change, approvedBy) {
    const cur = await proc.send({ cmd: 'get', kind: 'identity', id: owner });
    const op = {
      op_id: `idcfg-${owner}-v${version}`, kind: 'identity', id: owner, op: 'update', expected_rev: cur.record.rev,
      payload: {
        config_version: version, display_name: `${owner}（合成身份）`,
        ...(change ? { change, approved_by: approvedBy, approval: 'explicit' } : {}),
      },
    };
    const r = await proc.send({ cmd: 'commit', op });
    if (!r.ok) throw new Error(`identity config failed: ${JSON.stringify(r)}`);
    return r.result;
  }

  const sourceSeen = new Map();
  const dedup = new Map();
  function digestOf(text) { return `sha256:${sha256Hex(text)}`; }

  async function importPage({ authority, owner, exportObj, cursor, importBatch }) {
    const page = exportObj.pages[cursor ?? 'cur-0'];
    if (!page) throw new Error(`unknown cursor ${cursor}`);
    const imported = [];
    const skipped = [];
    for (const msg of page.messages) {
      const digest = digestOf(msg.text);
      const dedupKey = `${owner}|${exportObj.platform}|${msg.source_id}|${digest}`;
      if (dedup.has(dedupKey)) { skipped.push(msg.source_id); continue; }
      const srcKey = `${owner}|${exportObj.platform}|${msg.source_id}`;
      const count = (sourceSeen.get(srcKey) ?? 0) + 1;
      sourceSeen.set(srcKey, count);
      const recId = count === 1 ? msg.source_id : `${msg.source_id}~v${count}`;
      const payload = {
        content: { text: msg.text, ...(msg.attachments ? { attachments: msg.attachments.map((a) => ({ name: a.name, status: a.status ?? 'unknown' })) } : {}) },
        actor: { kind: msg.actor === 'p_owner' ? 'user' : 'peer', id: msg.actor },
        event_time: msg.time,
        topic: msg.topic,
        channel: msg.channel,
        source: { platform: exportObj.platform, export_id: exportObj.exportId },
        source_id: msg.source_id,
        source_seq: msg.seq,
        branch: 'main',
        parent: null,
        digest,
        import_batch: importBatch,
      };
      const op = { op_id: `imp-${exportObj.exportId}-${msg.source_id}-${digest.slice(7, 15)}`, kind: 'raw_event', id: recId, op: 'create', payload };
      const r = await authority.send({ cmd: 'commit', op });
      if (!r.ok) throw new Error(`import commit failed ${msg.source_id}: ${JSON.stringify(r)}`);
      dedup.set(dedupKey, recId);
      imported.push({ id: recId, source_id: msg.source_id, text: msg.text, topic: msg.topic });
    }
    return { imported, skipped, nextCursor: page.nextCursor };
  }

  async function collectContext({ proc, owner, capabilities, budgetChars = 1800, sharedSources = [] }) {
    const r = await proc.send({ cmd: 'list' });
    if (!r.ok) return { blocked: r.code, detail: r.detail ?? null };
    return buildContext({ owner, records: r.records, capabilities, budgetChars, sharedSources, allowedTopics: ['jia', 'shared'] });
  }

  // ---------- 0 ----------
  head('0', '身份与入口（独立子进程）');
  await commitIdentityConfig(A, 'idn_owner_Q', 2, '初始配置', 'owner');
  say('Q（身份 idn_owner_Q，权威入口 ins_A）、Q 的工作窗口副本（ins_B）、M（idn_owner_M）、L（idn_owner_L）各自运行在独立 Node 子进程与独立数据目录。');

  // ---------- 1 ----------
  head('1', '来源进入账本：分页导出、去重、同 ID 异文、缺附件占位');
  const p1 = await importPage({ authority: A, owner: 'idn_owner_Q', exportObj: EXPORT_V1, cursor: null, importBatch: 'batch-1' });
  say(`export-v1 第 1 页按时间倒序到达：${p1.imported.map((x) => x.id).join('、')}；页游标=${p1.nextCursor}`);
  say('模拟中断：只保留页游标 cur-1；入口临时上下文清空。');
  const p2 = await importPage({ authority: A, owner: 'idn_owner_Q', exportObj: EXPORT_V1, cursor: p1.nextCursor, importBatch: 'batch-2' });
  say(`按游标续读第 2 页：${p2.imported.map((x) => x.id).join('、')}；页游标=${p2.nextCursor}`);
  const rawRecs = (await A.send({ cmd: 'list', kind: 'raw_event' })).records;
  const causal = [...rawRecs].sort((a, b) => String(a.payload.event_time).localeCompare(String(b.payload.event_time)) || ((a.payload.source_seq ?? 0) - (b.payload.source_seq ?? 0)));
  say(`入库顺序：${rawRecs.map((r) => r.id).join('、')}`);
  say(`按来源时间与顺序的因果序：${causal.map((r) => r.id).join('、')}`);
  const p3 = await importPage({ authority: A, owner: 'idn_owner_Q', exportObj: EXPORT_V1, cursor: null, importBatch: 'batch-3' });
  say(`重复导入第 1 页：新增 ${p3.imported.length} 条，去重跳过 ${p3.skipped.join('、')}`);
  const p4 = await importPage({ authority: A, owner: 'idn_owner_Q', exportObj: EXPORT_V2, cursor: null, importBatch: 'batch-4' });
  say(`另一份快照 export-v2 到达：新增 ${p4.imported.map((x) => x.id).join('、')}（同 ID 不同正文，与 m-1 分别保存）`);
  const m1 = (await A.send({ cmd: 'get', kind: 'raw_event', id: 'm-1' })).record;
  const m1alt = (await A.send({ cmd: 'get', kind: 'raw_event', id: 'm-1~v2' })).record;
  say(`m-1：${m1.payload.content.text} ｜ 摘要 ${m1.payload.digest.slice(0, 15)}… ｜ 来源 export-v1`);
  say(`m-1~v2：${m1alt.payload.content.text} ｜ 摘要 ${m1alt.payload.digest.slice(0, 15)}… ｜ 来源 export-v2`);
  const m4 = (await A.send({ cmd: 'get', kind: 'raw_event', id: 'm-4' })).record;
  say(`附件占位：${m4.payload.content.attachments.map((a) => `${a.name}（${a.status === 'unknown' ? '状态未知' : a.status}）`).join('、')}`);

  // ---------- 1b ----------
  head('1b', 'G-work 授权的完整生命周期与同步');
  const gc1 = await A.send({ cmd: 'commit', op: { op_id: 'op-g-create', kind: 'authorization', id: 'G-work', op: 'create', payload: { grantee: 'ins_B', scope: ['claim', 'task', 'episode'], purpose: '工作窗口代拟记录与任务进度', expires_at: '2026-12-31T00:00:00.000Z', grant_epoch: 1 } } });
  const gc2 = await A.send({ cmd: 'commit', op: { op_id: 'op-g-activate', kind: 'authorization', id: 'G-work', op: 'state', state: 'active', expected_rev: gc1.result.rev } });
  const gc3 = await A.send({ cmd: 'sign_grant', grant_id: 'G-work', op_id: 'op-g-sign' });
  if (!gc1.ok || !gc2.ok || !gc3.ok) throw new Error(`grant setup failed: ${JSON.stringify([gc1, gc2, gc3])}`);
  await syncAll();
  const gInfo = await grantFields();
  const gv = await A.send({ cmd: 'verify_grant', grant_id: 'G-work' });
  say(`授权 G-work：pending→active→签名；state=${gInfo.state}，grant_epoch=${gInfo.grant_epoch}，auth_epoch=${gInfo.auth_epoch}，验签${gv.ok ? '通过' : '失败'}`);

  // ---------- 1c ----------
  head('1c', '两个窗口分别推断；用户只确认「仅这一次」');
  const cWeekly = await A.send({ cmd: 'commit', op: { op_id: 'op-claim-weekly', kind: 'claim', id: 'c-weekly', op: 'create', payload: { subject: '样稿交付', predicate: '交付频率', object: '每周五交', statement: '样稿每周五交', topic: 'jia', epistemic: 'model_inference', origin_instance: 'ins_A', evidence: ['m-1', 'm-3'] } } });
  if (!cWeekly.ok) throw new Error(JSON.stringify(cWeekly));
  say('聊天窗口（ins_A）推断：c-weekly「样稿每周五交」（model_inference）');
  const cOnce = await proposeB({ op_id: 'op-claim-once', kind: 'claim', id: 'c-once', op: 'create', payload: { subject: '样稿交付', predicate: '交付频率', object: '仅这一次，周五交', statement: '仅这一次，周五交', topic: 'jia', epistemic: 'model_inference', origin_instance: 'ins_B', evidence: ['m-1', 'm-3'] } });
  if (!cOnce.ok) throw new Error(`c-once failed: ${JSON.stringify(cOnce)}`);
  const cConfirmed = await proposeB({ op_id: 'op-claim-confirm', kind: 'claim', id: 'c-confirmed-once', op: 'create', payload: { subject: '样稿交付', predicate: '用户确认', object: '本次仅一次，周五交', statement: '本次样稿仅一次，周五交', topic: 'jia', epistemic: 'user_confirmed', evidence: ['m-1', 'm-3'] } });
  if (!cConfirmed.ok) throw new Error(`c-confirmed failed: ${JSON.stringify(cConfirmed)}`);
  const cOnceSup = await proposeB({ op_id: 'op-claim-once-superseded', kind: 'claim', id: 'c-once', op: 'state', state: 'superseded', expected_rev: 1 });
  const cWeeklyDisp = await proposeB({ op_id: 'op-claim-weekly-disputed', kind: 'claim', id: 'c-weekly', op: 'state', state: 'disputed', expected_rev: 1 });
  if (!cOnceSup.ok || !cWeeklyDisp.ok) throw new Error(`claim transitions failed: ${JSON.stringify([cOnceSup, cWeeklyDisp])}`);
  await syncAll();
  say('用户只确认「仅这一次」：c-confirmed-once=active（user_confirmed）；c-once=superseded；c-weekly=disputed（仍未确认，不当作事实）。');
  const ctxA1 = await collectContext({ proc: A, owner: 'idn_owner_Q', capabilities: ['context', 'read'], budgetChars: 1800 });
  say('聊天窗口当前上下文：');
  say(ctxA1.text);
  say(`模板回答：${templateAnswer(ctxA1, { question: 'agreement', capabilities: ['context', 'read'] })}`);

  // ---------- 2 ----------
  head('2', '新消息纠正：改到周四，仅这一次');
  const p5 = await importPage({ authority: A, owner: 'idn_owner_Q', exportObj: EXPORT_V1_NEW, cursor: null, importBatch: 'batch-5' });
  say(`增量导出到达：${p5.imported.map((x) => x.id).join('、')}（原消息 m-1、m-3 保留，另存新来源）`);
  const corr = await proposeB({ op_id: 'op-claim-corrected', kind: 'claim', id: 'c-corrected', op: 'create', payload: { subject: '样稿交付', predicate: '交付时间', object: '本次改到周四交（仅这一次）', statement: '本次改到周四交（仅这一次）', topic: 'jia', epistemic: 'user_correction', evidence: ['m-7'], reason: '印厂提前截稿', supersedes: 'c-confirmed-once' } });
  if (!corr.ok) throw new Error(`c-corrected failed: ${JSON.stringify(corr)}`);
  const confSup = await proposeB({ op_id: 'op-claim-confirmed-superseded', kind: 'claim', id: 'c-confirmed-once', op: 'state', state: 'superseded', expected_rev: 1 });
  if (!confSup.ok) throw new Error(`c-confirmed superseded failed: ${JSON.stringify(confSup)}`);
  const epi = await proposeB({ op_id: 'op-ep-1', kind: 'episode', id: 'ep-1', op: 'create', payload: { summary: '样稿约定：先定周五交，因印厂提前截稿改为周四，仅这一次', events: ['m-1', 'm-3', 'm-7'], topic: 'jia', state: 'active' } });
  if (!epi.ok) throw new Error(`ep-1 failed: ${JSON.stringify(epi)}`);
  await syncAll();
  const ctxB2 = await collectContext({ proc: B, owner: 'idn_owner_Q', capabilities: ['context', 'read', 'propose', 'tool:proofread'], budgetChars: 1800 });
  say('另一窗口（工作窗口 B）的新上下文：');
  say(ctxB2.text);
  say(`工作窗口模板回答：${templateAnswer(ctxB2, { question: 'agreement', capabilities: ['context', 'read', 'propose', 'tool:proofread'] })}`);

  // ---------- 3 ----------
  head('3', '工作窗口接任务、重放与回传（幂等）');
  const t1 = await proposeB({ op_id: 'op-task-create', kind: 'task', id: 't-proof', op: 'create', payload: { goal: '完成样稿校对并回传', topic: 'jia', created_by: 'ins_B', completed: [], pending: ['一校', '二校', '终校'] } });
  if (!t1.ok) throw new Error(`task create failed: ${JSON.stringify(t1)}`);
  const t2 = await proposeB({ op_id: 'op-task-lease', kind: 'task', id: 't-proof', op: 'state', state: 'leased', expected_rev: 1 });
  const t3 = await proposeB({ op_id: 'op-task-run', kind: 'task', id: 't-proof', op: 'state', state: 'running', expected_rev: 2 });
  if (!t2.ok || !t3.ok) throw new Error(`task states failed: ${JSON.stringify([t2, t3])}`);
  const prog1 = await proposeB({ op_id: 'op-progress-1', kind: 'task', id: 't-proof', op: 'update', expected_rev: 3, payload: { completed: ['一校'], pending: ['二校', '终校'] } });
  if (!prog1.ok) throw new Error(`progress failed: ${JSON.stringify(prog1)}`);
  await syncAll();
  say('工作窗口切到空上下文实例：重启 ins_B 进程，从持久化数据重建上下文。');
  await B.stop();
  B = await startReplica(qbDir, A.port, { instance: 'ins_B' });
  procs.push(B);
  await sleep(150);
  const pullRestart = await B.send({ cmd: 'pull', timeoutMs: 15000 }, { timeoutMs: 20000 });
  if (!pullRestart.ok) throw new Error(`pull after restart failed: ${JSON.stringify(pullRestart)}`);
  const ctxB3 = await collectContext({ proc: B, owner: 'idn_owner_Q', capabilities: ['context', 'read', 'propose', 'tool:proofread'], budgetChars: 1800 });
  say('重启后的工作入口上下文（任务部分）：');
  say(ctxB3.text.split('\n').filter((l) => l.includes('【任务与待办】') || l.includes('[t-proof]')).join('\n'));
  const replay = await proposeB({ op_id: 'op-progress-1', kind: 'task', id: 't-proof', op: 'update', expected_rev: 3, payload: { completed: ['一校'], pending: ['二校', '终校'] } });
  say(`重复投递同一操作 op-progress-1：duplicate=${replay.result?.duplicate === true}`);
  const t4 = await proposeB({ op_id: 'op-task-submit', kind: 'task', id: 't-proof', op: 'state', state: 'submitted', expected_rev: 4 });
  const prog2 = await proposeB({ op_id: 'op-progress-2', kind: 'task', id: 't-proof', op: 'update', expected_rev: 5, payload: { completed: ['一校', '二校'], pending: [] } });
  const t5 = await proposeB({ op_id: 'op-task-accept', kind: 'task', id: 't-proof', op: 'state', state: 'accepted', expected_rev: 6 });
  if (!t4.ok || !prog2.ok || !t5.ok) throw new Error(`finish failed: ${JSON.stringify([t4, prog2, t5])}`);
  const acceptReplay = await proposeB({ op_id: 'op-task-accept', kind: 'task', id: 't-proof', op: 'state', state: 'accepted', expected_rev: 6 });
  await syncAll();
  const taskRecs = (await A.send({ cmd: 'list', kind: 'task' })).records;
  const tr = taskRecs[0];
  say(`任务最终：状态 ${tr.payload.state}；已完成 ${tr.payload.completed.join('、')}；未完成 ${tr.payload.pending.length ? tr.payload.pending.join('、') : '无'}；任务记录 ${taskRecs.length} 条；重复接受操作 duplicate=${acceptReplay.result?.duplicate === true}`);
  const ctxA3 = await collectContext({ proc: A, owner: 'idn_owner_Q', capabilities: ['context', 'read'], budgetChars: 1800 });
  say(`能力较少的聊天入口回答任务进度：${templateAnswer(ctxA3, { question: 'progress', capabilities: ['context', 'read'] })}`);
  await commitIdentityConfig(A, 'idn_owner_Q', 3, '补充称呼与工作窗口说明', 'owner');
  await syncAll();
  const ctxB3b = await collectContext({ proc: B, owner: 'idn_owner_Q', capabilities: ['context', 'read', 'propose', 'tool:proofread'], budgetChars: 1800 });
  say(`身份配置变更留痕（显式批准）：${ctxB3b.data.identity.owner} v${ctxB3b.data.identity.configVersion}，${ctxB3b.data.identity.change}，批准人=${ctxB3b.data.identity.approvedBy}`);
  say(`工作入口回答任务进度：${templateAnswer(ctxB3b, { question: 'progress', capabilities: ['context', 'read', 'propose', 'tool:proofread'] })}`);

  // ---------- 4 ----------
  head('4', '撤回约定及关联来源，保留独立事件 F；恢复旧副本并验证追平前后');
  const oldDir = path.join(base, 'q-work-window-old');
  fs.cpSync(qbDir, oldDir, { recursive: true });
  say('备份已追平的旧副本目录（含旧约定、纠正与摘要）。');
  const toRetract = [
    { kind: 'claim', id: 'c-weekly' }, { kind: 'claim', id: 'c-once' }, { kind: 'claim', id: 'c-confirmed-once' }, { kind: 'claim', id: 'c-corrected' },
    { kind: 'episode', id: 'ep-1' },
    { kind: 'raw_event', id: 'm-1' }, { kind: 'raw_event', id: 'm-1~v2' }, { kind: 'raw_event', id: 'm-3' }, { kind: 'raw_event', id: 'm-4' }, { kind: 'raw_event', id: 'm-7' },
  ];
  let rt = 0;
  for (const t of toRetract) {
    rt += 1;
    const r = await A.send({ cmd: 'commit', op: { op_id: `op-retract-${rt}`, kind: 'retraction', id: `rt-${rt}`, op: 'retract', target: t, mode: 'seal' } });
    if (!r.ok) throw new Error(`retract failed ${JSON.stringify(t)}: ${JSON.stringify(r)}`);
  }
  say(`撤回意图已持久提交：${toRetract.length} 条（约定、摘要、关联来源），保留独立事件 m-6（F）、问题消息 m-2。`);
  await syncAll();
  const ctxA4 = await collectContext({ proc: A, owner: 'idn_owner_Q', capabilities: ['context', 'read'], budgetChars: 1800 });
  say('权威入口追平后上下文（约定已撤回，原文隐藏，F 仍在）：');
  say(ctxA4.text);
  say(`模板回答：${templateAnswer(ctxA4, { question: 'agreement', capabilities: ['context', 'read'] })}；F 可读=${ctxA4.data.sources.some((s) => s.id === 'm-6' && s.readable && s.text.includes('图书馆'))}；旧约定文本已消失=${!ctxA4.text.includes('周四交') && !ctxA4.text.includes('印厂')}；私有话题乙未带入=${templateAnswer(ctxA4, { question: 'yi-private', capabilities: ['context', 'read'] })}`);

  const gNow = await grantFields();
  const grev = await A.send({ cmd: 'commit', op: { op_id: 'op-g-revoke', kind: 'authorization', id: 'G-work', op: 'state', state: 'revoked', expected_rev: gNow.rev } });
  if (!grev.ok) throw new Error(`revoke failed: ${JSON.stringify(grev)}`);
  await syncAll();
  const bStatus = (await B.send({ cmd: 'status' })).status;
  say(`撤销 G-work：grant_epoch=${gNow.grant_epoch}→${bStatus ? (await grantFields()).grant_epoch : '?'}，owner auth_epoch=1，当前副本已同步到 auth_epoch=${bStatus.authEpoch}`);

  oldB = await startReplica(oldDir, A.port, { instance: 'ins_B' });
  await sleep(150);
  const preRead = await oldB.send({ cmd: 'read', kind: 'claim', id: 'c-corrected' });
  const preList = await oldB.send({ cmd: 'list' });
  const ctxPre = preList.ok ? buildContext({ owner: 'idn_owner_Q', records: preList.records, capabilities: ['context', 'read'], allowedTopics: ['jia', 'shared'] }) : null;
  say(`旧副本追平前：read c-corrected → ok=${preRead.ok} code=${preRead.code ?? '-'} detail=${preRead.detail ?? '-'}；list → ok=${preList.ok} code=${preList.code ?? '-'}；上下文字符数=${ctxPre ? ctxPre.text.length : 0}（读取被暂停）`);
  const oldPull = await oldB.send({ cmd: 'pull', timeoutMs: 15000 }, { timeoutMs: 20000 });
  if (!oldPull.ok) throw new Error(`old replica pull failed: ${JSON.stringify(oldPull)}`);
  const postRead = await oldB.send({ cmd: 'read', kind: 'claim', id: 'c-corrected' });
  const ctxOldAfter = await collectContext({ proc: oldB, owner: 'idn_owner_Q', capabilities: ['context', 'read'], budgetChars: 1800 });
  say(`旧副本追平后：pull ok=${oldPull.ok} caughtUp=${oldPull.caughtUp === true}；read c-corrected → ok=${postRead.ok} code=${postRead.code}`);
  say('旧副本追平后的上下文：');
  say(ctxOldAfter.text);
  say(`追平后旧约定文本已消失=${!ctxOldAfter.text.includes('周四交') && !ctxOldAfter.text.includes('印厂')}；F 正常=${ctxOldAfter.data.sources.some((s) => s.id === 'm-6' && s.readable)}`);

  // ---------- 5 ----------
  head('5', 'M、L 与 Q 的同编号隔离与可撤销单条共享授权');
  async function commitRaw(proc, owner, msg) {
    const payload = {
      content: { text: msg.text }, actor: { kind: 'user', id: `p_${owner}` }, event_time: '2026-12-15T09:00:00+08:00',
      topic: msg.topic ?? 'shared', source: { platform: 'chat-export', export_id: 'identity-fixture' },
      source_id: msg.id, source_seq: 0, digest: digestOf(msg.text),
    };
    const r = await proc.send({ cmd: 'commit', op: { op_id: `raw-${owner}-${msg.id}`, kind: 'raw_event', id: msg.id, op: 'create', payload } });
    if (!r.ok) throw new Error(`raw fixture failed: ${JSON.stringify(r)}`);
  }
  for (const m of IDENTITY_FIXTURES.M.messages) await commitRaw(M, 'idn_owner_M', m);
  for (const m of IDENTITY_FIXTURES.L.messages) await commitRaw(L, 'idn_owner_L', m);
  const shared = new SharedRetrieval({ stores: { idn_owner_Q: A, idn_owner_M: M, idn_owner_L: L } });
  const fmt = (res) => res.map((x) => `${x.owner}/${x.kind}:${x.id}${x.via === 'grant' ? `（授权 ${x.grant_id}）` : ''}${x.record?.readable === false ? '[不可读]' : ''}`).join('、') || '无';
  say(`授权前 Q 检索本地编号 m-2：${fmt(await shared.retrieve('idn_owner_Q', 'raw_event', 'm-2'))}`);
  say(`授权前 M 检索本地编号 m-1：${fmt(await shared.retrieve('idn_owner_M', 'raw_event', 'm-1'))}`);
  say(`授权前 L 检索本地编号 m-2：${fmt(await shared.retrieve('idn_owner_L', 'raw_event', 'm-2'))}`);
  const mg1 = await M.send({ cmd: 'commit', op: { op_id: 'op-m-grant-create', kind: 'authorization', id: 'G-share-M2', op: 'create', payload: { grantee: 'idn_owner_Q', scope: ['raw_event:m-2'], purpose: '共享项目事件只读', expires_at: '2026-12-31T00:00:00.000Z', grant_epoch: 1 } } });
  const mg2 = await M.send({ cmd: 'commit', op: { op_id: 'op-m-grant-active', kind: 'authorization', id: 'G-share-M2', op: 'state', state: 'active', expected_rev: mg1.result.rev } });
  const mg3 = await M.send({ cmd: 'sign_grant', grant_id: 'G-share-M2', op_id: 'op-m-grant-sign' });
  const mgv = await M.send({ cmd: 'verify_grant', grant_id: 'G-share-M2' });
  if (!mg1.ok || !mg2.ok || !mg3.ok || !mgv.ok) throw new Error(`M grant failed: ${JSON.stringify([mg1, mg2, mg3, mgv])}`);
  say('M 把一条独立共享项目事件（M 的 raw_event:m-2）只读授权给 Q（idn_owner_Q），pending→active→签名→验签通过。');
  const qm2Grant = await shared.retrieve('idn_owner_Q', 'raw_event', 'm-2');
  say(`授权有效期内 Q 检索 m-2：${fmt(qm2Grant)}`);
  await shared.retrieve('idn_owner_Q', 'raw_event', 'm-2');
  say(`授权有效期内 Q 检索 m-1（不在范围）：${fmt(await shared.retrieve('idn_owner_Q', 'raw_event', 'm-1'))}`);
  say(`授权有效期内 L 检索 m-2：${fmt(await shared.retrieve('idn_owner_L', 'raw_event', 'm-2'))}`);
  say(`授权有效期内 M 检索 m-2：${fmt(await shared.retrieve('idn_owner_M', 'raw_event', 'm-2'))}`);
  const sharedOnly = qm2Grant.filter((x) => x.via === 'grant').map((x) => ({ owner: x.owner, kind: x.kind, id: x.id, record: x.record }));
  const ctxQ5 = await collectContext({ proc: A, owner: 'idn_owner_Q', capabilities: ['context', 'read'], budgetChars: 1800, sharedSources: sharedOnly });
  say(`授权有效期内 Q 模板回答：${templateAnswer(ctxQ5, { question: 'shared', capabilities: ['context', 'read'] })}`);
  const mNow = (await M.send({ cmd: 'get', kind: 'authorization', id: 'G-share-M2' })).record;
  const mRevoke = await M.send({ cmd: 'commit', op: { op_id: 'op-m-grant-revoke', kind: 'authorization', id: 'G-share-M2', op: 'state', state: 'revoked', expected_rev: mNow.rev } });
  if (!mRevoke.ok) throw new Error(`M revoke failed: ${JSON.stringify(mRevoke)}`);
  const qm2After = await shared.retrieve('idn_owner_Q', 'raw_event', 'm-2');
  say(`撤销共享授权后 Q 检索 m-2（缓存令牌变化自动失效）：${fmt(qm2After)}`);
  await shared.retrieve('idn_owner_Q', 'raw_event', 'm-2');
  const ctxQ5b = await collectContext({ proc: A, owner: 'idn_owner_Q', capabilities: ['context', 'read'], budgetChars: 1800, sharedSources: [] });
  say(`撤销后 Q 模板回答：${templateAnswer(ctxQ5b, { question: 'shared', capabilities: ['context', 'read'] })}`);
  say(`撤销后 M 仍能读自己的 m-2：${(await M.send({ cmd: 'get', kind: 'raw_event', id: 'm-2' })).readable === true}；L 检索 m-2：${fmt(await shared.retrieve('idn_owner_L', 'raw_event', 'm-2'))}`);
  say(`检索缓存：命中 ${shared.hits} 次，未命中 ${shared.misses} 次`);

  // ---------- 收尾 ----------
  head('边界', '范围与限制');
  say('以上全部在本地回环、独立子进程、合成夹具和一次性测试凭据上运行；未接入生产项目，未改动角色资料、长期记忆、原始聊天档案或生产配置。');
  say('确定性模板只核对“给模型的上下文里有什么”，不宣称真实模型理解、主观体验连续或原生客户端同步。');
  say('演示层的 SharedRetrieval 直接读取 Authority 记录做权限判定，不经过 g3 的 A→B 批次传输；G3 传输/撤回/授权持久化的行为由 test/ 中各测试证明。');
} finally {
  try { if (oldB) await oldB.stop(); } catch { /* ignore */ }
  for (const p of procs) { try { await p.stop(); } catch { /* ignore */ } }
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}

fs.writeFileSync(path.join(here, 'demo-output.txt'), `${outLines.join('\n')}\n`, 'utf8');
