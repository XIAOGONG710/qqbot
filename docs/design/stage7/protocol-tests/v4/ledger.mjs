// 权威提交流（第四轮 G2 夹具）。单一写入者：只有它为本 owner 分配 rev。
// 其余实例只提交「带预期版本的提案」，由权威端决定接受或保留冲突。
// 只用于实验，不接生产。

import { canonicalValue, sha256Hex } from './hash.mjs';
import { canTransition, EDGES } from './lifecycle.mjs';

export class Conflict extends Error {
  constructor(code, detail = {}) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const key = (kind, id) => `${kind}\u0000${id}`;

// 有状态类型的初始状态；create 时不写 state 就用它。
const INITIAL_STATE = {
  claim: 'active',
  episode: 'active',
  identity: 'active',
  authorization: 'pending',
  retraction: 'pending',
  task: 'open',
};

export class Ledger {
  constructor({ owner, authority = true } = {}) {
    if (!owner) throw new Error('owner required');
    if (!authority) throw new Error('Ledger 只能由权威端构造（单写方案）');
    this.owner = owner;
    this.seq = 0; // owner 的提交序号（历史顺序）
    this.objects = new Map(); // key -> {kind,id,rev,state,payload,commitment,seq}
    this.log = []; // 按 seq 追加，供重放
    this.opIds = new Map(); // op_id -> {result, commitment}
    this.authEpoch = 0; // owner 水位，只能由 authorization 的撤销推进
    this.conflicts = [];
  }

  commitment(kind, id, rev, state, payload) {
    return sha256Hex(canonicalValue({ kind, id, rev, state: state ?? null, payload }));
  }

  #checkAuth(op) {
    if (!op.auth) return;
    const { grant_id, grant_epoch } = op.auth;
    // owner 水位只作下限：撤销之后，任何低于水位的授权依据都失效。
    if (grant_epoch < this.authEpoch) throw new Conflict('stale-auth-epoch', { grant_epoch, authEpoch: this.authEpoch });
    const grant = this.objects.get(key('authorization', grant_id));
    if (!grant) throw new Conflict('unknown-grant', { grant_id });
    if (grant.payload.grant_epoch > grant_epoch) throw new Conflict('stale-grant-epoch', { grant_id });
    if (grant.payload.grant_epoch < grant_epoch) throw new Conflict('forged-grant-epoch', { grant_id });
    if (grant.state !== 'active') throw new Conflict('grant-not-active', { grant_id, state: grant.state });
  }

  // 一次提交：检查幂等、授权、预期版本、状态迁移，然后分配 rev 并持久化。
  commit(op) {
    const err = this.#validateShape(op);
    if (err) throw new Conflict('bad-op', err);

    const commitId = this.commitment(op.kind, op.id, op.expected_rev ?? 0, op.state ?? null,
      op.op === 'retract' ? { target: op.target } : op.payload ?? null);
    const seen = this.opIds.get(op.op_id);
    if (seen) {
      if (seen.commitment === commitId) return { duplicate: true, ...seen.result };
      throw new Conflict('op-id-reused', { op_id: op.op_id });
    }

    this.#checkAuth(op);

    const existing = this.objects.get(key(op.kind, op.id));
    let nextRev;
    let nextState;
    let nextPayload;

    if (op.op === 'create') {
      if (existing) throw new Conflict('already-exists', { kind: op.kind, id: op.id });
      nextRev = 1;
      nextState = op.state ?? INITIAL_STATE[op.kind] ?? null;
      nextPayload = structuredClone(op.payload);
    } else if (op.op === 'update') {
      if (!existing) throw new Conflict('not-found', { kind: op.kind, id: op.id });
      if (existing.rev !== op.expected_rev) throw new Conflict('stale-rev', { expected: op.expected_rev, actual: existing.rev });
      nextRev = existing.rev + 1;
      nextState = existing.state;
      nextPayload = { ...structuredClone(existing.payload), ...structuredClone(op.payload) };
    } else if (op.op === 'state') {
      if (!existing) throw new Conflict('not-found', { kind: op.kind, id: op.id });
      if (existing.rev !== op.expected_rev) throw new Conflict('stale-rev', { expected: op.expected_rev, actual: existing.rev });
      if (!canTransition(op.kind, existing.state, op.state)) {
        throw new Conflict('illegal-transition', { kind: op.kind, from: existing.state, to: op.state });
      }
      nextRev = existing.rev + 1;
      nextState = op.state;
      nextPayload = structuredClone(existing.payload);
    } else if (op.op === 'retract') {
      // 撤回意图：先落意图并立即禁读，再谈密钥清理。
      const target = this.objects.get(key(op.target.kind, op.target.id));
      if (!target) throw new Conflict('target-not-found', op.target);
      if (this.#retracted(op.target.kind, op.target.id)) throw new Conflict('already-retracted', op.target);
      nextRev = 1;
      nextState = 'pending';
      nextPayload = { mode: op.mode ?? 'destroy', target: { ...op.target } };
    } else {
      throw new Conflict('unknown-op', { op: op.op });
    }

    this.seq += 1;
    const rec = {
      kind: op.kind,
      id: op.id,
      rev: nextRev,
      state: nextState,
      payload: nextPayload,
      commitment: this.commitment(op.kind, op.id, nextRev, nextState, nextPayload),
      seq: this.seq,
    };
    this.objects.set(key(op.kind, op.id), rec);
    this.log.push(structuredClone(rec));

    // 撤回不修改目标记录本身：是否禁读由 retraction 记录按 seq 推导，快照切点才可重放。
    if (op.kind === 'authorization' && nextState === 'revoked') {
      this.authEpoch = Math.max(this.authEpoch, nextPayload.grant_epoch ?? 0);
    }

    const result = { kind: rec.kind, id: rec.id, rev: rec.rev, state: rec.state, seq: rec.seq, commitment: rec.commitment };
    this.opIds.set(op.op_id, { commitment: commitId, result });
    return result;
  }

  #validateShape(op) {
    if (!op || typeof op !== 'object') return { reason: 'not-object' };
    for (const f of ['op_id', 'kind', 'id', 'op']) if (!op[f]) return { reason: `missing:${f}` };
    if (op.op === 'retract') {
      if (!op.target?.kind || !op.target?.id) return { reason: 'missing:target' };
    } else if (op.op !== 'state' && op.payload === undefined) {
      return { reason: 'missing:payload' };
    }
    if (op.op === 'state' && !op.state) return { reason: 'missing:state' };
    return null;
  }

