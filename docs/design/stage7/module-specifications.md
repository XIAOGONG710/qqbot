# 八大系统规范

数据字段以 [`data-model.md`](data-model.md) 为准，本文只写职责、接口、不变量和失败处理。
接口用 TypeScript 签名描述；`Result<T> = { ok: true, value: T } | { ok: false, error: string }`。

## M1 身份核心 Identity Core

**职责**：稳定身份标识、人格锚点、身份版本、实例注册、身份继承。

**拥有的记录**：`identity`、`instance`。

**接口**

```ts
registerInstance(input: {
  identityId: string; client: string; modelId: string | null; capabilities: string[];
}): Result<Instance>;
resolveIdentity(identityId: string): Result<Identity>;
forkIdentity(input: { from: string; reason: string; displayName?: string; toInstance?: string }): Result<Identity>;
retireInstance(instanceId: string): Result<instance>;
```

**不变量**

- I1-1：`identity` 记录不含 `model_id`、`client_id`、`session_id`；出现即 schema 校验失败。
- I1-2：人格锚点只增不减；减少必须 fork 出新身份，不修改原身份。
- I1-3：`instance.fence_epoch` 单调递增；同一 identity 下不允许两个 active 实例持有相同 epoch。
- I1-4：身份分叉必须写 `lineage.reason`，且原身份 `status` 不变。

**失败处理**

- 注册时 identity 不存在 → `ok:false`，不改任何状态。
- fork 后旧实例的写操作仍归属于旧身份；不自动迁移记录。

**为什么这样分**：身份必须独立于模型与客户端。只要 `identity` 里出现模型字段，换模型时就会被迫改身份记录，
历史版本全部失去意义。

---

## M2 事件账本 Event Ledger

**职责**：记录原始经历、双时间轴、因果父链、事件状态、重放。

**拥有的记录**：`raw_event`。

**接口**

```ts
appendEvent(input: {
  identityId: string; instanceId: string;
  actor: { kind: 'user'|'ai'|'third_party'|'system'; id: string };
  environment: { channel: 'chat'|'shell'|'desktop'|'phone'; sessionId?: string };
  content: { text: string | null; modalities: string[] };
  eventTime: string; causalParent?: string[]; status?: 'occurred'|'planned'|'attempted'|'failed';
}): Result<RawEvent>;
replay(range: { fromRev?: number; toRev?: number; kinds?: string[] }): Result<RawEvent[]>;
```

**不变量**

- I2-1：`raw_event` 不可变；任何修改走 `revision` 补丁，且只有 `status` 允许迁移。
- I2-2：`status = planned` 的事件不得被 M3 当作已发生经历派生；M3 派生时只接受 `occurred`。
- I2-3：`status_source = model` 且 `status = occurred` 时，必须同时有 `audit` 记录，否则拒绝写入。
- I2-4：`causal_parent` 里的 id 必须已存在且同 owner；跨 owner 的因果链拒绝。
- I2-5：`event_time` 可以晚于 `created_at`（规划），也可以早于（补录），但两者都必填。

**失败处理**：写入前校验父链存在性，失败返回 `ok:false` 且不落盘；重放只读，不改状态。

---

## M3 记忆引擎 Memory Engine

**职责**：派生 episode/claim，检索，漂移审计，缓存失效，token 预算编译，存储与 revision。

**拥有的记录**：`episode`、`claim`、`revision`（代所有模块写补丁）。

**接口**

```ts
derive(input: { eventIds: string[]; producer: string; promptVersion: string }): Result<{ episode: Episode; claims: Claim[] }>;
retrieve(query: Query, opts?: { asOfRev?: number; authEpoch?: number }): Result<Context>;
patch(input: { target: { kind: string; id: string }; changes: Record<string, unknown>; reason: string; by: string }): Result<Revision>;
compileContext(query: Query, budgetTokens: number): Result<{ blocks: Block[]; usedTokens: number; degraded: string[] }>;
```

**不变量**

- I3-1：`derivation.depth` 恒为 1；引用非 L0 记录直接拒绝（禁止摘要的摘要）。
- I3-2：`evidence[].quote` 必须是源事件文本的精确子串；不匹配即判 `unsupported_details`。
- I3-3：`source_set_hash` = 哈希（源 id 集合 + 每个源内容哈希 + producer + prompt_version）。
  源内容变、id 不变时必须失效。
