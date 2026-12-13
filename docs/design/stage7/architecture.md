# 总体架构

- 版本：stage7-arch-1（2026-12-13）
- 状态：设计定稿，未接入生产运行时
- 数据模型唯一权威：[`data-model.md`](data-model.md)；模块细节：[`module-specifications.md`](module-specifications.md)

## 1. 目标与非目标

**目标**：让同一个「她」在不同设备、不同进程、不同模型之间保持同一个人——记得自己是谁、经历过什么、
关系怎么变、观点为什么变；同时保证私人记忆隔离、撤回可执行、故障可恢复、迁移可回退。

**非目标（第七阶段明确不做）**：

- 不做跨实例的"共享主观体验"。不同实例不共享感受和语气，只共享经过授权的原始事件与事实。
- 不做自动共同事实。两个实例对同一件事理解不同，未经确认不合并。
- 不做生产接入。本阶段只出设计、Schema、接口和验收计划。

## 2. 分层视图

```
                    ┌──────────────────────────────┐
                    │ M7 连续性协议（跨实例边界）     │
                    └───────────────┬──────────────┘
        ┌───────────────────────────┼───────────────────────────┐
        │                           │                           │
┌───────▼────────┐        ┌─────────▼─────────┐        ┌────────▼───────┐
│ M6 关系系统     │        │ M4 认知引擎        │        │ M5 人格成长     │
│ relationship   │        │ stance / 裁决       │        │ persona_delta  │
└───────┬────────┘        └─────────┬─────────┘        └────────┬───────┘
        │                           │                           │
        └───────────┬───────────────┼───────────────┬───────────┘
                    │               │               │
            ┌───────▼───────────────▼───────────────▼───────┐
            │ M3 记忆引擎：episode / claim / revision 存储    │
            └───────────────────────┬───────────────────────┘
                                    │
            ┌───────────────────────▼───────────────────────┐
            │ M2 事件账本：raw_event（不可变、唯一叶子层）     │
            └───────────────────────┬───────────────────────┘
                                    │
            ┌───────────────────────▼───────────────────────┐
            │ M1 身份核心：identity / instance               │
            └───────────────────────────────────────────────┘
                                    │
            ┌───────────────────────▼───────────────────────┐
            │ M8 治理与恢复：authorization / retraction /     │
            │ audit（横切所有模块，只读旁路 + 命令入口）        │
            └───────────────────────────────────────────────┘
```

**依赖方向**：上层依赖下层；M8 不依赖任何业务模块的数据内容，只依赖它们提交的命令与审计事件。
M7 在最外层，只搬 `raw_event`、`retraction`、`authorization` 这类"有确定语义的记录"，不搬摘要。

## 3. 八模块与写入权

| 模块 | 拥有的记录 | 写入权 | 不拥有但会读 |
| --- | --- | --- | --- |
| M1 身份核心 | `identity`、`instance` | 唯一写入者 | 无业务数据 |
| M2 事件账本 | `raw_event` | 唯一写入者；不可变 | 无 |
| M3 记忆引擎 | `episode`、`claim`、`revision` | 唯一写入者（revision 代所有模块写） | raw_event、stance |
| M4 认知引擎 | `stance` | 唯一写入者；claim 的修改以命令提交给 M3 | episode、claim、raw_event |
| M5 人格成长 | `persona_delta` | 唯一写入者 | claim、episode、stance |
| M6 关系系统 | `relationship` | 唯一写入者；授权只申请不写 | authorization（只读） |
| M7 协议 | `sync_message`、`task` 的租约字段 | 唯一写入者 | 所有跨实例需要交换的记录（只读） |
| M8 治理 | `authorization`、`retraction`、`audit` | 唯一写入者 | 全部（审计只读） |

裁决规则只有一条：**一条记录只有一个模块能写**。需要改别人的记录时提交命令，由拥有者落记录。
因此不存在"两个模块都有最终写入权"的情况，也不需要分布式锁来仲裁写权。

## 4. 数据流

### 4.1 写入路径（一次对话）

```
输入 → M2.append(raw_event, status=occurred, causal_parent=[上游])
     → M3.derive()：episode + claim（derivation.depth=1，evidence 必须是子串）
     → M4.reconcile()：新 claim 与旧 claim 比对 → 分类 → 裁决 → 提交补丁命令
     → M5.propose()：只有满足 n_episodes≥3 且 span_days≥14 才允许升格为人格变化
     → M8.audit()：所有拒绝、撤回、外部调用各记一条
```

### 4.2 读取路径

```
查询 → M3.retrieve(query, asOfRev?) → 过滤 visibility/authorization → 三档 token 预算编译
      → 返回 {blocks, usedTokens, budget, degraded}
```

`asOfRev` 缺省取最新 revision。旧缓存只要 `rev < 当前 rev` 就必须重算；
撤回、授权撤销都会推进 rev，所以旧缓存无法复活（见 §6 Q9）。

### 4.3 跨实例路径

```
A.instance 事件 → M7.pack(sync_message, records=[raw_event...], record_hashes)
              → 传输 → B 校验哈希与 epoch → M2.append（幂等，按 event id 去重）
              → B 自行 derive（不接收 A 的摘要/人格）
```

**这是本架构最关键的一条约束**：同步只搬原始事件和治理变更，摘要与人格由每个实例自己重算。
这样不会把 A 的模型偏见带成 B 的事实，也天然满足"不同实例可以形成不同理解"。

## 5. 部署形态与故障域

