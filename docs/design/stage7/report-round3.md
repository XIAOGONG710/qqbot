# 第七阶段第三轮修订报告

- 日期：2026-12-13
- 范围：只改 `docs/design/stage7/`。生产代码、`life/understanding.ts`、角色资料、长期记忆、原始聊天档案、生产配置都没动
- 回退：`git revert <本轮提交号>`；本轮只新增/修改 stage7 文档与检查脚本，回退无副作用

## 0. 结论

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 一、Schema 与状态迁移统一 | ✅ 已改并验证 | `schemas/consistency-check.mjs` OK；17 正例通过、21 负例全拒；迁移白名单 4 项测试 |
| 二、同步完整性 | ✅ 已改并验证 | `sync-cursor.test.mjs` 18 项全过，含篡改/同 ID 冲突/断档 |
| 三、授权 Epoch | ✅ 已改并验证 | 小于拒绝、等于允许（内容不同则冲突）、大于拒绝；owner/grant 两级分开 |
| 四、跨文档一致性清单 | ✅ 已交付 | `consistency-check.mjs` 覆盖 8 份文档，一次跑完退出码可判 |

测试命令与实测输出（本机 Windows，Node v26.4.0）：

```text
node docs/design/stage7/schemas/validate.mjs
  examples=17 rejected=0
  negatives=21 leaked=0
node docs/design/stage7/schemas/ajv-check.mjs
  ajv=8.20.0
  examples=17 rejected=0
  negatives=21 leaked=0        exit 0
node docs/design/stage7/schemas/consistency-check.mjs
  OK kinds=15 stateful=6       exit 0
node --test docs/design/stage7/protocol-tests/
  sync-cursor: 18 pass / 0 fail
  transitions: 4 pass / 0 fail
```

## 1. 统一 Schema 与状态迁移

逐条对照后改了什么：

| 类型 | 之前 | 现在 | 理由 |
| --- | --- | --- | --- |
| raw_event | 不可变 | 不可变（不变） | — |
| claim | `active/superseded/retracted/sealed` | 加 `disputed` | state-transitions 早就写了「有冲突可标 disputed，可回 active」，Schema 表达不了 |
| episode | 无状态字段 | `state: active/superseded/retracted` | 文档一直把它当可变记录，Schema 没有状态 |
| authorization | `epoch`，`active/revoked/expired` | `grant_epoch`（≥1），`pending/active/revoked/expired` | pending 是「授权请求已记录、还没生效」，文档有、Schema 无；二轮又把 owner 的 auth_epoch 混进 authorization 的 epoch，本轮拆开 |
| retraction | `pending/revoking/withdrawn/failed` | 加 `destroying/destroyed/superseded` | 第六阶段实现有 destroying/destroyed，state-transitions 也写了，Schema 落后 |
| task | `open/leased/running/done/failed/cancelled` | `open/leased/running/submitted/accepted/failed` | `done` 与 `submitted/accepted` 语义重叠；`cancelled` 文档里没有；权威三态是 submitted/accepted/failed |
| external_action | 不存在 | 新增第 15 类 | 文档多处假设外部动作是记录，但 Schema 里它是 identity 的隐含字段 |

**子结构还是独立记录**：`sync_ack` 是 `sync_message.ack`（`{instance_id, seq, accepted, reason}`），因为它只回应一条已有消息，单独成记录会产生「ack 的 ack」；`device` 是 `identity.devices[]`，换设备是身份内容的一部分。两者都在 `schemas/KINDS.md` 写明，consistency-check 会核对 Schema oneOf 与 KINDS.md 的集合相等。

`external_action` 字段：`action`、`args_hash`（规范化参数哈希，防"同一个 key 不同参数"）、`idempotency_key`（唯一，重复提交幂等）、`state`、`sent_at`、`completed_at`、`irreversible_reason`；`state=sent` 必填 `sent_at`，`state=irreversible` 必填 `irreversible_reason`。

**非法迁移负例**：`protocol-tests/transitions.mjs` 是白名单（每条边显式列出，加一条 `failed` 例外），`transitions.test.mjs` 覆盖 18 条非法迁移、16 条合法迁移、终态无出边、白名单状态都在枚举内。首轮曾把 claim 的 `disputed` 漏进 Schema 导致 checker 报错，补进后一致性检查才绿。

## 2. 同步完整性

- `canonical()` 把 `kind/id/rev/target_id/epoch/state` 全部纳入哈希（之前只有实体键与撤回目标），`hashRecord()` 对规范化 JSON 取 SHA-256。
- 篡改测试三条：改 `target_id`、改 `epoch`、改 `state`，哈希全变，接收端 `hash-mismatch` 拒绝。
- 同 ID 不同内容：同 revision 不同哈希 → `same-rev-different-content`（冲突，不静默覆盖）；同 ID 更高 revision → 正常接受（ID 是逻辑 ID，rev 是版本）。
- 重复消息：同 rev 同哈希 → `duplicate`（幂等，不改变状态）。
- 乱序消息：低 rev → `stale-rev`，进缓存不覆盖状态；续传时从 `lastAppliedRev` 之后补。
- 断档：`protocols.md` 现在只有 §3 一处权威定义——`sync_seq` 出现洞才算断档，`local_rev` 有洞不是，因为本地记录是独立写入、本来就允许不连续。哈希不符与 epoch 非法都归「拒绝/缓存」，不叫断档。

