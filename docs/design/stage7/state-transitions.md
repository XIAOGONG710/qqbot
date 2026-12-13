# 状态迁移规则（第二轮补充）

- 状态：**设计**；`retraction` 的状态机在实验层有实现，其余只有规则
- 依据：[`revision-model.md`](revision-model.md)（状态机记录的写法）、[`module-specifications.md`](module-specifications.md)（各模块职责）

每条迁移都写四件事：**允许的前态 → 后态**、**触发者**、**副作用**、**审计与 revision**。
未列出的迁移一律拒绝（写入端返回 `invalid_transition`，不静默忽略）。

## 1. raw_event

正文不可变；只有「可读性」随撤回变化，不引入 `state` 字段。

| 迁移 | 触发 | 副作用 | 审计 / revision |
| --- | --- | --- | --- |
| （无）写入 | M2 ingest | 追加记录，分配 `rev` | `op=create` |
| `readable` → `retracted` | 收到/本地发起 `retraction` | 读取接口立即拒绝正文；密钥销毁按 retraction 状态机走 | 状态由 retraction 记录派生，不写 raw_event 本身 |

- 不允许对 raw_event 做 `update` 补丁；要改标签/可见性，追加一条元数据记录。
- 重复撤回：命中同一 `retraction_id`，幂等，不再推进 revision。

## 2. claim

| 前态 | 后态 | 触发 | 副作用 | 审计 |
| --- | --- | --- | --- | --- |
| — | `active` | M4 派生 | `evidence`、`derivation` 必填 | `op=create` |
| `active` | `superseded` | 新 claim 覆盖 | 写 `superseded_by`，旧 claim 仍可追溯 | `op=state` + `audit.action=judge` |
| `active` | `disputed` | 发现真实矛盾 | 进入裁决队列 | `op=state` |
| `active`/`disputed` | `retracted` | 用户撤回证据或明确否认 | 不可读 | `op=state` + retraction |
| `active` | `sealed` | 用户要求「不再参与派生、但保留可读」 | 冻结：新派生不得引用，读取仍可见 | `op=state` + `audit.action=seal` |
| `disputed` | `active` | 裁决判定其为胜者 | 败者转 `superseded` | `op=state` + `audit.action=judge` |

- `superseded` 不自动转回 `active`；要恢复只能新建 claim 并引用旧的。
- `sealed` 是软撤回的终态，不能再转 `retracted`；要彻底撤回，对来源 `raw_event` 发 retraction，claim 随之转 `retracted`。
- 状态迁移必须带 `reason` 与 `decided_by`；缺失则拒绝。

## 3. episode

| 前态 | 后态 | 触发 | 副作用 | 审计 |
| --- | --- | --- | --- | --- |
| — | `active` | M3 场景摘要生成 | 绑定 `source_refs`、`time.range` | `op=create` |
| `active` | `superseded` | 新摘要覆盖（同窗口） | 保留旧版供审计 | `op=state` |
| `active` | `retracted` | 源事件被撤回 | 摘要不可读，不重算其他摘要 | `op=state` + retraction |

- episode 不允许 `update` 正文；改摘要 = 新建 + supersede。
- `source_refs` 中任一被撤回，episode 必须转 `retracted`（级联规则由 M8 执行，不在读取时懒判断，
  否则离线实例会读到已撤回的摘要）。

## 4. authorization

```
pending ──user_confirm──> active ──revoke──> revoked
   │                        │
   └──expired_at 到──> expired <──到期──┘
```

| 前态 | 后态 | 触发 | 副作用 | 审计 |
| --- | --- | --- | --- | --- |
| — | `pending` | 用户发起授权 | owner `auth_epoch` +1；本 grant `grant_epoch`=1 | `op=create` |
| `pending` | `active` | 用户确认（PIN/本人设备） | 同 | `op=state` + `audit.action=authorize` |
| `pending` | `revoked` | 用户取消 | owner `auth_epoch` +1；本 grant `grant_epoch` +1 | `op=state` |
| `active` | `revoked` | 用户撤销 | owner `auth_epoch` +1；本 grant `grant_epoch` +1；所有使用该 grant 的实例下次校验失败 | `op=state` + `audit.action=revoke` |
| `active` | `expired` | `expires_at` 到期（读取时判断并落状态） | 同 revoked，但 `audit.result=expired` | `op=state` |
| `revoked`/`expired` | 任意 | — | 拒绝；重复撤销幂等返回原记录 | 无新 revision |

- owner 级 `auth_epoch` 存在 `identity` 上，grant 级 `grant_epoch` 存在每条 `authorization` 上；两者分开计数，**不存在全局 revoked 布尔**。

- 只有用户（owner）能撤销；实例只能拒绝使用，不能代撤销。
- `revoked` 是终态；要重新授权必须新建 grant，`auth_epoch` 继续递增。
- 撤销与写入并发：撤销的 `auth_epoch` 在锁内提交，之后任何 `presented.auth_epoch` 小于它都拒绝（security §1.2 E4）。

## 5. retraction（撤回事务）

```
pending ──intent_written──> revoking ──ciphertext_removed──> withdrawn
                                  │
                                  └──destroy_keys──> destroying ──all_holders_ack──> destroyed
                                                          │
                                                          └──timeout/无可销毁密钥──> failed
```