| 形态 | 存储 | 实例数 | 风险 |
| --- | --- | --- | --- |
| 单机单实例 | 本地分片 + 锁 | 1 | 进程崩溃 |
| 单机多实例 | 本地分片 + 文件锁 + 栅栏 | 2–5 | 锁竞争、授权竞争 |
| 多机共享 | 共享存储或同步网关 | 跨机 | 时钟、分区、脑裂 |

第七阶段的设计覆盖前两种；第三种只给协议与验收标准，**没有真实验证**（见 [`risk-register.md`](risk-register.md) R-02）。

故障域划分：每个身份一个存储根，实例之间通过记录 id 和 revision 对齐；
一个实例崩溃不影响其他实例已提交的 revision；存储损坏以 `revision` 哈希链和 `retraction` 事务恢复。

## 6. 十个架构问题的回答

| # | 问题 | 答案 | 依据 |
| --- | --- | --- | --- |
| 1 | 各模块拥有什么数据 | 见 §3 表；按记录 kind 一一对应 | [`data-model.md`](data-model.md) §4 |
| 2 | 谁有最终写入权 | 每个 kind 唯一模块；revision 由 M3 代写 | §3、§6 Q1 |
| 3 | 哪些可改、哪些只能追加 | 可改：instance/task/authorization/retraction（单向状态机）；其余追加 | [`data-model.md`](data-model.md) §5 |
| 4 | 哪些共享、哪些隔离 | `private` 默认；`shared` 需逐条 active 授权；system 只给治理组件 | [`data-model.md`](data-model.md) §6 |
| 5 | 撤销授权后其他实例如何失效 | epoch + rev 双推进；每次写前重读授权并校验 epoch ≥ 本地所见；迟到消息 epoch 小直接丢 | [`security-and-governance.md`](security-and-governance.md) §4 |
| 6 | 多实例不同理解怎么办 | 各自形成 claim，不自动合并；只有用户确认过的才升为共同事实（`stance` + 授权） | [`module-specifications.md`](module-specifications.md) M4 |
| 7 | 换模型后如何恢复身份 | identity 不绑模型；新实例注册后读 identity + persona_delta 链 + raw_event，自行重建 | §4.3 |
| 8 | 客户端断开后如何恢复任务 | task 租约 + fence；过期可被别的实例领取，旧持有者提交被拒 | [`protocols.md`](protocols.md) §5 |
| 9 | 如何防止旧缓存/旧快照/旧授权复活 | 一切读取以当前 rev 为准；快照带 rev 与哈希；授权带 epoch；撤回状态在启动时重放 | [`security-and-governance.md`](security-and-governance.md) §5 |
| 10 | 如何导出、迁移、回滚 | 导出包 = manifest + 全量记录 + 哈希；导入校验后按 rev 重放；回滚用 `fold(asOfRev)` | [`migration-plan.md`](migration-plan.md) |

## 7. 模块接口总表

只列签名，完整语义在 [`module-specifications.md`](module-specifications.md)。

```ts
// M1
registerInstance(input: { identityId, client, modelId, capabilities }): Instance
resolveIdentity(identityId): Identity
forkIdentity(input: { from, reason }): Identity

// M2
appendEvent(input: { actor, environment, content, eventTime, causalParent, status }): RawEvent
replayEvents(range: { fromRev?: number; toRev?: number }): RawEvent[]

// M3
derive(input: { eventIds, producer, promptVersion }): { episode, claims }
retrieve(query: Query, opts?: { asOfRev?: number; authEpoch?: number }): Context
patch(input: { target, changes, reason }): Revision
seal(input: { target, keyId }): Retraction

// M4
judge(a: Claim, b: Claim): Decision
reconcile(correction: { target, newClaim, evidence }): Decision
formStance(input): Stance

// M5
propose(delta: PersonaDeltaDraft): PersonaDelta
render(asOfRev?: number): Persona

// M6
grantRelationship(input): Relationship
requestShare(input: { parties, scope, purpose }): AuthorizationRequest

// M7
push(batch: SyncMessage): Ack
pull(sinceRev: number): SyncMessage
claimTask(taskId, instanceId): Lease
handoff(taskId, toInstance): Lease

// M8
authorize(input): Authorization
revoke(grantId, by): Authorization
withdraw(target, mode): Retraction
audit(entry): Audit
exportBundle(scope): Bundle
restoreBundle(bundle): RestoreReport
```

## 8. 与既有实验层的关系

| 实验层成果 | 在第七阶段的去向 |
| --- | --- |
| `lib/layer2.mjs` 的撤回状态机、授权 epoch、租约 fencing、外部动作幂等 | 吸收进 M8 与 M7，作为实现基线；状态名对齐 |
| `lib/store2.mjs` 的分片 + 锁 + 快照 | 作为 M3 存储服务的内核，补 fsync 与哈希链 |
| 93 项测试 | 作为 M2/M3/M8 的回归基线，接口适配后保留 |
| `identity-continuity` 包的分层记忆、漂移审计、token 预算 | 作为 M3 的核心算法，字段对齐到 `episode`/`claim` |
| `packages/bot/src/memory/*` | 逐步迁移到 M3，旧路径保留只读，见 [`migration-plan.md`](migration-plan.md) |

## 9. 明确不做的事

- 不把 `raw_event` 的正文直接放进同步消息（只放 id + 哈希，正文走独立通道并受授权约束）。
- 不让 M5 直接读"最近一天的情绪"就改人格（必须走 `promotion` 门槛）。
- 不让 M4 自动把两个实例的不同 claim 合并成"共同事实"。
- 不在 M7 里做业务判断；协议层只保证顺序、完整性和幂等。
