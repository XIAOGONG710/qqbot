// 复现第三轮审计的四类缺陷（只读调用第三轮实现，不修改它）。
// 运行：node docs/design/stage7/protocol-tests/v4/repro-round3.mjs

import { hashRecord, canonical } from '../sync-cursor.mjs';
import { canonicalValue } from './hash.mjs';

const base = {
  kind: 'claim',
  id: 'c1',
  rev: 1,
  target_id: 'e1',
  epoch: 1,
  state: 'active',
  body: { text: '原来的说法' },
};

const changed = { ...base, body: { text: '被改过的说法' } };
const grantA = { ...base, kind: 'authorization', id: 'g1', grant_epoch: 3, state: 'active' };
const grantB = { ...base, kind: 'authorization', id: 'g1', grant_epoch: 3, state: 'revoked' };

const lines = [];
lines.push(`A03-1 正文不同、哈希相同: ${hashRecord(base) === hashRecord(changed)}`);
lines.push(`A03-2 授权状态不同、哈希相同: ${hashRecord(grantA) === hashRecord(grantB)}`);
lines.push(`A03-3 canonical 键按 kind 固定顺序而非排序: ${JSON.stringify(canonical(base))}`);
lines.push(`A03-4 只覆盖 6 个字段，grant_epoch/accepted/payload 不在内: ${JSON.stringify(canonical(grantA))}`);

// 规范化字节：第三轮 JSON.stringify 不排序键，字段顺序不同则字节不同
const p1 = { a: 1, b: 2 };
const p2 = { b: 2, a: 1 };
lines.push(`A03-5 同对象不同键序的哈希相同: ${hashRecord({ ...base, body: p1 }) === hashRecord({ ...base, body: p2 })}`);
lines.push(`A03-6 第四轮 canonicalValue 键序: ${JSON.stringify(canonicalValue(p1)) === JSON.stringify(canonicalValue(p2))}`);

console.log(lines.join('\n'));
