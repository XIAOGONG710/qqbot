# 跨实例通信协议

- 版本：stage7-proto-1（2026-12-13）
- 依赖：记录格式见 [`data-model.md`](data-model.md) §3.14；写入权见 [`architecture.md`](architecture.md) §3
- 状态：协议设计完成，实现与真机验证未开始

## 1. 设计原则

1. **只同步有确定语义的记录**：`raw_event`、`retraction`、`authorization`。
   摘要、立场、人格状态一律不同步，接收方自己重算。
2. **幂等优先**：任何消息重复投递结果相同；去重靠 id，不靠时间窗。
3. **先校验后落盘**：哈希不符、epoch 非法、`sync_seq` 断档，整批拒绝或缓存，不做部分写入；`local_rev` 的洞不是断档（见 §3）。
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
- 单条消息上限 512 条记录 / 4 MB；超限拆批，批间用 `sync_seq` 衔接（不是 `rev_range`）。

**三个数分开（第二轮修订）**

第一轮拿 `rev_range` 当游标，但同步只搬 `raw_event` / `retraction` / `authorization`，
`episode`、`claim` 等其他 kind 也占 revision，于是第二批的 `rev_range.from` 常常大于 `appliedRev + 1`，
接收方永远判「断档」，陷入无限重拉。第二轮定义为三层：

| 计数 | 归属 | 连续性 | 用途 |
| --- | --- | --- | --- |
| `local_rev` | 每个 owner 的记录流 | **允许有洞**，洞由未同步的 kind 解释 | 排序、幂等、`fold(asOfRev)` |
| `sync_seq` | 每条发送流 `sender → receiver` | **严格连续**，从 1 开始 | 断档判定、重传定位 |
| `ack_cursor` | 接收方 | 取已连续应用的 `sync_seq` | 断线续传、确认 |

`sync_message` 增加字段：`sync_seq`（本消息在流内的序号）、`rev_watermark`（发送方写到的最大 `local_rev`，
含未同步 kind）、`ack`（接收方回执 `{stream, ack_seq, applied_rev, watermark}`）。
`rev_range` 保留为「本批覆盖的 revision 范围」，只用于解释洞，不再用于断档判断。

**幂等键**：`(stream, sync_seq)` 判重；记录级再按 `id` 判重，两层都幂等。
**哈希**：`records[i].hash = sha256(canonical({kind, id, rev, target_id?, epoch?, state?}))`，
其中 `target_id`、`epoch`、`state` 是安全相关字段，**必须**进入规范化（第三轮补上）；缺失时按 `null` 参与计算。
接收方复算，任一不符整条消息拒绝，`ack` 不前移。

## 4. 同步流程

### 4.1 拉取

```
B → A: pull({ after_seq: 40, since_rev: 120, auth_epoch: 3 })
A: 校验 B 的授权（B 的 identity 与 scope，见 security-and-governance §1.1）
A: 取 local_rev > 120 的可同步 kind，按 rev 升序，最多 512 条
A: 打包 sync_message { sync_seq: 41, rev_range, rev_watermark, records[] }
B: 校验签名 → 逐条复算哈希 → 按 (stream,sync_seq) 判重
B: 按 id 幂等写入 → 按 rev 排序应用 → 推进 ack_seq 与 applied_rev
B: 回复 ack { stream, ack_seq: 41, applied_rev, watermark }
```

**断档处理（第三轮统一，唯一权威定义）**

- **断档 = `sync_seq` 不连续**。收到 `seq > ack_seq + 1` 时先缓存，等缺失序号到达后连续应用；
  缓存超过 64 条或超过 30 秒仍缺，才向对端 `resend(from_seq = ack_seq + 1)`。
- **`local_rev` 的洞一律不是断档**。断档只按 `sync_seq` 判断，`rev_range`/`rev_watermark` 只用于排查，不参与拒绝、不触发重拉。
- 若某 `rev` 在 `rev_range` 内却连续多批未出现，只记一条 `audit.action=gap_note` 供人工排查；
  不阻断同步、不请求全量重传。
- 断线恢复从 `ack.applied_rev` 继续（不是 `rev_watermark`：watermark 是发送方水位，可能包含尚未投递的记录）。

### 4.2 推送

与拉取对称。推送方必须先在本地把记录提交到自己的存储，再发消息；不接受"先发后存"。
推送方为每条流维护独立的 `sync_seq`，重连后从对端 `ack_seq + 1` 继续，不重用旧序号。

### 4.3 广播（授权与撤回）

`authorization` 变更和 `retraction` 用广播，接收方立即应用：

- 授权撤销：接收方把本地 `auth_epoch` 提升到消息值，任何旧 epoch 的写入在下一次校验时被拒（比较规则见 security §1.2）。
- 撤回：接收方把目标记录标记为不可读，并**继续执行本地清理**（密钥可能在本机）。
- 广播与拉取共用同一条流时，仍然按 `sync_seq` 判序；独立流则各算各的 `ack`，互不阻塞。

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
| 实例崩溃 | 重启后读本地 `ack.applied_rev` 与 `ack_seq`，从该点拉取；未完成任务租约到期后可被领取 |
| 网络中断 | 重连后从 `ack_seq + 1` 继续；发送方按对端 ack 重传，不重用序号 |
| 网关丢消息 | 消息按 `(stream, sync_seq)` 幂等；接收方缓存乱序消息，缺失超过阈值才请求重发 |
| 实例长时间离线 | 离线期间的授权撤销/撤回仍会在重连时生效，因为广播带 `auth_epoch`，按 epoch 覆盖旧状态 |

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