## 3. 授权 Epoch

- 两级分开：`identity.auth_epoch` 是 owner 级撤销水位（owner 撤销全部授权时 +1），`authorization.grant_epoch` 是单个授权对象的版本。两者都严格单调。
- `canWrite()` 规则：传入 epoch < owner 水位 → `stale-auth-epoch`；> 水位 → `forged-auth-epoch`；= 再看该 grant：grant_epoch < 本地 → `stale-grant-epoch`；> → `forged-grant-epoch`；= 时 state 必须是 `active`，否则拒绝。
- 同 epoch 不同内容：记 `same-epoch-different-state` 冲突，不覆盖——这正是「两个实例各发一次内容不同的撤销」时该有的结果。
- 迟到的授权撤销：低 epoch 直接丢弃（`stale-grant-epoch`），不会把 revoked 复活成 active；旧任务的提交（更低的 grant_epoch 或 auth_epoch）一律拒绝。
- 并发测试：`sync-cursor.test.mjs` 有「撤销进行中，旧任务提交结果被拒」「撤销后新实例用旧 epoch 写被拒」「同 epoch 内容冲突」三组，均为确定性用例。
- `security-and-governance.md` 里那句「不存在一个全局 revoked 布尔值」现在与实现一致：撤销是每条授权记录的状态，owner 级水位只回答「这个 epoch 之前的授权全部作废」。

## 4. 跨文档一致性清单

`node docs/design/stage7/schemas/consistency-check.mjs`，检查项：

1. Schema oneOf 记录类型集合 = `KINDS.md` 表 = `data-model.md` §3 标题。
2. 每个带状态的 kind，Schema enum ⊆ state-transitions 中出现的状态词（字段名、kind 名按 property 白名单排除，避免误报）。
3. `grant_epoch` 与 `auth_epoch` 在 data-model、security-and-governance、schema 三处都出现。
4. authorization 与 retraction 文档里出现 `op=state`（部分更新必须走状态迁移）。
5. `protocols.md` 里「断档」只在一节定义（第 3 节），其余小节不得重新定义。
6. `security-and-governance.md` 出现「revoked 布尔」的否定表述。
7. `module-specifications.md` 提到 `external_action` 且 M8 拥有写入权。

退出码：有 FAIL 为 1 并打印文件、行、原因；全过打印 `OK kinds=15 stateful=6`。

## 5. 没做到 / 没验证 / 阻塞

**已实现但验证不足**：

- 一致性检查器是启发式（正则 + 词表），能抓到「Schema 有、文档没有」和「文档有、Schema 没有」，抓不到语义错误（比如文档说「允许 X」但实现拒绝 X）。这类错误仍靠人工复核。
- 同步测试是单进程内的发送端/接收端，不是两个真进程；「多实例」的时序靠手动构造，没有真的起两个 Node 进程互相推消息。
- 授权撤销与外部动作并发的组合只有单元级用例，没有像第五阶段那样的真实进程强杀点。

**尚未实现**：

- `external_action` 目前只是 Schema 与文档，实验层 `layer2.mjs` 的外部动作仍是「action 字符串」，没有升级成 `external_action` 记录。要不要改是 D4 级别的事（影响生产语义），留给生产接入评审。
- `task` 的 `submitted` 与 `accepted` 之间的 `accepted` 由谁写（任务提交者还是执行者）文档已定，但实验层没有实现。

**已知限制**：

- 授权检查在实现层仍有「锁外预检 + 锁内重检」的写法；文档要求锁内紧邻写入，实验层做到了，但这是实现细节，Schema 表达不了。
- 同步哈希含 `state`，意味着「状态变化」也算新内容；如果两个实例对同一状态各自推进一次，会产生不同哈希→冲突。这是有意的（宁可冲突也不静默覆盖），但运维上要能接受偶发冲突。

**阻塞 / 需要人决定**：

- 生产接入（`life/understanding.ts` 改墓碑、去 100 条截断、加 revision）：按第六、七阶段边界没动，需要杜旭涛点头。
- 是否把 `token_budget` 的默认值从 270 改成 450：这是行为参数，影响她的回复长度，需要单独决定。

## 6. 文件清单

- 新增：`schemas/KINDS.md`、`schemas/unify-states.mjs`、`schemas/make-negatives-round3.mjs`、`schemas/consistency-check.mjs`、`protocol-tests/transitions.mjs`、`protocol-tests/transitions.test.mjs`
- 修改：`schemas/records.schema.json`（15 类）、`schemas/examples/records.jsonl`（17 条）、`schemas/negatives/`（21 条）、`schemas/validate.mjs`（date-time）、`schemas/ajv-check.mjs`（ajv-formats）、`protocol-tests/sync-cursor.mjs` 与 `.test.mjs`（18 项）、`data-model.md`、`module-specifications.md`、`state-transitions.md`、`protocols.md`、`security-and-governance.md`、`README.md`
- 未改：`architecture.md`、`revision-model.md`、`test-plan.md`、`risk-register.md`（一致性检查证明它们与 Schema 不冲突，未做文字改动）
