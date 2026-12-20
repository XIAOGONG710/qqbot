// 可信宿主私有的派发记录。只存公开验收数据和页面摘要，绝不保存手记正文。
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { createLog, append, viewLog } from '../round19/journal.mjs';
import { bodyCommitment } from '../../../protocol-tests/v4/hash.mjs';
import { describe, advances, validCommit } from './progress.mjs';

const digest = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const valid = s => typeof s === 'string' && s.trim().length > 0;

export function stamp({ key, page, sequence, ids, hashes }) {
  if (!valid(key) || !valid(page) || !Number.isSafeInteger(sequence) || sequence < 0
    || !Array.isArray(ids) || !Array.isArray(hashes) || !ids.length || ids.length !== hashes.length
    || new Set(ids).size !== ids.length || !ids.every(valid) || !hashes.every(valid)) throw new Error('bad_snapshot');
  return bodyCommitment({ key, page, sequence, ids, hashes });
}

export function initialize(file, anchor, initial) {
  if (!validCommit(anchor) || !digest(initial)) throw new Error('bad_baseline');
  createLog(file, { type: 'start', round: 20, anchor, initial });
}

function propose(s, release, current) {
  if (s.pending) throw new Error('pending');
  if (s.current !== current) throw new Error('drift');
  if (!release || !equal(Object.keys(release).sort(), ['checks', 'data', 'parent'])) throw new Error('invalid_release');
  const item = describe(release.data, release.checks);
  if (s.previous && item.commit === s.head) {
    if (!equal(release, s.previous)) throw new Error('different_release');
    return null;
  }
  if (release.parent !== s.head || s.heads.has(item.commit) || item.revision !== s.revision + 1) {
    throw new Error('wrong_lineage');
  }
  if (s.previous) advances(s.previous.data, release.data);
  return item;
}

function apply(s, event) {
  if (event.type === 'dispatch') {
    const value = propose(s, event.release, s.current);
    if (!value || !valid(event.id)) throw new Error('invalid_dispatch');
    s.pending = event;
    return;
  }
  if (event.type !== 'confirm' || !s.pending || s.pending.id !== event.id
    || !digest(event.after) || event.after === s.current) throw new Error('wrong_receipt');
  s.previous = s.pending.release;
  s.head = s.previous.checks.commit;
  s.heads.add(s.head);
  s.current = event.after;
  s.revision++;
  s.pending = null;
}

function replay([root, ...events]) {
  if (root?.type !== 'start' || root.round !== 20 || !validCommit(root.anchor)
    || !digest(root.initial)) throw new Error('wrong_journal');
  const s = { revision: 0, current: root.initial, head: root.anchor,
    heads: new Set([root.anchor]), previous: null, pending: null };
  for (const e of events) apply(s, e);
  return s;
}

export function state(file) {
  const s = replay(viewLog(file));
  return { head: s.head, revision: s.revision, pending: s.pending?.id ?? null };
}

export function reserve(file, release, current) {
  let result;
  append(file, log => {
    const s = replay(log);
    const offer = propose(s, release, current);
    if (!offer) {
      result = { action: 'unchanged', revision: s.revision };
      return null;
    }
    const previous = s.previous ? describe(s.previous.data, s.previous.checks).markdown : null;
    const id = randomUUID();
    result = { action: 'dispatch', id, revision: offer.revision, markdown: offer.markdown, previous };
    return { type: 'dispatch', id, release };
  });
  return result;
}

// 只有完成独立回读的宿主能调用。中断时不能用序号或内容相同替代原始回执。
export function confirm(file, id, after) {
  append(file, log => {
    const event = { type: 'confirm', id, after };
    apply(replay(log), event);
    return event;
  });
}

// 在同一份只读快照上复核。只输出已配对的版本、完整 Git 提交及当时测试数。
export function audit(file, expected, data) {
  const log = viewLog(file);
  const s = replay(log);
  if (s.pending) throw new Error('pending');
  if (!s.previous || expected !== s.head || !equal(data, s.previous.data)) throw new Error('release_mismatch');
  return log.filter(e => e.type === 'dispatch').map(({ release }) => ({
    revision: release.data.revision, commit: release.checks.commit, passed: release.checks.passed,
  }));
}
