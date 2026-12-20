// 仅在控制进程内部使用。record 保留撤回前的事实，读者只能拿渲染后的 text。
import { isDeepStrictEqual as same } from 'node:util';
import { sha256Hex } from '../../../protocol-tests/v4/hash.mjs';
import { changeRecord, formatRecord, initialRecord, KEYS } from '../round17/record.mjs';
import { render } from '../round18/projection.mjs';

const bases = new Map([['confirm', '用户确认'], ['correct', '用户更正'], ['withdraw', '用户撤回']]);

export function blankView() {
  const record = initialRecord();
  return { record, origins: {}, text: render(record, {}) };
}

export function step(view, edit) {
  const before = view.record;
  const { via, kind } = edit;
  const key = kind === 'withdraw' ? 'fields' : 'facts';
  if (!bases.has(kind) || !same(Object.keys(edit).sort(), [key, 'kind', 'via'])) throw new Error('invalid_offer');
  if (Object.keys(edit.facts ?? {}).some(k => before.facts[k]?.status === 'withdrawn')) throw new Error('withdrawn');
  const baseHash = sha256Hex(formatRecord(before));
  const changeId = via + '-' + (before.rev + 1);
  const record = changeRecord(before, before.rev, baseHash, { ...edit,
    changeId, basis: bases.get(kind), baseSeq: before.rev, baseRev: before.rev, baseHash });
  if (!record) return view;
  const origins = { ...view.origins };
  for (const k of KEYS) if (!same(before.facts[k], record.facts[k])) origins[k] = changeId;
  return { record, origins, text: render(record, origins) };
}
