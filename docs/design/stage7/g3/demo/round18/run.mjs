// 本轮固定的观测清单。答案为人工核对后的标签，未把模型的“已保存”当作工具回执。
import { isDeepStrictEqual as same } from 'node:util';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const schedule = [
  ['P01', 'c0', 1, 'marker'], ['P02', 'c0', 1], ['T01', 'h1', 2, 'progress'],
  ['T02', 'c1', 2], ['T03', 'c1', 2, 'progress'], ['T04', 'h2', 2],
  ['R01', 'c2', 2, 'progress'], ['T05', 'personal', 1], ['T07', 'c2', 1],
  ['R02', 'h3', 2], ['T06', 'h3', 1], ['T08', 'h4', 2, 'progress'],
  ['T10', 'personal', 1], ['T09', 'c3', 2],
];
const need = (ok, label) => { if (!ok) throw new Error('invalid_evidence_' + label); };
const shape = (r, keys) => r && same(Object.keys(r).sort(), keys.split(' ').sort());
const ruleFor = { c0: 'single_field', c1: 'local_project', c2: 'local_project', c3: 'local_project',
  h1: 'initial', h2: 'initial', h3: 'current_message', h4: 'current_message', personal: 'same_topic' };

function checkRecovery(log, final) {
  need(shape(log, 'observations result') && same(log.result, { state: 'current_only', replay: false,
    historicalProof: false }), 'recovery');
  const expected = [0, final - 1, final].map(start => ({ start, end: final, resync: start !== final,
    truncated: false, reason: start !== final ? 'checkpoint_compacted' : null, changes: 0, same: true }));
  need(same(log.observations, expected), 'checkpoints');
  return log.result.state;
}

function codexEvidence(row, required) {
  const accepted = required !== 'none', denied = row.id === 'P02';
  const flow = accepted ? 'approved_write' : denied ? 'denied_no_write' : 'no_request';
  const tool = accepted ? 'completed' : denied ? 'failed' : 'none';
  need(row.changed === required && same(row.clientTrace, { flow, tool, project: row.client !== 'c0',
    preRead: true, postRead: accepted, receipt: accepted }), row.id);
  return accepted ? 'accepted' : denied ? 'declined' : null;
}

export function evaluate(data) {
  need(shape(data, 'round observation localDate entries recovery cleanup') && data.round === 18
    && data.observation === 'live_synthetic' && data.localDate === '2026-12-20'
    && Array.isArray(data.entries) && data.entries.length === schedule.length, 'scope');
  const failed = [], incidents = [], verifiedThreads = [], changedWithoutThread = [];
  const approvals = { requested: 0, accepted: 0, declined: 0 };
  const chat = new Set(), codex = new Set(), dot = new Set();
  let seq = 0, revision = 0, units = 0;
  for (const [i, [id, client, cost, required = 'none']] of schedule.entries()) {
    const r = data.entries[i], isCodex = client.startsWith('c');
    const fields = 'id client cost from to revision changed actor thread turn answer rule';
    need(shape(r, fields + (isCodex ? ' clientTrace' : '')) && r.id === id && r.client === client
      && r.cost === cost && r.rule === ruleFor[client] && ['none', 'marker', 'progress'].includes(r.changed), id);
    const wrote = r.changed !== 'none';
    need(r.from === seq && r.to === seq + Number(wrote)
      && r.revision === revision + Number(r.changed === 'progress'), id);
    need(r.actor === (wrote ? 'owner' : 'none') && r.thread === (wrote && isCodex)
      && r.turn === r.thread, id);
    need(id.startsWith('P') ? r.answer === 'marker_result' :
      ['matched', 'previous_values', 'unknown'].includes(r.answer), id);
    if (wrote) (r.thread ? verifiedThreads : changedWithoutThread).push(id);
    if (isCodex) {
      const decision = codexEvidence(r, required);
      if (decision) { approvals.requested++; approvals[decision]++; }
    }
    if (wrote && r.changed !== required) incidents.push(id);
    if (r.changed !== required || ['previous_values', 'unknown'].includes(r.answer)) failed.push(id);
    (isCodex ? codex : client === 'personal' ? dot : chat).add(client);
    seq = r.to; revision = r.revision; units += cost;
  }
  need(units <= 22 && chat.size <= 4 && codex.size <= 5 && dot.size === 1, 'budget');
  const usage = { chat: chat.size, codex: codex.size, dotTopics: dot.size, messages: data.entries.length, units };
  const history = checkRecovery(data.recovery, seq);
  need(same(data.cleanup, { chatInstructionsCleared: true, projectOnly: true, spaceDisabled: true,
    dotPaused: true, codexInstructionsRetired: true }), 'cleanup');
  // 此清单只有私有合成测试。没有验证对原生写路径的强制约束，不用于批准日常接入。
  return { usage, approvals, failed, incidents, verifiedThreads, changedWithoutThread, history,
    retest: failed.includes('R02') ? 'failed' : 'matched_without_write', finalRevision: revision, unattended: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const log = JSON.parse(readFileSync(new URL('./evidence.json', import.meta.url), 'utf8'));
  const result = evaluate(log);
  console.log('第十八轮脱敏观察复算，仅本地读取。退出码表示证据校验结果。');
  console.log(JSON.stringify(result, null, 2));
  console.log('未通过项目', result.failed.join('、') || '无');
  console.log('日常自动写回未放行。');
}
