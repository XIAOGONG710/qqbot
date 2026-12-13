# 跨实例通信协议

- 版本：stage7-proto-1（2026-12-13）
- 依赖：记录格式见 [`data-model.md`](data-model.md) §3.14；写入权见 [`architecture.md`](architecture.md) §3
- 状态：协议设计完成，实现与真机验证未开始

## 1. 设计原则

1. **只同步有确定语义的记录**：`raw_event`、`retraction`、`authorization`。
   摘要、立场、人格状态一律不同步，接收方自己重算。
2. **幂等优先**：任何消息重复投递结果相同；去重靠 id，不靠时间窗。
3. **先校验后落盘**：哈希不符、epoch 过期、rev 断档，整批拒绝，不做部分写入。
4. **顺序由 rev 决定**：不依赖发送方时钟；`rev` 是每个 owner 内的全序。
5. **失败可重放**：接收方始终保留"最后一个完整 rev"，重发从那里继续。

## 2. 参与者与注册

| 角色 | 说明 | 认证方式（设计） |
| --- | --- | --- |
| 实例 | 一个运行中的客户端进程 | 注册时由 M1 分配 `instance_id` + 配对密钥 |
| 网关 | 多机场景下的同步中转 | 只转发不解析正文；校验消息签名 |
| 存储 | 每个身份一份记录库 | 只接受持锁写入 |

**注册流程**

```
1. 实例 → M1: registerInstance({ identityId, client, modelId, capabilities, proof })
2. M1 校验 proof（首次用一次性配对码，之后用实例密钥签名）
3. M1 写 instance 记录，返回 { instanceId, fenceEpoch, syncToken }
4. 后续请求带 syncToken，M1 每次校验 fenceEpoch 不小于记录值
```

**多实例冲突的注册规则**：同一 identity 允许多实例并存；`fence_epoch` 不共享，由各自注册时分配。
任务租约的栅栏另有一套（`task.lease.fence`），两者不混用。

## 3. 同步消息

消息体即 `sync_message` 记录（见 [`data-model.md`](data-model.md) §3.14），传输层再包一层：

```json
{
  "protocol": "s7-sync/1",
  "message": { "kind": "sync_message", "id": "sy_...", "...": "..." },
  "signature": "ed25519:...",
  "encrypted_body": null
}
```

- `records` 只放 id；正文在 `body` 通道按 id 取，受授权约束。
- `record_hashes` 是 `{id: sha256(canonical(record))}`，接收方逐条复算。
- `encrypted_body` 用于跨机传输：正文用接收方公钥加密，网关看不到明文。
- 单条消息上限 512 条记录 / 4 MB；超限拆批，批间用 `rev_range` 衔接。

## 4. 同步流程

### 4.1 拉取

```
B → A: pull({ sinceRev: 120, epoch: 3 })
A: 校验 B 的授权（B 的 identity 与 scope）
A: 取 rev > 120 的 raw_event / retraction / authorization 变更
A: 打包 sync_message，计算哈希，签名
B: 校验签名 → 校验哈希 → 按 id 去重 → 按 rev 排序 → M2.append（幂等）
B: 记录 appliedRev = max(rev)
```

**断档处理**：B 发现 `rev_range.from > appliedRev + 1`，说明中间有缺失，回退到 `appliedRev` 重新拉取，
不跳过缺口。

### 4.2 推送

与拉取对称。推送方必须先在本地把记录提交到自己的存储，再发消息；不接受"先发后存"。

### 4.3 广播（授权与撤回）

`authorization` 变更和 `retraction` 用广播，接收方立即应用：

- 授权撤销：接收方把本地缓存的 epoch 提升，任何旧 epoch 的写入在下一次校验时被拒。
- 撤回：接收方把目标记录标记为不可读，并**继续执行本地清理**（密钥可能在本机）。

## 5. 任务领取与交接

