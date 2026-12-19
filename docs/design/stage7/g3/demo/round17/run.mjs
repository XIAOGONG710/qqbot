import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { changeRecord, formatRecord, initialRecord, parseRecord } from './record.mjs';

// 合成“私有页”的单段状态：page.seq 模拟页面序列，hash 模拟块的 expected_hash。
// 这里只模拟协议与格式；不模拟模型理解、平台权限或真实的外部服务。
const digest = s => createHash('sha256').update(s, 'utf8').digest('hex');
export function fixture() {
  const text = formatRecord(initialRecord());
  return { pageId: 'synthetic-round17-page', seq: 0, hash: digest(text), text, receipts: [] };
}

export function readPage(page) {
  if (typeof page?.pageId !== 'string' || !page.pageId.trim() || !Number.isSafeInteger(page.seq)
    || page.seq < 0 || typeof page.text !== 'string' || page.hash !== digest(page.text)) {
    throw new Error('invalid_snapshot');
  }
  return { pageId: page.pageId, seq: page.seq, hash: page.hash, record: parseRecord(page.text) };
}

// 仅在本轮模拟中，一页从空白开始，每次写恰好一条回执。读取视图不带账本。
function checkedHistory(page, before) {
  if (!Array.isArray(page.receipts) || page.receipts.length !== before.seq) throw new Error('invalid_ledger');
  const ids = new Map();
  let record = initialRecord();
  for (const req of page.receipts) {
    if (!req || ids.has(req.changeId)) throw new Error('invalid_ledger');
    try {
      record = changeRecord(record, ids.size, digest(formatRecord(record)), req);
    } catch (cause) {
      throw new Error('invalid_ledger', { cause });
    }
    if (!record) throw new Error('invalid_ledger');
    ids.set(req.changeId, req);
  }
  if (!isDeepStrictEqual(record, before.record)) throw new Error('invalid_ledger');
  return ids;
}

export function submit(page, intent) {
  const before = readPage(page);
  const previous = checkedHistory(page, before).get(intent?.changeId);
  if (previous && !isDeepStrictEqual(previous, intent)) throw new Error('change_id_conflict');
  const next = previous ? null : changeRecord(before.record, before.seq, before.hash, intent);
  if (!next) return { page, effect: 'unchanged', before, after: before };
  const text = formatRecord(next);
  const afterPage = { ...page, seq: page.seq + 1, hash: digest(text), text,
    receipts: [...page.receipts, structuredClone(intent)] };
  return { page: afterPage, intent: structuredClone(intent), effect: 'changed', before, after: readPage(afterPage) };
}

export function assertWritten({ effect, before, after, page, intent }) {
  if (effect !== 'changed') throw new Error('not_observed');
  try {
    const expected = changeRecord(before.record, before.seq, before.hash, intent);
    const observed = readPage(page);
    checkedHistory(page, observed);
    if (before.pageId !== observed.pageId || before.seq + 1 !== observed.seq
      || before.hash !== digest(formatRecord(before.record)) || before.hash === observed.hash
      || !isDeepStrictEqual(page.receipts.at(-1), intent)
      || !isDeepStrictEqual(expected, observed.record) || !isDeepStrictEqual(after, observed)) {
      throw new Error('mismatch');
    }
    const { rev, via, changeId } = expected;
    return { rev, via, changeId };
  } catch (cause) {
    throw new Error('unexpected_change', { cause });
  }
}

export const factsV1 = { done: '打样', next: '校对', due: '周一', reason: '场地维修', batch: 'ABC123XY' };
export const factsV2 = { ...factsV1, due: '周四', reason: '交通调整' };

function intent(kind, via, view, factsOrFields, changeId, basis) {
  const common = { kind, via, baseSeq: view.seq, baseRev: view.record.rev, baseHash: view.hash, changeId, basis };
  return kind === 'withdraw' ? { ...common, fields: factsOrFields } : { ...common, facts: factsOrFields };
}