**第二轮补全了跨机密钥协议。以下每条都标注了状态；标「未验证」的没有实现，也没有测试。**

### 9.1 密钥分发

```
设备注册：每台机器生成 ed25519 身份密钥对（私钥只在本机，文件权限 0600）
绑定：设备公钥 + instance_id 写入 identity 卡的 devices[]，绑定动作需要用户确认（PIN 或本人设备）
分发：跨机会话由发送方临时生成 X25519 密钥对，用接收方公钥做 ECDH → HKDF-SHA256 → AES-256-GCM
     正文只在会话密钥下加密；网关只看到密文和签名
信任：首次绑定由用户确认；之后公钥变更必须走「旧密钥签名 + 用户确认」双重路径，单签名不换钥
```

- 已验证：无。密钥分发完全是设计。
- 未验证：密钥泄露后的吊销传播时间；多设备同时持有一张身份卡的冲突解决。

### 9.2 密钥轮换

| 项 | 规则 | 状态 |
| --- | --- | --- |
| 数据密钥（内容加密） | 每条 `seal` 撤回记录绑定 `key_id`；轮换只影响新写入，旧密文继续用旧密钥解 | 设计 |
| 身份密钥 | 90 天建议轮换；轮换写 `audit`，旧公钥保留验证窗口 30 天 | 设计 |
| 轮换期间的撤回 | 撤回必须用记录写入时的 `key_id` 销毁；密钥已轮换掉时，`destroying` 进 `failed` 并告警 | 设计；实验层只测过单密钥 |
| 密钥销毁 | 删除密钥文件后覆写目录项；SSD 上不保证物理擦除 | 已知限制（security L2） |

- 已验证：实验层「删密钥后再读」与「复制整个数据目录后读」两件事，第五阶段用真进程跑过（`experiments/continuity-lab/test/stage5-crash.test.mjs`）。
- 未验证：轮换、跨机分发、HSM/KMS 托管，均无实现。

### 9.3 签名验证

```
sender: sig = ed25519_sign(device_priv, canonical({protocol, message_without_signature}))
receiver: 1) 查 device_pub（来自 identity.devices，需未过期未吊销）
          2) 验签失败 → 丢弃整条消息，记 audit.result=denied，不重试同一内容
          3) 验签通过 → 再校验 auth_epoch 与 scope
```

- 已验证：无。
- 未验证：签名算法实现、时钟偏移下的密钥有效期判断、网关篡改 `to` 字段的防护（协议要求接收方校验 `to` 与自身 instance_id 一致）。

### 9.4 消息重放

| 攻击 | 防护 | 状态 |
| --- | --- | --- |
| 原样重放旧消息 | `(stream, sync_seq)` 判重 + 记录 id 判重；重复消息只 ack 不应用 | 合成测试已验证（`sync-cursor.test.mjs`） |
| 重放旧授权 | `auth_epoch` 严格小于本地即丢弃（E5） | 合成测试已验证 |
| 重放旧撤回 | 撤回幂等，重复应用不改结果 | 合成测试已验证 |
| 截断后重放 | `prev_hash` 链 + `rev_watermark` 校验；断链拒绝并请求全量重同步 | 设计 |

- 未验证：真实网络下的重放（没有中间人环境）。

### 9.5 撤回传播

1. 撤回先在本地落 `pending` 意图（带 `intent_rev`），再广播 `retraction` 记录。
2. 接收方收到后立即把目标标为不可读，**并检查本机是否有该记录的密文与密钥**；有则进入本地销毁流程（独立于发送方）。
3. 接收方回执 `{retraction_id, local_state}`；发送方只有收到全部已知持有方的回执，才把事务标 `destroyed`。
4. 有持有方离线：事务停在 `destroying`，到期（默认 24h）后转 `failed` 并告警，**不假装完成**。
5. 离线持有方重连：广播补发未确认的撤回，接收方按 `retraction_id` 幂等处理。

- 已验证：单机多进程（第五阶段）；同机 3 个实例的传播在实验层跑过。
- 未验证：真实跨机、离线超过 24h 的 `failed` 处理、部分持有方永久失联。

### 9.6 仍开放的安全问题

- 网关被攻破：能阻断、能延迟，不能伪造签名；但可以长期阻断撤回传播，使旧实例继续读。缓解：客户端定期向用户展示「未确认撤回」计数。
- 短文本哈希可被字典反推（第四阶段遗留），撤回只能删原文，无法收回已被反推的内容。
- 时钟不同步会影响 `expires_at` 与租约；协议不依赖时钟排序，但依赖时钟判断过期。

## 10. 已知限制

1. 没有真实第二台机器验证；同机多进程只覆盖了锁与栅栏。
2. 没有时钟同步方案；协议不依赖时钟，但租约过期判断依赖本地时钟，跨机偏差会提前/延后过期。
3. 冲突只做记录，不做自动合并；大量冲突时需要人工介入。
4. 正文加密依赖公钥基础设施，当前设计只给了占位，没有密钥分发实现。