```
claimTask(taskId, instanceId, ttl):
  锁内：若 task.state ∈ {open, failed} 或租约已过期 →
        task.state = leased; lease = { holder, fence: ++counter, expires_at: now + ttl }
  否则返回当前租约信息，不抢

renewLease(taskId, fence): 锁内校验 fence 等于当前值且未过期，延长 expires_at

handoff(taskId, to): 锁内把 holder 改成 to，fence + 1；旧持有者的后续提交被拒
```

**规则**

- 租约到期不自动续；需要续就显式调用，避免"僵尸任务永远持有"。
- 旧持有者提交结果时，`fence` 小于当前值 → 拒绝，写 `audit.result = denied`。
- 任务结果提交必须重新校验授权（不沿用领取时的授权快照）。

## 6. 断线恢复

| 场景 | 恢复方式 |
| --- | --- |
| 实例崩溃 | 重启后读本地 `appliedRev`，从该 rev 拉取；未完成任务租约到期后可被领取 |
| 网络中断 | 重连后从 `appliedRev` 继续；不做增量猜测 |
| 网关丢消息 | 消息幂等；接收方发现 rev 断档会要求重发整段 |
| 实例长时间离线 | 离线期间的授权撤销/撤回仍会在重连时生效，因为它按 rev 重放 |

**注意**：离线实例在本地可能继续用旧授权写；重连后这些写入要按当时的 epoch 重新校验，
不满足的标记为 `pending_review`，不直接删除（用户的输入不能因为授权变更而静默丢失）。

## 7. 多实例不同理解的处理

1. 两个实例各自从相同 `raw_event` 派生，得到不同 `claim`。
2. 两条 claim 都保留，各自带 `creator.instance_id`。
3. M4 发现冲突 → 分类 → 若是 `genuine_contradiction`，进裁决；裁决结果是一条 `revision` 补丁指向胜者。
4. 没有用户确认前，**不生成"共同事实"**。所谓共同事实 = 双方都读到同一条 `claim` 记录，
   而不是"两个实例各说各话但被系统当成一致"。

**验收**：同一批事件在两个实例上派生，允许 claim 集合不同；但两边对同一条 claim 的
`evidence` 和 `derivation.source_set_hash` 必须一致，否则视为派生实现不一致。

## 8. 跨模型一致性验收

不要求不同模型回答相同，要求它们能正确解释共同经历：

| 检查项 | 通过标准 |
| --- | --- |
| 身份解释 | 换模型后能说出 persona_anchors 与最近三条人格变化及原因 |
| 经历解释 | 能引用至少一条 `raw_event` 原文，并说明来源 |
| 观点来源 | 能说出某条 `stance` 基于哪些证据、何时形成 |
| 区分事实与推断 | 对 `epistemic` 不同的 claim 表述不同确定性 |
| 拒绝编造 | 问到不存在的经历时回答"没有记录"，不从摘要里编 |

以上五项是**行为验收**，不是单元测试；实现方式见 [`test-plan.md`](test-plan.md) T-09。

## 9. 安全约束

- 传输签名：实例密钥签名；网关只验签名不转发未签名消息。
- 正文加密：跨机时正文单独加密，密钥按接收方公钥封装。
- 授权检查在接收方再做一次：发送方的授权声明不作数。
- 重放保护：`sync_message.id` + `rev_range` 去重；过期 epoch 的消息丢弃并记审计。
- **未验证**：签名算法、密钥轮换、网关被攻破后的影响，均未实现也未测试（[`risk-register.md`](risk-register.md) R-03）。

## 10. 已知限制

1. 没有真实第二台机器验证；同机多进程只覆盖了锁与栅栏。
2. 没有时钟同步方案；协议不依赖时钟，但租约过期判断依赖本地时钟，跨机偏差会提前/延后过期。
3. 冲突只做记录，不做自动合并；大量冲突时需要人工介入。
4. 正文加密依赖公钥基础设施，当前设计只给了占位，没有密钥分发实现。
