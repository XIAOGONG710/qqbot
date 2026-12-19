// 第十七轮：一条当前进度记录的自描述纯文本格式与受控变更。
// 只处理合成项目的一条进度；不联网、不调用客户端、不自动发布。
const FORMAT = '当前进度/v2';
const FIELD_LABELS = { done: '已完成', next: '下一步', due: '交期', reason: '原因', batch: '批次号' };
const HEADER_LABELS = {
  format: '共享记录格式', rev: '记录版本', via: '最近更新来源',
  basis: '最近更新依据', changeId: '最近变更号',
};
const STATUS = { confirmed: '已确认', undecided: '未定', withdrawn: '已撤回', unknown: '未知' };
const STATUS_BY_TEXT = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [v, k]));
const KEYS = Object.keys(FIELD_LABELS);
const WRITERS = ['Chat', 'Codex'];
const MIGRATED = '旧格式原样迁移';
const RESERVED = new Set([...Object.values(STATUS), '未记录']);
const valid = s => typeof s === 'string' && s.length > 0 && s.trim() === s && !/[｜\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
const int = n => Number.isSafeInteger(n) && n >= 0;
const exact = (obj, keys) => obj && typeof obj === 'object' && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const valuePattern = (key, value) => key === 'batch' ? /^[A-Z0-9]{8}$/.test(value)
  : key === 'due' ? /^(?:周[一二三四五六日]|未定)$/.test(value)
    : /^[\p{Script=Han}A-Za-z0-9-]{1,28}$/u.test(value);
const valueValid = (key, value) => valid(value) && valuePattern(key, value);

function check(ok, reason) { if (!ok) throw new Error(reason); }
function requireWriter(via) { check(WRITERS.includes(via), 'invalid_source'); }
function requireBasis(basis) { check(valid(basis) && !RESERVED.has(basis) && basis.length <= 80, 'missing_basis'); }
function requireChangeId(id) { check(valid(id) && /^[A-Za-z0-9._:-]{1,64}$/.test(id), 'invalid_change_id'); }

export function initialRecord() {
  return {
    rev: 0, via: '未记录', basis: '未记录', changeId: '未记录',
    facts: Object.fromEntries(KEYS.map(k => [k, { value: '未知', status: 'unknown', source: '未记录', basis: '未记录' }])),
  };
}

function checkFact(key, f) {
  check(exact(f, ['value', 'status', 'source', 'basis']), 'invalid_fact_shape');
  const st = f.status;
  check(typeof st === 'string' && Object.hasOwn(STATUS, st), 'invalid_status');
  if (st === 'unknown') {
    check(f.value === '未知' && f.source === '未记录' && f.basis === '未记录', 'unknown_shape');
    return;
  }
  check(WRITERS.includes(f.source) || (f.source === '旧版未分项' && f.basis === MIGRATED), 'invalid_source');
  requireBasis(f.basis);
  check(valueValid(key, f.value), 'invalid_value');
  const isPending = (key === 'due' || key === 'reason') && f.value === '未定';
  if (st === 'confirmed') check(!isPending, 'undecided_must_be_explicit');
  if (st === 'undecided') check(isPending, 'undecided_shape');
  check(!RESERVED.has(f.value) || isPending, 'reserved_value');
}

function checkFacts(facts) {
  check(exact(facts, KEYS), 'invalid_fields');
  for (const k of KEYS) checkFact(k, facts[k]);
  check((facts.due.status === 'undecided') === (facts.reason.status === 'undecided'), 'partial_undecided');
  const d = facts.done, n = facts.next;
  if (d.status === 'confirmed' && n.status === 'confirmed') check(d.value !== n.value, 'same_done_next');
}

export function checkRecord(record) {
  check(exact(record, ['rev', 'via', 'basis', 'changeId', 'facts']), 'invalid_record');
  check(int(record.rev), 'invalid_rev');
  checkFacts(record.facts);
  if (record.rev === 0) {
    check(KEYS.every(k => record.facts[k].status === 'unknown')
      && [record.via, record.basis, record.changeId].every(v => v === '未记录'), 'empty_not_initial');
  } else {
    requireWriter(record.via);
    requireBasis(record.basis);
    requireChangeId(record.changeId);
    check(KEYS.every(k => record.facts[k].status !== 'unknown'), 'incomplete');
    check(KEYS.some(k => {
      const { source, basis } = record.facts[k];
      return basis === record.basis && (source === record.via
        || (source === '旧版未分项' && record.changeId === 'legacy' && basis === MIGRATED));
    }), 'unmatched_origin');
  }
  return record;
}

export function formatRecord(record) {
  checkRecord(record);
  const lines = [
    `${HEADER_LABELS.format}：${FORMAT}`, `${HEADER_LABELS.rev}：${record.rev}`,
    `${HEADER_LABELS.via}：${record.via}`, `${HEADER_LABELS.basis}：${record.basis}`,
    `${HEADER_LABELS.changeId}：${record.changeId}`,
  ];
  for (const k of KEYS) {
    const f = record.facts[k];
    lines.push(`${FIELD_LABELS[k]}：${f.value}｜状态：${STATUS[f.status]}｜来源：${f.source}｜依据：${f.basis}`);
  }
  return lines.join('\n') + '\n';
}

// 解析顺序无关：头部和字段行可打乱。未知字段、重复键、缺失项与歧义直接拒绝。
export function parseRecord(text) {
  check(typeof text === 'string', 'missing_record');
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '');
  const head = {};
  const facts = {};
  const fieldsByLabel = Object.fromEntries(Object.entries(FIELD_LABELS).map(([k, v]) => [v, k]));
  const headersByLabel = Object.fromEntries(Object.entries(HEADER_LABELS).map(([k, v]) => [v, k]));
  for (const raw of lines) {
    const line = raw.trim();
    const i = line.search(/[：]/);
    check(i > 0, 'malformed_line');
    const label = line.slice(0, i), rest = line.slice(i + 1);
    check(valid(label), 'malformed_label');
    if (Object.hasOwn(headersByLabel, label)) {
      check(!(label in head), 'duplicate_header');
      head[label] = rest;
    } else if (Object.hasOwn(fieldsByLabel, label)) {
      const fieldKey = fieldsByLabel[label];
      check(!(fieldKey in facts), 'duplicate_field');
      const parts = rest.split('｜');
      check(parts.length === 4, 'malformed_fact');
      const value = parts[0], kv = {};
      for (const seg of parts.slice(1)) {
        const j = seg.indexOf('：');
        check(j > 0, 'malformed_fact_part');
        const k = seg.slice(0, j), v = seg.slice(j + 1);
        check(['状态', '来源', '依据'].includes(k) && !(k in kv), 'malformed_fact_part');
        kv[k] = v;
      }
      check(exact(kv, ['状态', '来源', '依据']) && Object.hasOwn(STATUS_BY_TEXT, kv['状态']), 'malformed_status');
      facts[fieldsByLabel[label]] = { value, status: STATUS_BY_TEXT[kv['状态']], source: kv['来源'], basis: kv['依据'] };
    } else {
      throw new Error('unknown_label');
    }
  }
  check(Object.keys(head).length === Object.keys(HEADER_LABELS).length, 'missing_header');
  check(head[HEADER_LABELS.format] === FORMAT, 'wrong_format');
  const rev = Number(head[HEADER_LABELS.rev]);
  check(/^(0|[1-9][0-9]*)$/.test(head[HEADER_LABELS.rev]) && int(rev), 'invalid_rev');
  const record = {
    rev, via: head[HEADER_LABELS.via], basis: head[HEADER_LABELS.basis],
    changeId: head[HEADER_LABELS.changeId], facts: Object.fromEntries(KEYS.map(k => [k, facts[k]])),
  };
  return checkRecord(record);
}