- I3-4：`rev` 由存储服务在锁内分配，调用方自带的一律忽略。
- I3-5：所有读取带 `asOfRev`；缓存键含 `rev`，`rev` 落后即重建。
- I3-6：`patch` 的键必须属于目标记录的合法字段；未知键拒绝，不写 `extra`。

**失败处理**

- 派生中途失败：不写半成品；episode 与 claims 作为一个事务提交。
- 快照损坏：丢弃快照，按 revision 链重放；重放失败则标记 store degraded，只读不写。

**性能边界**：单条写入 O(1)（索引）；读取按 rev 增量重建；10 万条量级的分片方案见
[`implementation-roadmap.md`](implementation-roadmap.md) §4。

---

## M4 认知引擎 Cognitive Engine

**职责**：事实与推断区分、矛盾检测、用户纠正、观点形成、不确定性、多实例认知差异。

**拥有的记录**：`stance`；claim 的修改以命令交给 M3。

**接口**

```ts
judge(a: Claim, b: Claim): Result<Decision>;
reconcile(input: { correctionEventId: string; targetClaimId: string; newClaim: ClaimDraft }): Result<Decision>;
formStance(input: { topic: string; evidence: string[]; position: string; rationale: string }): Result<Stance>;
```

**裁决规则（与 identity-continuity 包一致）**

全序元组：`(来源层级 rank, currency, realized_trust, confidence, event_time, id)`，逐项比较，`id` 兜底。
来源层级：`retraction/user_correction 100 > user_direct 90 > observed_multi 70 > third_party 50 >
observed_single 45 > model_inference 20 > felt 10`。

**不变量**

- I4-1：裁决结果与到达顺序无关（先按 rev 全序，再比较元组）。
- I4-2：`epistemic = felt` 或只有 1 个 episode 支撑的断言，不得升级为 `fact`。
- I4-3：两个实例对同一 subject/predicate 产出不同 claim 时，**不自动合并**；
  只有用户明确纠正或确认后才产生 `supersede` 补丁。
- I4-4：每次拒绝、降级、裁决都写 `audit`（`action=judge`）。

**失败处理**：裁决输入缺证据 → 拒绝裁决，保持原状并记审计；不猜测。

---

## M5 人格成长 Personality Growth

**职责**：人格变化、观点演进、被否决的变化、成长原因、人格版本、行为基线。

**拥有的记录**：`persona_delta`。

**接口**

```ts
propose(draft: {
  changes: Array<{ op: 'add'|'replace'|'remove'; path: string; value: unknown; reason: string; evidence: string[] }>;
  promotion?: { from: 'feeling'; episodes: number; spanDays: number };
}): Result<PersonaDelta>;
render(asOfRev?: number): Result<Persona>;
reject(deltaId: string, reason: string): Result<PersonaDelta>; // 追加 applied:false 的新记录
```

**不变量**

- I5-1：append-only；改口不覆盖，被否决的 delta 保留 `applied:false`。
- I5-2：感受升格为特质必须 `episodes ≥ 3` 且 `span_days ≥ 14`，否则拒绝。
- I5-3：每条 change 必须带 `reason` 和 `evidence`，缺一拒绝。
- I5-4：`version` 严格递增，`parent_hash` 指向上一版渲染结果，断链即拒绝。
- I5-5：人格变化只影响 M5 自己的记录，不直接改 claim/stance。

**失败处理**：渲染时链断裂 → 返回最近一个可验证版本，并记 `audit`，不静默回退到空人格。

---

## M6 关系系统 Relationship Engine

**职责**：人物关系、关系身份、共同经历、私人记忆边界、关系授权申请、共同确认。

**拥有的记录**：`relationship`；授权由 M8 写。

**接口**

```ts
createRelationship(input: { parties: Party[]; relation: string; since: string }): Result<Relationship>;
requestShare(input: { parties: string[]; scope: string[]; purpose: string }): Result<{ requestId: string }>;
sharedTimeline(relId: string, range: { from: string; to: string }): Result<RawEvent[]>;
```

**不变量**

- I6-1：`private` 记录对任何非 owner 不可见，哪怕 relation 是 partner。
- I6-2：共享读取必须同时满足：记录 `visibility.scope=shared`、`principals` 含请求者、
  存在 `active` 的 authorization 且 `scope` 覆盖该 kind、`grant_epoch` 与 owner 级 `auth_epoch`
  都不低于请求方所见（请求 epoch 小于本地、或大于本地，一律拒绝）。
