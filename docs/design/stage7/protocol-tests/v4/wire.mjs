// 第四轮契约：唯一的线上记录形状（A01、A02、A03、A07、A12）
//
// 第三轮有三套形状：写入口的裸参数、data-model 的对象数组、Schema 的
// `epoch + record_hashes[id]`。同一授权在一批里出现两版时只有裸 ID 能寻址。
// 本轮冻结为一种：批内每条都是**完整线上记录**，payload 原样携带业务记录，
// 摘要覆盖整个 payload；批本身带 batch_hash；回执只有一种形状。
//
// 关键决定：
//   1. payload 原样走，不做字段投影。第三轮把授权样例传进去后 grant_epoch 变成 0、
//      撤回的 target.id 丢失，根因就是“写入口先投影再序列化”。
//   2. 缺失的关键字段一律拒绝，不填 0、不补空串。payload 内的字段名与 Schema 一致
//      （claim.status、authorization.grant_epoch、retraction.target.id）。
//   3. 规范化字段（state/status/grant_epoch/target_id）同时平铺在信封上，便于接收端
//      查询与索引；它们必须与 payload 一致，不一致按篡改拒收。
//   4. 记录 hash = SHA-256(protocol,kind,id,owner,rev,issuer_instance,payload,规范化字段)，
//      batch_hash 覆盖逐条 hash、序号、实例代次、协议版本与水位。
import { canonicalValue, sha256Hex, batchCommitment, ackCommitment } from './hash.mjs';

export const PROTOCOL = 'stage7.wire/1';

const MIN = {
  identity: [],
  instance: [],
  raw_event: ['content', 'actor', 'event_time'],
  episode: ['summary', 'events', 'state'],
  claim: ['subject', 'predicate', 'object', 'status'],
  relationship: ['parties', 'relation'],
  persona_delta: ['version', 'changes'],
  stance: ['topic', 'position'],
  task: ['goal', 'state'],
  authorization: ['grantee', 'scope', 'state', 'grant_epoch'],
  retraction: ['target', 'mode', 'state'],
  revision: ['target', 'op'],
  audit: ['action', 'subject', 'result'],
  sync_message: ['message_id', 'from_instance'],
  external_action: ['action', 'args_hash', 'idempotency_key', 'state'],
  source: [], revision_chain: [], retraction_audit: [],
};

const STATES = {
  claim: ['status', ['active', 'superseded', 'disputed', 'retracted', 'sealed']],
  episode: ['state', ['active', 'superseded', 'retracted']],
  authorization: ['state', ['pending', 'active', 'revoked', 'expired']],
  retraction: ['state', ['pending', 'revoking', 'withdrawn', 'destroying', 'destroyed', 'failed', 'superseded']],
  task: ['state', ['open', 'leased', 'running', 'submitted', 'accepted', 'failed']],
  external_action: ['state', ['proposed', 'sent', 'succeeded', 'failed', 'irreversible']],
};

export class WireError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.code = code;
  }
}

export function projectionOf(rec) {
  const p = rec.payload ?? rec;
  const out = { state: null, status: null, grant_epoch: null, target_id: null };
  if (STATES[rec.kind]) out[STATES[rec.kind][0]] = p[STATES[rec.kind][0]] ?? null;
  if (rec.kind === 'authorization') out.grant_epoch = p.grant_epoch ?? null;
  if (rec.kind === 'retraction') out.target_id = p.target?.id ?? p.target_id ?? null;
  if (rec.kind === 'external_action') out.idempotency_key = p.idempotency_key ?? null;
  return out;
}

export const RECORD_FIELDS = ['protocol', 'kind', 'id', 'owner', 'rev', 'issuer_instance', 'payload', 'state', 'status', 'grant_epoch', 'target_id', 'idempotency_key'];

export function recordCommitment(wire) {
  return sha256Hex(
    canonicalValue({
      protocol: wire.protocol,
      kind: wire.kind,
      id: wire.id,
      owner: wire.owner,
      rev: wire.rev,
      issuer_instance: wire.issuer_instance ?? null,
      payload: wire.payload,
      state: wire.state ?? null,
      status: wire.status ?? null,
      grant_epoch: wire.grant_epoch ?? null,
      target_id: wire.target_id ?? null,
      idempotency_key: wire.idempotency_key ?? null,
    }),
  );
}

export function toWire(rec) {
  const kind = rec.kind;
  if (!MIN[kind]) throw new WireError('unknown_kind', String(kind));
  const payload = structuredClone(rec.payload ?? rec);
  const w = {
    protocol: PROTOCOL,
    kind,
    id: rec.id,
    owner: rec.owner,
    rev: rec.rev,
    issuer_instance: rec.issuer_instance ?? null,
    payload,
    ...projectionOf({ kind, payload }),
  };
  w.hash = recordCommitment(w);
  return w;
}

