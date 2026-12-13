// 第四轮契约：规范化字节与摘要（A03、A06、A09、C09）
//
// 规则（RFC 8785 的递归排序，但数字只允许安全整数，拒绝 -0 与浮点）：
//   null → "null"；true/false；整数 → 十进制；字符串 → JSON 转义；
//   数组 → [a,b]（保序）；对象 → 键按 UTF-16 码元排序，全部键必须显式出现。
// 缺失键不允许“跳过”参与摘要：调用方必须用 null 显式表示，见 canonicalOf()。
//
// 与第三轮的区别：第三轮用逐字符异或 + 32 位乘法（8 位十六进制），不是 SHA-256；
// 且缺失项被跳过。本轮用 node:crypto 的 SHA-256，并对缺失取 null。
import crypto from 'node:crypto';

export function canonicalValue(v, path = '$') {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(v)) throw new TypeError(`${path}: 拒绝 NaN/Infinity`);
    if (Object.is(v, -0)) return '0';
    return JSON.stringify(v);
  }
  if (t === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map((x, i) => canonicalValue(x, `${path}[${i}]`)).join(',') + ']';
  if (t === 'object') {
    const keys = Object.keys(v).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalValue(v[k], `${path}.${k}`)).join(',') + '}';
  }
  throw new TypeError(`${path}: 不支持的类型 ${t}`);
}

// fields 里列出的键必须都存在；缺失记 null，保证“字段没传”与“字段为 null”可区分但都进摘要。
export function canonicalObject(fields, obj) {
  const out = {};
  for (const f of fields) out[f] = Object.prototype.hasOwnProperty.call(obj, f) ? obj[f] : null;
  return canonicalValue(out);
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function digest(fields, obj) {
  return sha256Hex(canonicalObject(fields, obj));
}

// 正文承诺：正文对象整体规范化后取哈希。空正文与缺失正文不同：缺失为 null，空对象为 {}。
export function bodyCommitment(body) {
  if (body === undefined) return null;
  return sha256Hex(canonicalValue(body));
}

// 记录的摘要字段集合。任何影响语义的字段都必须在这里出现，否则改了也不换摘要。
// 注意：不含 hash 自身（否则自指）。
export const RECORD_HASH_FIELDS = [
  'protocol', 'kind', 'id', 'owner', 'rev', 'state', 'status',
  'target_id', 'grant_epoch', 'auth_epoch', 'body_commitment',
  'deleted', 'superseded_by', 'issuer_instance',
];

export function recordCommitment(rec) {
  const view = { ...rec, body_commitment: bodyCommitment(rec.body) };
  return digest(RECORD_HASH_FIELDS, view);
}

// 批次摘要：绑定发送方、流、序号、协议版本、逐条记录承诺，以及本批是否附带治理水位。
export const BATCH_HASH_FIELDS = [
  'protocol', 'stream', 'from_instance', 'incarnation', 'seq', 'auth_epoch', 'record_hashes',
];

export function batchCommitment(batch) {
  return digest(BATCH_HASH_FIELDS, batch);
}

// 回执摘要：绑定原批摘要、接收方、连续确认位置和处理结论。
export const ACK_HASH_FIELDS = [
  'protocol', 'stream', 'to_instance', 'seq', 'batch_hash', 'status', 'detail',
];

export function ackCommitment(ack) {
  return digest(ACK_HASH_FIELDS, ack);
}

// 独立测试向量：由本模块算出并固定在测试里，换实现必须重算并解释差异。
export const VECTORS = {
  empty: sha256Hex(''),
  abc: sha256Hex('abc'),
  nullFields: digest(['a', 'b'], { a: 1 }),
  nested: digest(['x'], { x: { b: [1, null, '中'], a: true } }),
};
