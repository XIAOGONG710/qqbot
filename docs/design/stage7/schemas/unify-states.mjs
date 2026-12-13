// 第三轮 Schema 统一脚本：状态枚举对齐 state-transitions，新增 external_action 记录类型。
// 幂等：重复运行结果一致。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(here, 'records.schema.json');
const examplesPath = path.join(here, 'examples', 'records.jsonl');
const s = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
const d = s.definitions;

const setEnum = (def, field, values) => {
  def.properties ??= {};
  def.properties[field] = { ...(def.properties[field] || {}), enum: values };
};

// 1. 状态枚举与 state-transitions.md 对齐
setEnum(d.claim, 'status', ['active', 'superseded', 'disputed', 'retracted', 'sealed']);
setEnum(d.authorization, 'state', ['pending', 'active', 'revoked', 'expired']);
setEnum(d.retraction, 'state', ['pending', 'revoking', 'withdrawn', 'destroying', 'destroyed', 'failed', 'superseded']);
setEnum(d.task, 'state', ['open', 'leased', 'running', 'submitted', 'accepted', 'failed']);

// episode 原本没有状态字段；补 state
if (!d.episode.properties.state) {
  d.episode.properties.state = { enum: ['active', 'superseded', 'retracted'] };
  d.episode.required = [...new Set([...d.episode.required, 'state'])];
}

// 2. 授权：grant 级 epoch 改名为 grant_epoch；owner 级 auth_epoch 放到 identity
if (d.authorization.properties.epoch) {
  const { epoch, ...rest } = d.authorization.properties;
  d.authorization.properties = { ...rest, grant_epoch: { ...epoch, minimum: 1 } };
  d.authorization.required = d.authorization.required.map((x) => (x === 'epoch' ? 'grant_epoch' : x));
}
if (!d.identity.properties.auth_epoch) {
  d.identity.properties.auth_epoch = {
    type: 'integer',
    minimum: 1,
    description: 'owner 级授权水位；任何 grant 增删改撤销都让它 +1',
  };
  d.identity.required = [...new Set([...d.identity.required, 'auth_epoch'])];
}

// 3. external_action 作为独立记录类型（从 authorization 克隆信封）
if (!d.external_action) {
  const base = JSON.parse(JSON.stringify(d.authorization));
  delete base.properties.extra;
  const keep = ['kind', 'id', 'owner', 'creator', 'source', 'created_at', 'effective_at', 'rev',
    'schema_version', 'visibility', 'modify', 'retraction'];
  const props = {};
  for (const k of keep) props[k] = base.properties[k];
  props.kind = { enum: ['external_action'] };
  props.action = { type: 'string', minLength: 1, description: '调用的外部动作名' };
  props.args_hash = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
  props.idempotency_key = { type: 'string', minLength: 8 };
  props.state = { enum: ['proposed', 'sent', 'succeeded', 'failed', 'irreversible'] };
  props.sent_at = { type: ['string', 'null'], format: 'date-time' };
  props.completed_at = { type: ['string', 'null'], format: 'date-time' };
  props.irreversible_reason = { type: ['string', 'null'] };
  d.external_action = {
    type: 'object',
    additionalProperties: false,
    required: [...keep, 'action', 'args_hash', 'idempotency_key', 'state', 'sent_at', 'completed_at', 'irreversible_reason'],
    properties: props,
  };
  s.oneOf.push({ $ref: '#/definitions/external_action' });
}

fs.writeFileSync(schemaPath, JSON.stringify(s, null, 2) + '\n', 'utf8');

// 4. 样例同步（原有 16 条保留，只补新字段；external_action 追加为第 17 条）
const lines = fs.readFileSync(examplesPath, 'utf8').trim().split('\n');
const recs = lines.map((l) => JSON.parse(l));
for (const r of recs) {
  if (r.kind === 'identity') r.auth_epoch ??= 1;
  if (r.kind === 'episode') r.state ??= 'active';
  if (r.kind === 'authorization' && 'epoch' in r) {
    r.grant_epoch = r.epoch;
    delete r.epoch;
  }
}
const template = recs.find((r) => r.kind === 'audit');
if (!recs.some((r) => r.kind === 'external_action')) {
  recs.push({
    kind: 'external_action', id: 'xa_01J8Z3M0Q1', owner: 'idn_01J8Z3K4Z9',
    creator: { instance_id: 'ins_01J8Z4A1', actor: 'engine:cognition', model_id: 'qwen3.8-max', client_id: 'dsh' },
    source: { type: 'derived', ref: 'cl_01J8Z3K4QD' },
    created_at: '2026-12-13T21:09:00+08:00', effective_at: '2026-12-13T21:09:00+08:00',
    rev: 44, schema_version: 1,
    visibility: { scope: 'private', principals: ['idn_01J8Z3K4Z9'] },
    modify: { policy: 'patchable' }, retraction: { policy: 'none' },
    action: 'send_message',
    args_hash: 'sha256:' + '9f'.repeat(32),
    idempotency_key: 'xa-key-0001',
    state: 'sent',
    sent_at: '2026-12-13T21:09:05+08:00',
    completed_at: null,
    irreversible_reason: null,
  });
}
fs.writeFileSync(examplesPath, recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

console.log(`kinds=${Object.keys(d).filter((k) => d[k].properties?.kind?.enum).length}`);
console.log(`oneOf=${s.oneOf.length} examples=${recs.length}`);
