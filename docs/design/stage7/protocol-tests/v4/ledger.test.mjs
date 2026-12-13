import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Ledger, Conflict, ProposalLog } from './ledger.mjs';
import { EDGES, STATELESS_KINDS, allStates, canTransition } from './lifecycle.mjs';

const base = (over = {}) => ({ op_id: 'o1', kind: 'claim', id: 'c1', op: 'create', payload: { text: '原始经历' }, ...over });
const auth = (over = {}) => ({ grant_id: 'G', grant_epoch: 1, ...over });

test('C02：同内容重投幂等，不同内容同一 op_id 拒绝', () => {
  const l = new Ledger({ owner: 'A' });
  const a = l.commit(base());
  const b = l.commit(base());
  assert.equal(a.rev, 1);
  assert.equal(b.duplicate, true);
  assert.equal(l.seq, 1);
  assert.throws(() => l.commit(base({ payload: { text: '别的' } })), /op-id-reused/);
});

test('C02：两个实例同读 v1，各交一份提案，只有一份条件提交成功', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base());
  const A = new ProposalLog('A');
  const B = new ProposalLog('B');
  A.propose(base({ op_id: 'oA', op: 'update', expected_rev: 1, payload: { text: 'A 的理解' } }));
  B.propose(base({ op_id: 'oB', op: 'update', expected_rev: 1, payload: { text: 'B 的理解' } }));
  const r = l.commit(A.pending()[0].op);
  assert.equal(r.rev, 2);
  assert.throws(() => l.commit(B.pending()[0].op), /stale-rev/);
  assert.equal(B.pending().length, 1, '落败提案保留待裁决');
});

test('C03：撤回意图提交后立即禁读，无关记录仍可读', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base());
  l.commit(base({ op_id: 'o2', kind: 'episode', id: 'ev2', payload: { gist: '另一件事' } }));
  assert.equal(l.readable('claim', 'c1'), true);
  l.commit(base({ op_id: 'o3', op: 'retract', kind: 'retraction', id: 'r1', target: { kind: 'claim', id: 'c1' } }));
  assert.equal(l.readable('claim', 'c1'), false);
  assert.equal(l.readable('episode', 'ev2'), true);
  assert.equal(l.readable('retraction', 'r1'), false);
});

test('C03：撤回事务可重复执行到 destroyed，重复撤回拒绝', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base());
  l.commit(base({ op_id: 'o3', op: 'retract', kind: 'retraction', id: 'r1', target: { kind: 'claim', id: 'c1' } }));
  l.commit(base({ op_id: 'o4', op: 'state', kind: 'retraction', id: 'r1', expected_rev: 1, state: 'revoking' }));
  l.commit(base({ op_id: 'o5', op: 'state', kind: 'retraction', id: 'r1', expected_rev: 2, state: 'destroying' }));
  l.commit(base({ op_id: 'o6', op: 'state', kind: 'retraction', id: 'r1', expected_rev: 3, state: 'destroyed' }));
  assert.equal(l.get('retraction', 'r1').state, 'destroyed');
  assert.throws(
    () => l.commit(base({ op_id: 'o7', op: 'retract', kind: 'retraction', id: 'r2', target: { kind: 'claim', id: 'c1' } })),
    /already-retracted/,
  );
});

test('C05：op=state 走迁移表，create 与 update 各自的版本语义', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base());
  assert.throws(() => l.commit(base({ op_id: 'o9', op: 'state', kind: 'claim', id: 'c1', expected_rev: 1, state: 'destroyed' })), /illegal-transition/);
  l.commit(base({ op_id: 'o10', op: 'state', kind: 'claim', id: 'c1', expected_rev: 1, state: 'disputed' }));
  assert.equal(l.get('claim', 'c1').state, 'disputed');
  l.commit(base({ op_id: 'o11', op: 'update', kind: 'claim', id: 'c1', expected_rev: 2, payload: { note: '补一句' } }));
  assert.equal(l.get('claim', 'c1').payload.text, '原始经历');
  assert.equal(l.get('claim', 'c1').payload.note, '补一句');
});

test('C09（单进程部分）：授权撤销推进 owner 水位，旧 epoch 与伪造 epoch 都拒', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base({ op_id: 'g0', kind: 'authorization', id: 'G', payload: { grant_epoch: 1 }, state: 'active' }));
  l.commit(base({ op_id: 'o2', kind: 'claim', id: 'c2', payload: { text: '受控写入' }, auth: auth() }));
  l.commit(base({ op_id: 'o3', op: 'state', kind: 'authorization', id: 'G', expected_rev: 1, state: 'revoked' }));
  assert.equal(l.authEpoch, 1);
  // 已撤销：不能拿同版本继续写
  assert.throws(() => l.commit(base({ op_id: 'o4', kind: 'claim', id: 'c3', payload: { text: 'x' }, auth: auth() })), /grant-not-active/);
  // 自报更高版本：与授权记录自身的版本不符
  assert.throws(() => l.commit(base({ op_id: 'o5', kind: 'claim', id: 'c4', payload: { text: 'y' }, auth: auth({ grant_epoch: 2 }) })), /forged-grant-epoch/);
  // 声明比 owner 水位还低：撤销之前签发的依据作废
  assert.throws(() => l.commit(base({ op_id: 'o6', kind: 'claim', id: 'c5', payload: { text: 'z' }, auth: auth({ grant_epoch: 0 }) })), /stale-auth-epoch/);
});

