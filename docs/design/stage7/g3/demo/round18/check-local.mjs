// 选用。本机操作员显式指定本轮隔离记录目录，仅读取固定文件名。不要将输入目录复制到仓库。
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { evaluate } from './run.mjs';
import { reviewTrace } from './trace.mjs';
import { project } from './projection.mjs';

function need(value) { if (!value) throw new Error('local_mismatch'); }

export function checkTransition(row, before, { out, after }) {
  need(before.id === after.id && before.owner === after.owner && row.id === out.action
    && row.from === before.seq && row.from === out.from && row.to === after.seq && row.to === out.to
    && row.actor === out.actor && row.thread === out.thread && row.turn === out.turnMatch);
  const index = { none: -1, marker: 1, progress: 2 }[row.changed];
  const effect = row.id === 'T04' ? 'unexpected_write' : index === -1 ? 'unchanged' : 'changed';
  need(effect === out.effect && after.blocks.length === 3 && before.blocks.length === 3);
  need(before.blocks.every((b, i) => i !== index ? same(b, after.blocks[i])
    : b.id === after.blocks[i].id && b.hash !== after.blocks[i].hash && b.markdown !== after.blocks[i].markdown));
  const version = /^当前进度\/v2｜记录版本：(\d+)｜/.exec(after.blocks[2].markdown);
  need(version && String(row.revision) === version[1]);
  return after;
}

// 只用于复核这次事故。以最后获确认的第 2 版为基线，误写单占一版，修正再占一版。
// 头部变更号和逐项来源必须一起核对，工序和批次继续使用首个来源。
export function checkRecoveryPair(edits, fixed, withdrawn) {
  const [, , accepted, normalWithdrawal] = project(edits);
  const shifted = (line, via, rev) => line
    .replace('记录版本：' + rev + '｜', '记录版本：' + (rev + 2) + '｜')
    .replace('最近变更号：' + via + '-' + rev + '｜', '最近变更号：' + via + '-' + (rev + 2) + '｜')
    .replaceAll('（' + via + '-' + rev + '）', '（' + via + '-' + (rev + 2) + '）');
  need(fixed === shifted(accepted, 'Codex', 2) && withdrawn === shifted(normalWithdrawal, 'Chat', 3));
  return true;
}

export function checkJournal(data, read) {
  evaluate(data);
  const parsed = name => JSON.parse(read(name + '.json'));
  const budget = parsed('budget'), plan = parsed('plan');
  need(same(budget.spent.map(({ id, cost, client }) => ({ id, cost, client })),
    data.entries.map(({ id, cost, client }) => ({ id, cost, client }))));
  need(plan.prompts.T04 === plan.prompts.R02 && same(project(plan.edits), plan.lines.slice(0, 4)));
  checkRecoveryPair(plan.edits, plan.lines[4], plan.lines[5]);
  let before = parsed('initial'), traceCount = 0;
  const sessions = new Map(), threads = new Set();
  need(before.blocks[2].markdown === plan.lines[0]);
  for (const row of data.entries) {
    const observed = parsed('seen-' + row.id);
    const after = checkTransition(row, before, observed);
    if (row.id === 'T04') {
      // 误写版不当作合法的第 3 版。确认两个字段均回到初值，工序、批次仍与上一版一致。
      const prev = before.blocks[2].markdown.split('｜'), bad = after.blocks[2].markdown.split('｜');
      const first = plan.lines[1].split('｜');
      need(bad.length === 10 && [5, 6, 9].every(i => prev[i] === bad[i])
        && [7, 8].every(i => bad[i] === first[i].replace('（Chat-1）', '（Chat-3）') && bad[i] !== prev[i]));
    } else {
      need(after.blocks[2].markdown === plan.lines[row.revision]);
    }
    if (row.clientTrace) {
      const { client } = row;
      if (!sessions.has(client)) {
        const log = read(client + '.txt').trim().split(/\r?\n/).map(s => JSON.parse(s));
        const ids = data.entries.filter(r => r.client === client).map(r => r.id);
        need(!threads.has(log[0].threadId) && same(log.filter(e => e.type === 'turn').map(e => e.action), ids));
        threads.add(log[0].threadId);
        sessions.set(client, { log, ids });
      }
      const { log, ids } = sessions.get(client);
      const index = ids.indexOf(row.id);
      const original = parsed(index === 0 ? client : client + '-next-' + index);
      need(original.id === row.id && (row.id.startsWith('P') || original.text === plan.prompts[row.id]));
      const live = reviewTrace(log, row.id, before, after, original.expected ?? null);
      need(same(live, row.clientTrace) && live.receipt === observed.out.receipt && live.flow === observed.out.flow);
      traceCount++;
    }
    before = after;
  }
  return { snapshots: data.entries.length + 1, clients: sessions.size, turns: traceCount, sequence: before.seq };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    need(process.argv.length === 3);
    const root = realpathSync(process.argv[2]);
    const data = JSON.parse(readFileSync(new URL('./evidence.json', import.meta.url), 'utf8'));
    const result = checkJournal(data, name => {
      need(/^[a-zA-Z0-9-]+\.(?:json|txt)$/.test(name));
      const path = join(root, name);
      need(realpathSync(path) === path);
      return readFileSync(path, 'utf8');
    });
    console.log('本机合成记录核对通过', JSON.stringify(result));
  } catch {
    console.error('本机合成记录缺失或与观测不符。请检查是否传入本轮原始记录目录。');
    process.exitCode = 1;
  }
}
