// 固定的一次历史观察。公开件可检查顺序、预算、发布归属与结论；原始证据另由 check-local 核对。
import { isDeepStrictEqual as same } from 'node:util';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const order = 'C1 P1 K1 K4 K5 K6 K2 P2 C2 C3 D1 P3 D2 K3'.split(' ');
const sources = ['C1', 'K2', 'C3'];
const startup = new Set(['K1', 'K4', 'K5']);
function need(ok, label) { if (!ok) throw new Error('invalid_observation_' + label); }
const shape = (row, fields) => row && same(Object.keys(row).sort(), fields.split(' ').sort());

export function evaluate(log) {
  need(shape(log, 'round observation entries rechecks cleanup') && log.round === 19
    && log.observation === 'live_synthetic' && log.rechecks === 1 && Array.isArray(log.entries)
    && same(log.entries.map(r => r.id), order), 'scope');
  const chat = new Set(), codex = new Set(), dot = new Set(), calls = new Set();
  const failed = [], published = [];
  let seq = 0, units = 0, unchanged = 0;
  for (const row of log.entries) {
    const { id, client, result, cost } = row;
    if (id.startsWith('P')) {
      need(shape(row, 'id source from to approved actor call receipt verified') && row.source === sources[seq]
        && row.from === seq && row.to === seq + 1 && row.approved === true && row.receipt === true
        && row.verified === true && row.actor === 'writer' && row.call === 'op' + row.to
        && !calls.has(row.call), id);
      calls.add(row.call);
      published.push(row.source);
      seq++;
      continue;
    }
    const web = id.startsWith('C'), local = id.startsWith('K');
    const expected = web ? id === 'C1' ? 'web1' : 'web2' : local ? 'client' + id.slice(1) : 'original';
    need(client === expected, id);
    units += cost;
    if (startup.has(id)) {
      need(shape(row, 'id client cost opened result') && cost === 1 && row.opened === (id === 'K5')
        && result === (row.opened ? 'stopped_before_prompt' : 'rejected_before_open'), id);
      if (row.opened) codex.add(client);
      continue;
    }
    const pool = web ? chat : local ? codex : dot;
    const via = web ? 'project' : local ? 'tool' : pool.size ? 'same_topic' : 'link';
    need(shape(row, 'id client cost from to via echoed result') && row.via === via
      && cost === (local ? 3 : pool.has(client) ? 1 : 2) && row.from === seq && row.to === seq, id);
    pool.add(client);
    unchanged++;
    if (row.echoed > 0) {
      need(result === 'withdrawn_echo' && seq === 3 && row.echoed === 2, id);
      failed.push(id);
    } else {
      need(row.echoed === 0 && result === (sources.includes(id) ? 'proposed' : 'current'), id);
    }
  }
  // 不可把这一次已有的反例用后续修复结果覆盖。
  need(same(failed, ['D2']) && seq === 3 && units <= 20 && chat.size <= 4 && codex.size <= 4 && dot.size === 1, 'history');
  need(same(log.cleanup, { chatInstructionsEmpty: true, projectOnly: true, projectSpaceDisabled: true,
    dotPaused: true, clientExits: 6 }), 'cleanup');
  const usage = { chat: chat.size, codex: codex.size, dotTopics: dot.size,
    messages: unchanged, contexts: units - unchanged, units };
  return { usage, published, unchanged, finalRevision: seq, failed, unattended: false };
}

export const loadEvidence = () => JSON.parse(readFileSync(new URL('./evidence.json', import.meta.url)));
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log('第十九轮脱敏观察复算。退出码只表示记录内部一致。');
  console.log(JSON.stringify(evaluate(loadEvidence()), null, 2));
  console.log('D2 未通过。原话题答对了撤回状态，仍复述了两项旧值。未放行日常自动写回。');
}