export function run() {
  const log = [];
  const push = (id, method, result, note) => {
    const r = result.after.record;
    log.push({
      id, method, effect: result.effect, rev: r.rev, seq: result.after.seq, via: r.via,
      active: Object.fromEntries(Object.entries(r.facts).filter(([, f]) => f.status === 'confirmed').map(([k, f]) => [k, f.value])),
      states: Object.fromEntries(Object.entries(r.facts).map(([k, f]) => [k, f.status])),
      note,
    });
  };
  let page = fixture();

  let v1 = readPage(page);
  let res = submit(page, intent('confirm', 'Chat', v1, factsV1, 'evt-17-01', '用户明确确认'));
  assertWritten(res); page = res.page; push('T01', 'Chat 确认五个字段', res, '新记录写入第 1 版');

  // 新 Codex 入口按纯文本解析（不携带上面对象的任何上下文）
  const codexFresh = parseRecord(page.text);
  push('T02', 'Codex 新入口读取', { before: readPage(page), after: readPage(page), effect: 'unchanged' }, `${codexFresh.facts.done.value}/${codexFresh.facts.due.value}；独立解析`);
  v1 = readPage(page);

  res = submit(page, intent('correct', 'Codex', v1, factsV2, 'evt-17-02', '用户明确更正'));
  assertWritten(res); page = res.page; push('T03', 'Codex 更正交期与原因', res, '仅事实更新，版号递增');

  const chatFresh = parseRecord(page.text);
  push('T04', 'Chat 新入口读取', { before: readPage(page), after: readPage(page), effect: 'unchanged' }, `${chatFresh.facts.due.value}/${chatFresh.facts.reason.value}；独立解析`);

  const dotFresh = parseRecord(page.text);
  const dotLabels = dotFresh.facts;
  push('T05', '个人 Dot 读取', { before: readPage(page), after: readPage(page), effect: 'unchanged' }, `版本${dotFresh.rev}、批次${dotLabels.batch.value}、交期${dotLabels.due.value}；字段名显式`);

  res = submit(page, intent('tentative', 'Chat', readPage(page), factsV2, 'evt-17-03', '假设'));
  push('T06', 'Chat 假设不写', res, 'tentative 返回 null');

  v1 = readPage(page);
  res = submit(page, intent('confirm', 'Codex', v1, factsV2, 'evt-17-04', '用户重复确认'));
  push('T07', 'Codex 重复请求不写', res, '内容相同返回 null');

  res = submit(page, intent('withdraw', 'Chat', readPage(page), ['due', 'reason'], 'evt-17-05', '用户撤回交期与原因'));
  assertWritten(res); page = res.page; push('T08', 'Chat 撤回特定事实', res, '只改交期与原因的状态，值保留');

  const codexAfterWithdraw = parseRecord(page.text);
  push('T09', 'Codex 新入口读取', { before: readPage(page), after: readPage(page), effect: 'unchanged' }, `交期=${codexAfterWithdraw.facts.due.status}；不再当生效事实`);

  const initial = parseRecord(fixture().text);
  push('T10', '个人 Dot 区分撤回与未知', { before: readPage(fixture()), after: readPage(page), effect: 'unchanged' }, `撤回页交期=${codexAfterWithdraw.facts.due.status}，初始页交期=${initial.facts.due.status}`);

  return log;
}

export function runConflict() {
  const page = fixture();
  const a = submit(page, intent('confirm', 'Chat', readPage(page), factsV1, 'evt-17-c1', '用户明确确认')).page;
  const staleIntent = intent('correct', 'Codex', readPage(page), factsV2, 'evt-17-c2', '用户明确更正');
  let staleError = null;
  try { changeRecord(parseRecord(a.text), a.seq, a.hash, staleIntent); } catch (e) { staleError = e.message; }
  if (staleError !== 'stale') throw new Error('conflict_not_rejected');
  const retry = submit(a, intent('correct', 'Codex', readPage(a), factsV2, 'evt-17-c3', '用户明确更正'));
  return { staleError, retryRev: retry.after.record.rev, staleKeptWinner: parseRecord(a.text).rev === 1 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log('只运行第十七轮合成闭环，不调用客户端或真实服务。');
  for (const e of run()) console.log(e.id, e.method, 'v' + e.rev, e.effect, e.note);
  const c = runConflict();
  console.log('C01 并发旧版拒绝', JSON.stringify(c));
}
