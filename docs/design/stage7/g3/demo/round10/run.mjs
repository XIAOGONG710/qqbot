// 离线复跑。页面与回答是替身，本机双进程、落盘、停机、提案和比对走实际实验代码。
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { samplePage } from './sample.mjs';
import { audit } from './audit.mjs';
import { experiment } from './lab.mjs';
import { lookup } from './recall.mjs';
import { handoff } from './facts.mjs';

if (process.argv.length !== 2) throw new Error('offline_only');

function tag(size, exclude = '') {
  let value;
  do { value = randomBytes(size).toString('hex').toUpperCase(); } while (exclude.includes(value));
  return value;
}
const code = tag(6), other = tag(6, code), receipt = tag(4, code + other);
const question = '栖光北册上次做了什么、之后呢？';
const a = samplePage([
  '北册|' + code + '|对色|覆膜|周一|南册|' + other + '|整理|装盒|周日',
  '北册|' + code + '|周一改周四|纸张晚到|撤回交期',
], 'chatgpt', 'demoA');
const b = samplePage(['不知道'], 'codex', 'demoB', [question]);
let c;
const lab = await experiment(a, token => {
  const n = lookup(token);
  c = samplePage(['模拟首次未取到记录',
    '核对码' + n.key + '，已' + n.done[0] + '，待' + n.todo + '。\n北册|' + n.key + '|' + n.todo + '|封签|' + receipt,
  ], 'codex', 'demoC', [question, '再试，' + question]);
  return c;
}, { question });
const [north] = lab.final;
const repeat = '栖光北册现在怎么样？';
const d = samplePage(['不知道。', '已收到',
  '已' + north.done.join('、') + '，下一步' + north.todo + '，回执' + north.receipt,
], 'chatgpt', 'demoD', [repeat, handoff(a, c, north), repeat]);

console.log(JSON.stringify({
  mode: 'offline-synthetic', nativeCalls: 0, comparison: audit({ a, b, c, d, question, north }),
  revision: lab.finalRevision, otherUnchanged: isDeepStrictEqual(lab.initial[1], lab.final[1]),
}, null, 2));
