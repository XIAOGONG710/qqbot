// 第三轮负例生成：状态枚举之外的值、缺失的 grant_epoch、external_action 非法状态。
// 从正例派生，逐条只改一个字段，保证「看起来合法、必须被拒」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, 'negatives');
const recs = fs
  .readFileSync(path.join(here, 'examples', 'records.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l));
const byKind = (k) => recs.find((r) => r.kind === k);

const cases = {
  'claim-state-destroyed.json': () => ({ ...byKind('claim'), status: 'destroyed' }),
  'claim-state-sealed-is-legal-not-negative.json.skip': null,
  'episode-state-draft.json': () => ({ ...byKind('episode'), state: 'draft' }),
  'authorization-state-cancelled.json': () => ({ ...byKind('authorization'), state: 'cancelled' }),
  'authorization-missing-grant-epoch.json': () => {
    const r = { ...byKind('authorization') };
    delete r.grant_epoch;
    return r;
  },
  'authorization-old-epoch-field.json': () => {
    const r = { ...byKind('authorization') };
    r.epoch = 3;
    return r;
  },
  'retraction-state-active.json': () => ({ ...byKind('retraction'), state: 'active' }),
  'retraction-state-cancelled.json': () => ({ ...byKind('retraction'), state: 'cancelled' }),
  'task-state-cancelled.json': () => ({ ...byKind('task'), state: 'cancelled' }),
  'task-state-done.json': () => ({ ...byKind('task'), state: 'done' }),
  'external-action-state-cancelled.json': () => ({ ...byKind('external_action'), state: 'cancelled' }),
  'external-action-bad-sent-at.json': () => ({ ...byKind('external_action'), sent_at: '昨天下午' }),
  'external-action-missing-idempotency-key.json': () => {
    const r = { ...byKind('external_action') };
    delete r.idempotency_key;
    return r;
  },
};

let n = 0;
for (const [file, make] of Object.entries(cases)) {
  if (!make) continue;
  fs.writeFileSync(path.join(dir, file), JSON.stringify(make(), null, 2) + '\n', 'utf8');
  n++;
}
console.log(`written ${n} negatives`);