| 前态 | 后态 | 触发 | 副作用 | 审计 |
| --- | --- | --- | --- | --- |
| — | `pending` | 用户发起撤回 | 只写意图，不改可读性 | `op=create` |
| `pending` | `revoking` | 意图落盘 + 广播 | 读取接口立即拒绝正文 | `op=state` + `audit.action=retract` |
| `revoking` | `withdrawn` | 本地密文删除完成 | `done_rev` 记入 | `op=state` |
| `revoking` | `destroying` | 存在跨机密文 | 向持有方发销毁请求，等 ack | `op=state` |
| `destroying` | `destroyed` | 全部 ack | 事务关闭 | `op=state` |
| 任意未完成 | `failed` | 24h 超时或密钥丢失 | 告警，`failure.reason` 必填；**不假装完成** | `op=state` + `audit.result=failed` |
| `failed` | `destroying` | 重试且条件恢复 | 重新广播 | `op=state` |

- 幂等：同一 `retraction_id` 重复触发返回当前状态，不新增 revision；不同 id 指向同一目标时，先到者生效，后到者标 `superseded`。
- 崩溃恢复：重启后扫描 `state ∈ {pending, revoking, destroying}`，从断点继续；`pending` 若没有 `intent_rev` 视为未生效，可丢弃。
- 密钥已不存在：视为「已销毁」，直接进 `withdrawn`，但记 `audit.result=ok` 并注明 `key_missing`。

## 6. task（租约）

| 前态 | 后态 | 触发 | 副作用 | 审计 |
| --- | --- | --- | --- | --- |
| `open` | `leased` | `claimTask` | `lease={holder,fence,expires_at}`，fence+1 | `op=state` |
| `leased` | `leased` | `renewLease` | 延长 `expires_at`，fence 不变 | `op=state` |
| `leased` | `running` | 持有者开始执行 | 记开始时间 | `op=state` |
| `leased`/`running` | `submitted` | 持有者提交 | 校验 fence 与授权 | `op=state` + `audit.result=ok/denied` |
| `submitted` | `accepted` / `failed` | 审核 | 失败可回到 `open` | `op=state` |
| `leased`（过期） | `open` | 任意实例在锁内发现过期 | 清租约，fence 保留历史 | `op=state` |

- 旧持有者提交时 fence 小于当前值 → 拒绝，`audit.result=denied`，状态不变。
- 授权撤销后，`submitted` 的提交在下一次校验失败；已执行的外部副作用按 §7 记 `irreversible`。

## 7. external_action

| 前态 | 后态 | 触发 | 副作用 | 审计 |
| --- | --- | --- | --- | --- |
| — | `proposed` | 模型提议调用 | 记参数哈希，不执行 | `op=create` |
| `proposed` | `sent` | 用户/策略批准后发出 | 记录发出时间与幂等键 | `op=state` + `audit.action=invoke_external` |
| `sent` | `succeeded` | 回执成功 | 结果落库 | `op=state` |
| `sent` | `failed` | 明确失败 | 可重试（幂等键相同） | `op=state` + `audit.result=failed` |
| `sent` | `irreversible` | 授权撤销/超时，且已可能执行 | **不标记为已取消**；记「可能已执行」 | `op=state` + `audit.result=irreversible` |
| `succeeded`/`irreversible` | — | 终态 | 不重试 | 无 |

- 重复提交：同一幂等键只执行一次；`failed` 重试沿用同一键，服务端去重。
- 重启后识别未完成：扫描 `state ∈ {proposed, sent}`，`sent` 且超过 TTL 的转 `irreversible` 并告警。

## 8. sync_ack

| 迁移 | 规则 | 审计 |
| --- | --- | --- |
| `ack_seq: n → n+k` | 只允许严格递增；乱序消息缓存不推进 ack | `op=state` 可选（批量） |
| `applied_rev` 推进 | 取已应用记录的最大 rev，单调不减 | 同上 |
| 重启后重置 | 禁止；ack 必须持久化，丢失则从 0 重拉（幂等，只是费流量） | `audit.action=restore` |

- 收到 `seq ≤ ack_seq` 的消息：只回 ack，不应用。
- ack 与记录应用必须在同一事务：先应用后 ack，崩溃在中间只会重放，不会漏。

## 9. 交集规则

| 并发 | 结果 |
| --- | --- |
| 撤回 vs 读取 | 撤回意图提交后，读立即失败；不需要等密钥删完 |
| 撤回 vs 撤回（同目标） | 先到者持事务；后到者幂等返回，不新建 |
| 授权撤销 vs 任务提交 | 提交在锁内重读 `auth_epoch`，旧 epoch 拒绝 |
| 授权撤销 vs 外部动作已发出 | 动作转 `irreversible`，不谎称取消 |
| 同步 ack vs 本地写入 | 互不阻塞：ack 是流级，本地写入是 owner 级 |
| 快照生成 vs 撤回 | 快照带 `asOfRev`，撤回补丁在下一快照生效；读仍按日志拒绝 |

## 10. 未实现 / 未验证

- 状态机字段的 schema 级约束（`state` 枚举已进 schema；迁移合法性只有本文档与写入端校验）。
- 级联撤回（episode 因源事件撤回而转 `retracted`）在实验层只测了单层。
- 跨机 ack 的超时与重试退避没有实现。
- `failed` 的人工恢复流程只有规则，没有工具。