function requireFields(wire) {
  const miss = [];
  for (const f of ['protocol', 'kind', 'id', 'owner', 'rev', 'hash']) {
    if (wire[f] === undefined || wire[f] === null || wire[f] === '') miss.push(f);
  }
  if (wire.payload === undefined || wire.payload === null) miss.push('payload');
  const p = wire.payload ?? {};
  for (const f of MIN[wire.kind] ?? []) {
    if (p[f] === undefined || p[f] === null || p[f] === '') miss.push(`payload.${f}`);
  }
  if (miss.length) throw new WireError('missing_field', `${wire.kind} ${wire.id}: ${miss.join(',')}`);
  if (!Number.isSafeInteger(wire.rev) || wire.rev < 1) throw new WireError('bad_rev', `${wire.rev}`);
  if (wire.kind === 'authorization') {
    const g = p.grant_epoch;
    if (!Number.isSafeInteger(g) || g < 1) throw new WireError('bad_epoch', `grant_epoch=${g}`);
  }
  if (wire.kind === 'retraction' && !(p.target && typeof p.target.id === 'string')) {
    throw new WireError('missing_field', 'payload.target.id');
  }
  if (STATES[wire.kind]) {
    const [field, allowed] = STATES[wire.kind];
    if (!allowed.includes(p[field])) throw new WireError('bad_state', `${wire.kind}.${field}=${p[field]}`);
  }
  if (wire.kind === 'claim' && Object.hasOwn(p, 'state')) {
    throw new WireError('claim_state_field_forbidden', `${wire.id}: claim 只以 status 为业务状态`);
  }
  // 规范化字段必须与 payload 一致，否则说明有人分别改了信封与正文。
  const proj = projectionOf(wire);
  for (const k of Object.keys(proj)) {
    if ((wire[k] ?? null) !== (proj[k] ?? null)) {
      throw new WireError('projection_mismatch', `${k}: 信封 ${wire[k]} != payload ${proj[k]}`);
    }
  }
}

export function verifyWireRecord(wire) {
  if (wire.protocol !== PROTOCOL) throw new WireError('bad_protocol', String(wire.protocol));
  requireFields(wire);
  if (recordCommitment(wire) !== wire.hash) throw new WireError('hash_mismatch', `${wire.kind} ${wire.id} rev=${wire.rev}`);
  return wire;
}

export function fromWire(wire) {
  verifyWireRecord(wire);
  return { ...wire.payload };
}

export function makeBatch({ stream, from_instance, incarnation, seq, auth_epoch, records }) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new WireError('bad_seq', String(seq));
  if (!Number.isSafeInteger(incarnation) || incarnation < 1) throw new WireError('bad_incarnation', String(incarnation));
  const wires = records.map((r) => (r.protocol === PROTOCOL ? verifyWireRecord(r) : toWire(r)));
  const seen = new Map();
  for (const w of wires) {
    const key = `${w.kind}\u0000${w.id}`;
    if (seen.has(key) && w.rev <= seen.get(key)) {
      throw new WireError('ambiguous_batch', `${w.kind} ${w.id} 两版无法区分：rev ${seen.get(key)} → ${w.rev}`);
    }
    seen.set(key, w.rev);
  }
  const batch = {
    protocol: PROTOCOL,
    stream,
    from_instance,
    incarnation,
    seq,
    auth_epoch: auth_epoch ?? null,
    records: wires,
    record_hashes: wires.map((w) => w.hash),
  };
  batch.batch_hash = batchCommitment(batch);
  return batch;
}

export function verifyBatch(batch) {
  if (batch.protocol !== PROTOCOL) throw new WireError('bad_protocol', String(batch.protocol));
  if (!Array.isArray(batch.records) || batch.records.length === 0) throw new WireError('empty_batch', '');
  batch.records.forEach(verifyWireRecord);
  if (!Array.isArray(batch.record_hashes) || batch.record_hashes.length !== batch.records.length) {
    throw new WireError('record_hashes_mismatch', '逐条摘要数量与记录数不一致');
  }
  batch.records.forEach((w, i) => {
    if (w.hash !== batch.record_hashes[i]) throw new WireError('record_hashes_mismatch', `第 ${i} 条`);
  });
  const expect = batchCommitment(batch);
  if (expect !== batch.batch_hash) throw new WireError('batch_hash_mismatch', `seq=${batch.seq}`);
  return batch;
}

export function makeAck({ stream, to_instance, seq, batch_hash, status, detail }) {
  const ack = { protocol: PROTOCOL, stream, to_instance, seq, batch_hash, status, detail: detail ?? null };
  ack.ack_hash = ackCommitment(ack);
  return ack;
}

export function verifyAck(ack) {
  if (ack.protocol !== PROTOCOL) throw new WireError('bad_protocol', String(ack.protocol));
  if (!['applied', 'duplicate', 'conflict', 'gap'].includes(ack.status)) {
    throw new WireError('bad_ack_status', String(ack.status));
  }
  if (ackCommitment(ack) !== ack.ack_hash) throw new WireError('ack_hash_mismatch', `seq=${ack.seq}`);
  return ack;
}