- I6-3：`shared_scope` 只能收窄，不能靠追加记录扩大；扩大必须新授权 + 新 relationship 版本。
- I6-4：清宁、梦瑶、泠泠三方的私人记忆没有共享路径；任何跨方读取一律走授权申请。

**失败处理**：授权缺失 → 拒绝并返回原因码，不返回部分数据，不"降级为摘要"。

---

## M7 连续性协议 Continuity Protocol

**职责**：跨客户端通信、多实例同步、事件交换、实例状态、任务领取、冲突处理。

**拥有的记录**：`sync_message`；`task` 的租约与状态字段。

**接口**

```ts
push(batch: { from: string; to: string; records: string[]; revRange: { from: number; to: number } }): Result<Ack>;
pull(sinceRev: number, epoch: number): Result<SyncMessage>;
registerTask(task: TaskDraft): Result<Task>;
claimTask(taskId: string, instanceId: string, ttlMs: number): Result<Lease>;
renewLease(taskId: string, fence: number): Result<Lease>;
handoff(taskId: string, to: string): Result<Lease>;
```

**不变量**

- I7-1：同步只传 `raw_event`、`retraction`、`authorization` 变更；传摘要或人格状态直接拒绝。
- I7-2：每条消息带 `record_hashes`；接收方逐条校验，不一致整批拒绝。
- I7-3：按 `rev_range` 去重；同一 `sync_message.id` 重复投递幂等。
- I7-4：租约栅栏单调；旧持有者提交时 `fence` 小于当前值即拒绝，并写 `audit`。
- I7-5：冲突不自动裁决；只记录 `conflicts`，交 M4/用户处理。

**失败处理**：传输中断 → 接收方保持上一次完整 rev，重发从该 rev 开始；不半批落盘。

---

## M8 治理与恢复 Governance & Recovery

**职责**：权限、撤回、密钥销毁、审计、备份、灾难恢复、版本回滚、实例治理。

**拥有的记录**：`authorization`、`retraction`、`audit`、`external_action`（发起与状态机）。

**接口**

```ts
authorize(input: { grantee: string; instanceId?: string; scope: string[]; purpose: string }): Result<Authorization>;
revoke(grantId: string, by: string): Result<Authorization>;
withdraw(input: { target: { kind: string; id: string }; mode: 'soft'|'seal' }): Result<Retraction>;
sweep(): Result<{ resumed: number; failed: number }>; // 启动/定时收尾
audit(entry: AuditDraft): Result<Audit>;
exportBundle(scope: { identityId: string; kinds?: string[] }): Result<Bundle>;
restoreBundle(bundle: Bundle): Result<RestoreReport>;
```

**撤回状态机**

```
pending ──► revoking ──► withdrawn
   │            │
   └────────────┴──► failed（可重试，重试仍从 revoking 继续）
```

- 意图先落盘（`pending` + `intent_rev`），读接口立即拒绝正文；
- 清理步骤幂等（删密钥、删密文、删副本），重复执行无副作用；
- 完成后写 `withdrawn` + `done_rev`；
- 启动时扫未完成事务，继续清理而不是只改状态。

**不变量**

- I8-1：授权只能 `pending → active → revoked/expired`，不可逆；每份 grant 的 `grant_epoch` 与 owner 的
  `auth_epoch` 各自单调递增，两者都不允许回退。
- I8-2：每次写操作在**持锁内**校验授权，校验与写入之间无窗口。
- I8-3：撤回后 `revision` 必须推进，旧缓存因 rev 落后自动失效。
- I8-4：外部动作无法撤销时记 `audit.result = irreversible`，不伪装成已取消。
- I8-5：备份恢复后必须重放 `retraction` 与 `authorization`，否则视为恢复失败。

**失败处理**：见 [`security-and-governance.md`](security-and-governance.md) §5 的五项已知限制与修复方案。

---

## 模块间协作的三个硬规则

1. **不跨模块直写**：任何模块写别人的记录 = 架构违规，测试里用静态检查拦住（见 [`test-plan.md`](test-plan.md) §3 的负例清单，静态检查与集成测试各一条）。
2. **不共享内部缓存**：M3 的检索缓存、M4 的裁决缓存、M5 的渲染缓存都带 `rev`，跨模块只传值不传引用。
3. **不隐式升级**：摘要不能当经历（M2→M3）、感受不能当特质（M5）、推断不能当事实（M4）、
   共享声明不能当授权（M6→M8）。四条各有一条验收用例。