// 旧行是“上一版列顺序说明”格式，原样复核后无损升级为带标签的记录；不修改旧文件。
const LEGACY = /^当前进度｜([^｜]+)｜([^｜]+)｜([^｜]+)｜([^｜]+)｜([^｜]+)｜([^｜]+)｜([^｜]+)$/u;
export function upgradeLegacy(text) {
  text = String(text).trim();
  if (text === '当前进度｜0｜未记录') return initialRecord();
  const m = LEGACY.exec(text);
  check(m, 'not_legacy_record');
  const [, revText, via, done, next, due, reason, batch] = m;
  check(/^(0|[1-9][0-9]*)$/.test(revText), 'invalid_rev');
  const rev = Number(revText); check(rev > 0, 'invalid_rev');
  requireWriter(via);
  const values = { done, next, due, reason, batch };
  const facts = {};
  for (const k of KEYS) {
    check(valueValid(k, values[k]), 'invalid_value');
    const undecided = (k === 'due' || k === 'reason') && values[k] === '未定';
    facts[k] = { value: values[k], status: undecided ? 'undecided' : 'confirmed', source: '旧版未分项', basis: MIGRATED };
  }
  check(facts.done.value !== facts.next.value, 'same_done_next');
  check((due === '未定') === (reason === '未定'), 'partial_undecided');
  return checkRecord({ rev, via, basis: MIGRATED, changeId: 'legacy', facts });
}