  #retracted(kind, id, cut = Infinity) {
    for (const r of this.objects.values()) {
      if (r.kind !== 'retraction' || r.seq > cut) continue;
      const t = r.payload.target;
      if (t.kind === kind && t.id === id && ['pending', 'revoking', 'destroying', 'destroyed'].includes(r.state)) return true;
    }
    return false;
  }

  readable(kind, id, cut = this.seq) {
    const rec = this.objects.get(key(kind, id));
    if (!rec || rec.seq > cut) return false;
    if (kind === 'retraction') return false;
    return !this.#retracted(kind, id, cut);
  }

  get(kind, id) {
    return this.objects.get(key(kind, id));
  }

  // 快照切点：只取 seq<=cut 的状态。
  // 快照按日志前缀投影：对象在 cut 之前的历史版本也要能还原。
  #project(cut) {
    const objects = new Map();
    let authEpoch = 0;
    for (const rec of this.log) {
      if (rec.seq > cut) break;
      objects.set(key(rec.kind, rec.id), structuredClone(rec));
      if (rec.kind === 'authorization' && rec.state === 'revoked') {
        authEpoch = Math.max(authEpoch, rec.payload.grant_epoch ?? 0);
      }
    }
    return { objects, authEpoch };
  }

  snapshot(cut = this.seq) {
    const { objects, authEpoch } = this.#project(cut);
    const out = {};
    for (const [k, v] of objects) out[k] = v;
    return { owner: this.owner, seq: cut, authEpoch, objects: out };
  }

  static fromSnapshot(snap) {
    const l = new Ledger({ owner: snap.owner });
    l.seq = snap.seq;
    l.authEpoch = snap.authEpoch;
    for (const [k, v] of Object.entries(snap.objects)) l.objects.set(k, structuredClone(v));
    return l;
  }

  // 从空库重放到 cut，与快照逐对象比较。重放只信 log 里的 payload 与承诺。
  static replay(log, owner, cut = Infinity) {
    const l = new Ledger({ owner });
    for (const rec of log) {
      if (rec.seq > cut) break;
      l.log.push(structuredClone(rec));
      if (rec.kind === 'retraction') {
        l.seq = rec.seq;
        l.objects.set(key(rec.kind, rec.id), structuredClone(rec));
        continue;
      }
      const prev = l.objects.get(key(rec.kind, rec.id));
      l.seq = rec.seq;
      l.objects.set(key(rec.kind, rec.id), structuredClone(rec));
      if (rec.kind === 'authorization' && rec.state === 'revoked') {
        l.authEpoch = Math.max(l.authEpoch, rec.payload.grant_epoch ?? 0);
      }
      void prev;
    }
    return l;
  }

  verify() {
    const bad = [];
    let prevSeq = 0;
    for (const rec of this.log) {
      if (rec.seq !== prevSeq + 1) bad.push({ id: rec.id, reason: 'seq-gap' });
      prevSeq = rec.seq;
      const expect = this.commitment(rec.kind, rec.id, rec.rev, rec.state, rec.payload);
      if (expect !== rec.commitment) bad.push({ id: rec.id, reason: 'commitment-mismatch' });
    }
    return { ok: bad.length === 0, bad, seq: this.seq };
  }

  schemaStates() {
    return EDGES;
  }
}

// 提案：非权威实例只写自己的提案，不分配正式版本。
export class ProposalLog {
  constructor(instance) {
    this.instance = instance;
    this.items = [];
  }
  propose(op) {
    const item = { proposal_id: `p_${this.items.length + 1}`, instance: this.instance, op: structuredClone(op), state: 'pending' };
    this.items.push(item);
    return item;
  }
  pending() {
    return this.items.filter((i) => i.state === 'pending');
  }
  accepted(proposal_id, result) {
    const it = this.items.find((i) => i.proposal_id === proposal_id);
    if (!it) throw new Error('proposal not found');
    it.state = 'accepted';
    it.result = result;
  }
  rejected(proposal_id, reason) {
    const it = this.items.find((i) => i.proposal_id === proposal_id);
    if (!it) throw new Error('proposal not found');
    it.state = 'rejected';
    it.reason = reason;
  }
}

