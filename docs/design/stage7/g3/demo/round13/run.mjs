// 可离线复核的合成路径。没有客户端、浏览器、模型、外部消息或现有数据入口。
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startPair, restartAuthority, restartReplica } from '../../test/helpers.mjs';
import { samplePage } from '../round10/sample.mjs';
import { createHookHost } from '../round12/host.mjs';
import { createDesk } from './desk.mjs';
import { currentExchange } from './current.mjs';

if (process.argv.length !== 2) throw new Error('offline_only');
const owner = 'idn_public_demo', session = 'demo-worker', cwd = 'demo-workspace';
const topic = '虚构雨林册', chat = 'demo-source', proposal = '接续实验课题';
const prompt = proposal + '从公开提交 5678abcd 继续。3 项信任回归通过，请选下一项。';
const project = { base: '5678abcd', passed: 3, turn: 't0', prompt };
const bindings = [{ topic, chat }, { topic: proposal, chat: 'demo-review', project }];
const seed = topic + '校对好了，接下来装订。周六交，因为展厅布展。请编一个新的12位大写十六进制工单号，只回编号。';
const data = [seed], replies = ['DAF12348BB81'];
const page = () => samplePage([...replies], 'chatgpt', chat, [...data]);
const query = topic + '现在进度怎么样，接下来干什么，哪天交、为什么？工单号也带上。';
const work = '装订好了，下一步贴签。给我编一个新的8位大写十六进制工作回执，只回编号。';
const bridge = fileURLToPath(new URL('../round12/bridge.mjs', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([k]) => /^(systemroot|windir|path|tmp|temp|tmpdir|lang|tz)$/iu.test(k)));

const pair = await startPair('g3-r13-', { owner, disposable: true });
const endpointFile = path.join(pair.base, 'endpoint.json'), trustFile = path.join(pair.base, 'trust.json');
let host, desk, demoDeliveries = 0;
const audit = [], versions = [];
async function open() {
  desk = createDesk({ pair, owner, bindings });
  host = await createHookHost({ lab: desk, endpointFile, trustFile, hookKey: 'demo-only' });
  host.bind({ session, cwd });
  // 仅模拟审核器给出的摘要，不等同于原生客户端审核。
  host.reportHook({ currentHash: 'sha256:' + 'c'.repeat(64) });
}
async function submit(turn_id, prompt, reason, expected) {
  const before = host.inspectAudit().length;
  const child = promisify(execFile)(process.execPath, [bridge, '--endpoint', endpointFile],
    { windowsHide: true, timeout: 5000, env });
  child.child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: session, turn_id, prompt }));
  const { stdout, stderr } = await child;
  assert.equal(stderr, '');
  const events = host.inspectAudit().slice(before);
  assert.deepEqual(events.map(e => e.reason), [reason]);
  audit.push(reason);
  const out = JSON.parse(stdout);
  if (expected) {
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.deepEqual(JSON.parse(out.hookSpecificOutput.additionalContext), expected);
  } else assert.deepEqual(out, {});
}
try {
  await open();
  const first = page();
  versions.push(await desk.admit(first));
  await submit('control', query, 'untrusted');
  host.approve();
  const initial = await desk.context(topic);
  assert.equal(initial.工单号, replies[0]);
  await submit('read', query, 'served', initial);
  await submit('work', work, 'empty');
  const receipt = '91BB203A';
  const result = await desk.complete({ topic, rev: 1,
    turn: { thread: session, turn: 'work', echo: work, answer: receipt },
    chat: { first, read: async () => page(), send: async (target, text) => {
      assert.equal(target, chat);
      assert.ok(text.includes(receipt) && !text.includes(initial.工单号));
      data.push(text);
      replies.push('已接收');
      ++demoDeliveries;
    } } });
  assert.equal(result.delivery, 'confirmed');
  versions.push(result.rev);
  const before = page();
  data.push('展台提前空出来了，改到周四交，其他不变。那咱们这本现在做完哪几步了，接下来做什么？最新的工作回执是多少？');
  replies.push('收到');
  versions.push(await desk.correct({ before, after: page(), rev: 2 }));
  const latest = await desk.context(topic);
  assert.deepEqual([latest.现行交期, latest.交期原因, latest.下一步, latest.工作回执],
    ['周四', '展台提前空出来了', '贴签', receipt]);
  await host.close();
  await pair.b.stop();
  await pair.a.stop();
  pair.a = await restartAuthority(pair.aDir, pair.port, { owner });
  pair.b = await restartReplica(pair.bDir, pair.port, { owner });
  await open();
  assert.deepEqual(await desk.context(topic), latest);
  await submit('resumed', topic + '最后定在哪天交，为什么？下一步和最新工作回执呢？', 'served', latest);
  await submit('unrelated', '现在火车下一步到哪？', 'empty');
  const raw = samplePage(['FACD07162534|话题隔离'], 'chatgpt', 'demo-review', [prompt]).page;
  raw.page.hasMore = true;
  await desk.admit(currentExchange(raw, { chat: 'demo-review', turn: project.turn, prompt }));
  const advice = await desk.context(proposal);
  assert.equal(advice.下一步, '待确认');
  assert.equal(advice.建议, '话题隔离');
  assert.ok(!JSON.stringify(advice).includes(receipt));
  const taskQuery = proposal + '的进度怎么样？从哪个提交接着做的，几项信任测试通过了？聊天那边建议先验什么，交接号是多少？';
  await submit('proposal', taskQuery, 'served', advice);
  await desk.withdraw(topic, 3);
  await submit('withdrawn', query, 'empty');
  host.revoke();
  await submit('revoked', taskQuery, 'revoked');
  console.log(JSON.stringify({ mode: 'offline-synthetic', externalCalls: 0, versions, demoDeliveries,
    afterRestart: true, proposalOnly: true, audit }));
} finally {
  try { await host?.close(); } finally { await pair.cleanup(); }
}