function activeValue(f) {
  return f.status === 'confirmed' || f.status === 'undecided' ? f.value : undefined;
}

// 仅在最新快照上应用明确变更。完整重送由调用方的回执账本判断。
export function changeRecord(record, baseSeq, baseHash, intent) {
  checkRecord(record);
  check(int(baseSeq), 'invalid_seq');
  check(valid(baseHash), 'invalid_hash');
  if (!intent || ['read', 'tentative', 'private', 'quoted', 'opt_out'].includes(intent.kind)) return null;
  const withdrawing = intent.kind === 'withdraw';
  check(['confirm', 'correct', 'withdraw'].includes(intent.kind), 'not_authorized');
  check(exact(intent, ['kind', 'via', 'baseSeq', 'baseRev', 'baseHash', 'changeId', 'basis',
    withdrawing ? 'fields' : 'facts']), 'not_authorized');
  check(baseSeq === intent.baseSeq && record.rev === intent.baseRev && baseHash === intent.baseHash, 'stale');
  const { via, basis, changeId } = intent;
  requireWriter(via); requireBasis(basis); requireChangeId(changeId);
  check(changeId !== record.changeId && changeId !== 'legacy', 'change_id_conflict');
  const facts = structuredClone(record.facts);
  if (withdrawing) {
    const { fields } = intent;
    check(Array.isArray(fields) && fields.length > 0 && new Set(fields).size === fields.length, 'invalid_withdraw');
    for (const k of fields) {
      check(KEYS.includes(k), 'invalid_withdraw');
      check(activeValue(facts[k]) !== undefined, 'withdraw_scope');
      facts[k] = { value: facts[k].value, status: 'withdrawn', source: via, basis };
    }
  } else {
    const delta = intent.facts;
    check(delta && typeof delta === 'object' && !Array.isArray(delta), 'invalid_fields');
    const keys = Object.keys(delta);
    check(keys.length > 0 && keys.every(k => KEYS.includes(k)), 'invalid_fields');
    if (intent.kind === 'confirm') check(exact(delta, KEYS), 'invalid_fields');
    else check(record.rev > 0, 'empty_record');
    let changed = false;
    for (const k of keys) {
      const value = delta[k];
      check(valueValid(k, value), 'invalid_value');
      const old = facts[k];
      // 兼容全量旧客户端。携带同值不算对该字段的重新确认或恢复。
      if (old.status !== 'unknown' && old.value === value) continue;
      check(old.status !== 'withdrawn', 'withdrawn');
      check(record.rev === 0 || k !== 'batch', 'batch_mismatch');
      check(record.rev === 0 || intent.kind === 'correct', 'correction_required');
      const status = value === '未定' ? 'undecided' : 'confirmed';
      facts[k] = { value, status, source: via, basis };
      changed = true;
    }
    if (!changed) return null;
  }
  return checkRecord({ rev: record.rev + 1, via, basis, changeId, facts });
}

export { FORMAT, FIELD_LABELS, HEADER_LABELS, KEYS, WRITERS, STATUS, activeValue };