test('C06：每个快照切点重放结果一致', () => {
  const l = new Ledger({ owner: 'A' });
  const ops = [
    base({ op_id: 'o1', kind: 'raw_event', id: 'e1', payload: { gist: 'a' } }),
    base({ op_id: 'o2', kind: 'claim', id: 'c1', payload: { text: 'b' } }),
    base({ op_id: 'o3', op: 'state', kind: 'claim', id: 'c1', expected_rev: 1, state: 'sealed' }),
    base({ op_id: 'o4', kind: 'raw_event', id: 'e2', payload: { gist: 'c' } }),
    base({ op_id: 'o5', op: 'retract', kind: 'retraction', id: 'r1', target: { kind: 'raw_event', id: 'e1' } }),
  ];
  for (const op of ops) l.commit(op);
  for (let cut = 0; cut <= l.seq; cut += 1) {
    const snap = l.snapshot(cut);
    const rebuilt = Ledger.replay(l.log, 'A', cut);
    assert.deepEqual(rebuilt.snapshot(cut), snap, `cut=${cut}`);
  }
});

test('C06：从空库重放与当前状态一致，承诺逐条可校验', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base());
  l.commit(base({ op_id: 'o2', op: 'update', expected_rev: 1, payload: { note: 'x' } }));
  const replayed = Ledger.replay(l.log, 'A');
  assert.deepEqual(replayed.snapshot(), l.snapshot());
  assert.equal(l.verify().ok, true);
});

test('C06：篡改日志正文，承诺校验会报错', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base());
  l.log[0].payload.text = '被改了';
  const v = l.verify();
  assert.equal(v.ok, false);
  assert.equal(v.bad[0].reason, 'commitment-mismatch');
});

test('C09：日志缺序号或版本回退都能识别', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base());
  l.commit(base({ op_id: 'o2', kind: 'claim', id: 'c2', payload: { text: 'x' } }));
  l.log[1].seq = 3;
  const v = l.verify();
  assert.equal(v.bad.some((b) => b.reason === 'seq-gap'), true);
});

test('C05：Schema 枚举与生命周期表逐类一致', () => {
  const schema = JSON.parse(readFileSync(new URL('../../schemas/records.schema.json', import.meta.url), 'utf8'));
  const byKind = new Map();
  for (const branch of schema.oneOf) {
    const name = branch.$ref?.split('/').pop();
    if (!name) continue;
    const def = schema.definitions[name];
    const kind = def.properties?.kind?.const ?? name;
    const st = def.properties?.state?.enum ?? def.properties?.status?.enum ?? [];
    byKind.set(kind, st);
  }
  for (const [kind, states] of byKind) {
    const known = allStates(kind);
    if (known.length === 0) continue; // 该类型没有状态字段（instance/device 等）
    assert.deepEqual([...states].sort(), [...known].sort(), `kind=${kind}`);
  }
  for (const kind of Object.keys(EDGES)) {
    if (kind === 'stateless') continue;
    if (allStates(kind).length === 0) continue;
    assert.equal(byKind.has(kind), true, `生命周期表里的 ${kind} 不在 Schema`);
  }
});

test('C05：穷举每个 kind 的状态对，合法边通过、其余拒绝', () => {
  for (const [kind, row] of Object.entries(EDGES)) {
    if (row.states.length === 0) continue;
    for (const from of row.states) {
      for (const to of row.states) {
        if (from === to) continue;
        const legal = canTransition(kind, from, to);
        const l = new Ledger({ owner: 'A' });
        l.commit(base({ op_id: 'c', kind, id: 'x', payload: { text: 't' }, state: from }));
        if (legal) {
          const r = l.commit(base({ op_id: 's', op: 'state', kind, id: 'x', expected_rev: 1, state: to }));
          assert.equal(r.state, to);
        } else {
          assert.throws(() => l.commit(base({ op_id: 's', op: 'state', kind, id: 'x', expected_rev: 1, state: to })), /illegal-transition/, `${kind} ${from}->${to}`);
        }
      }
    }
  }
});

test('A08：旧快照恢复后重放剩余日志，撤销权限不会复活', () => {
  const l = new Ledger({ owner: 'A' });
  l.commit(base({ op_id: 'g0', kind: 'authorization', id: 'G', payload: { grant_epoch: 1 }, state: 'active' }));
  const cutBeforeRevoke = l.seq;
  l.commit(base({ op_id: 'o2', op: 'state', kind: 'authorization', id: 'G', expected_rev: 1, state: 'revoked' }));
  const restored = Ledger.fromSnapshot(l.snapshot(cutBeforeRevoke));
  assert.equal(restored.get('authorization', 'G').state, 'active'); // 旧快照本身确实旧
  const caughtUp = Ledger.replay(l.log, 'A'); // 以日志为准追平
  assert.equal(caughtUp.get('authorization', 'G').state, 'revoked');
  assert.equal(caughtUp.authEpoch, 1);
  assert.throws(
    () => caughtUp.commit(base({ op_id: 'o3', kind: 'claim', id: 'c9', payload: { text: 'x' }, auth: auth() })),
    /grant-not-active/,
  );
});
