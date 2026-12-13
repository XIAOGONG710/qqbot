# 第七阶段第二轮修订报告

- 日期：2026-12-13
- 范围：仅 `docs/design/stage7/`。未改生产代码、`life/understanding.ts`、角色资料、长期记忆、聊天档案、生产配置
- 上一轮：`60a00d1b`（第七阶段第一轮，15 个文件）
- 性质：设计修订 + 可执行验证材料（Schema 负例、ajv 交叉检查、同步协议参考实现与测试）

## 0. 一句话结论

审阅指出的六项全部落到文档与可执行材料：revision 统一为「日志为权威、状态机可原地改 state 但必须留补丁」，
Schema 合并补丁使 `additionalProperties:false` 真正生效并配了 9 条负例与 ajv 交叉复核，
同步游标拆成 `local_rev` / `sync_seq` / `ack` 三层并用 9 项合成测试钉住，
所有者与第三方的读取判定拆开、epoch 统一为「严格小于即陈旧」，
密钥分发/轮换/签名/重放/撤回传播逐条写协议并逐条标注验证状态，
八类记录的状态迁移单独成表。没有跑过的部分在 §4 单独列出，没有写成已完成。

## 1. 逐项处理

### 1.1 统一 revision 机制

**问题**：第一轮 `data-model.md` 同时声称「原记录不可变、状态变化只追加 revision」和「retraction/authorization/task
有 `state` 字段可直接改」，两句话互相否定。

**做法**：新增 [`revision-model.md`](revision-model.md)：

- **权威来源**：当前状态 = 快照 + 其后 revision 补丁的 fold；磁盘物化副本只是缓存，可重建。
- **三条硬规则**：R1 rev 只由 M3 在写事务锁内分配；R2 同一 owner 的 rev 连续、单调、不复用；
  R3 任何字段变化都追加 revision，日志不删。
- **三类可变性**：immutable（raw_event/episode/claim 正文/audit/revision）、patchable（persona_delta/stance）、
  stateful（retraction/authorization/task/external_action/sync_ack/device）。
- **stateful 的写法**：每次变化三件事——更新物化 `state`、追加 `op=state` 补丁 `{from,to,at,by}`、视情况写 audit；
  物化副本只允许改 `state` 与状态机白名单字段。
- **重建校验**：`fold` 结果与物化副本对比，不一致进只读、写 audit、以日志为准。
- **数据模型同步改**：`data-model.md` 开头第 3 条、§3.12（`op` 增加 `state`）、§5 可变性表与说明。

### 1.2 强化 Schema

- 新增 `schemas/strictify.mjs`：把 14 个「信封 allOf + 分支」定义合并为单一对象并加 `additionalProperties:false`。
  原因：draft-07 的 `additionalProperties` 只认同层 `properties`，allOf 拆开会把信封字段误判为额外字段。
  合并后 identity 分支得到 `additionalProperties:false`，并用 `not.anyOf` 显式禁 `model_id/client_id/session_id/model/client/session`。
- 字段约束：`id` 形如 `^[a-z]{2,4}_[0-9A-Za-z_-]{4,}$`；`creator.model_id/client_id` 非空；
  `source.ref` 非空；`visibility.scope=shared` 时 `principals` 至少 1 项（if/then）；
  `retraction.policy=seal` 时 `key_id` 非空。约束同步复制进 14 个已合并的分支。
- 负例 9 条（`schemas/negatives/`）：identity 带 model 字段、identity 带 session 字段、缺 visibility、
  `rev=0`、shared 无 principals、seal 无 key_id、未知顶层字段、非法时间、kind 与分支不符。
- 校验器 `schemas/validate.mjs` 补齐 `anyOf`、`not`、`if/then`、`additionalProperties:false`。
- **标准校验器交叉检查**：`schemas/ajv-check.mjs` 用 ajv 8.20.0（本机 `.tmp/proto/client/node_modules/ajv`）
  跑同一份 schema、同一批样例与负例；找不到 ajv 时输出 `SKIP` 并返回 0，不写成通过。

### 1.3 同步游标重设计

- 问题：同步只搬 `raw_event`/`retraction`/`authorization`，其他 kind 也占 revision，第二批 `rev_range.from`
  常大于 `appliedRev+1`，接收方永远判断档。
- 新增 [`protocols.md`](protocols.md) §3 的三层计数表：`local_rev`（owner 级，允许洞）、`sync_seq`（流级，严格连续）、
  `ack_cursor`（`ack_seq` + `applied_rev`）。
- `sync_message` 字段改为 `sync_seq` / `rev_watermark` / `auth_epoch` / `rev_range` / `records[{kind,id,rev,hash}]` / `ack`。
- 断档判断只按 `sync_seq`；revision 洞用 `rev_watermark` 与 `rev_range` 解释；续传从 `ack.applied_rev`。
- 可执行材料：[`protocol-tests/sync-cursor.mjs`](protocol-tests/sync-cursor.mjs)（Sender/Receiver/四类规则）与
  [`protocol-tests/sync-cursor.test.mjs`](protocol-tests/sync-cursor.test.mjs)，9 项测试覆盖：
  revision 断档、重复消息、迟到撤回、授权撤销、撤销前已通过检查的旧任务、乱序、哈希篡改、断点续传、缺序号。

### 1.4 所有者读取与第三方授权、epoch 规则

- [`security-and-governance.md`](security-and-governance.md) 新增 §1.1：`readAsOwner` 与 `readAsGrantee` 两条入口；
  本人读自己的记录不需要 grant；第三方必须同时满足 visibility 与 grant；`private` 拒绝任何 grant；
  拒绝原因统一 `denied`，不区分「不存在/无权」。
- 新增 §1.2：E1–E6 六条 epoch 规则，统一为「presented < stored 即陈旧、> 即伪造、撤销把水位 +1」；
  撤销后所有同 epoch 旧请求失败；同步层按 E5 丢弃旧授权消息。
- 任务提交、外部动作提交必须锁内重读 `auth_epoch`（沿用实验层第六阶段的结论）。

### 1.5 跨机密钥协议

[`protocols.md`](protocols.md) §9 扩成六小节：密钥分发（ed25519 身份键 + X25519/HKDF/AES-GCM 会话）、
密钥轮换（数据键/身份键/轮换期撤回）、签名验证（三步）、消息重放（四类攻击与防护）、
撤回传播（五步 + 离线 24h 转 `failed`）、仍开放的问题。每条都标「已验证 / 设计 / 未验证」；
只有「重放防护」的三条在合成测试里有对应断言，其余明确写「无实现」。

### 1.6 状态迁移规则

新增 [`state-transitions.md`](state-transitions.md)：raw_event、claim、episode、authorization、retraction、
task、external_action、sync_ack 八类，每类给「前态→后态 / 触发 / 副作用 / 审计与 revision」表，
外加 §9 交集规则（撤回 vs 读取、撤销 vs 提交、撤销 vs 已发出外部动作等）与 §10 未实现项。
表外迁移一律 `invalid_transition`。

## 2. 验证材料与结果

```bash
node docs/design/stage7/schemas/validate.mjs
node docs/design/stage7/schemas/ajv-check.mjs
node --test docs/design/stage7/protocol-tests/sync-cursor.test.mjs
```

| 检查 | 结果 |
| --- | --- |
| 正例 | `records=16 passed=16 failed=0` |
| 负例 | `negatives=9 rejected=9 leaked=0` |
| ajv 交叉检查 | `ajv=8.20.0`，`examples=16 rejected=0`，`negatives=9 leaked=0` |
| 同步协议 | `tests 9 / pass 9 / fail 0` |
| 旧实验层 | 本轮未改 `experiments/continuity-lab/`，不涉及回归 |

负例不是摆设：每个负例都是「看起来合法、但必须被拒」的记录，例如 identity 带 `model_id`、
shared 可见性没有 principals、`rev=0`、seal 撤回没有 key_id、顶层多一个未知字段。

## 3. 修改文件

新增：
- `revision-model.md`、`state-transitions.md`、`report-round2.md`（本文件）
- `schemas/strictify.mjs`、`schemas/ajv-check.mjs`、`schemas/negatives/`（9 个文件）
- `protocol-tests/sync-cursor.mjs`、`protocol-tests/sync-cursor.test.mjs`

修改：
- `README.md`（文件表、验证命令、完成情况、两条新结论）
- `data-model.md`（§1 第 3 条、§3.12、§3.14、§5）
- `protocols.md`（§3、§4、§6、§9）
- `security-and-governance.md`（§1.1、§1.2）
- `implementation-roadmap.md`（R0 验收与第二轮追加）
- `decisions.md`（D-13…D-17）
- `risk-register.md`（R-21…R-25）

未改：`architecture.md`、`module-specifications.md`、`migration-plan.md`、`test-plan.md`、`schemas/records.schema.json`
（除 strictify/约束由脚本生成外，schema 本体被 strictify 运行结果覆盖，见 `git diff`）。

## 4. 状态分类

### 4.1 已修复且验证通过

| 项 | 证据 |
| --- | --- |
| Schema 能拒绝非法记录（含身份记录带模型/会话字段） | 9 条负例全被拒，ajv 结论一致 |
| 零依赖校验器与 ajv 对同一批样例/负例结论一致 | `validate.mjs` 与 `ajv-check.mjs` 输出对照 |
| 同步游标不因 revision 洞误判断档 | `sync-cursor.test.mjs` 第 1 项 |
| 重复消息幂等、迟到撤回生效、授权撤销与旧 epoch 拒绝、乱序缓存、哈希篡改拒绝、续传、缺序号 | 同上第 2–9 项 |
| 文档层面 revision 机制不再自相矛盾 | `revision-model.md` + `data-model.md` 已改，术语统一 |

### 4.2 已实现但验证不足

| 项 | 缺口 |
| --- | --- |
| `fold` 重建校验 | 实验层有对应能力，但本轮没有在 stage7 目录里跑；只写了规则 |
| 状态迁移表 | 只有文档与写入端约定，没有 schema 级迁移合法性校验，也没有测试 |
| 撤回传播协议 | 只有设计；跨机、离线重连、24h `failed` 均未跑 |
| 密钥分发/轮换/签名 | 全部只有协议，无实现 |

### 4.3 尚未实现

- M3 的 rev 分配器与写事务（设计有，代码无）
- `readAsOwner` / `readAsGrantee` 的参考实现
- `sync_message` 的真实网络传输、签名、加密
- `state-transitions` 的校验器与单测

### 4.4 已知限制

1. 没有第二台真机，跨机一致性仍是同机多进程与合成测试。
2. 掉电持久性未验证（无 fsync 注入），只验证了进程强杀。
3. 快照与日志双写非原子；快照损坏时依赖重建，但「损坏检测」未实现。
4. 十万级记录的全量 fold 仍是 O(n)，增量索引只有路线。
5. 状态机补丁的字段白名单未进 Schema，靠写入端自律。

### 4.5 生产接入阻塞

- 按 AGENTS.md 与本阶段边界，未改 `packages/`、`life/understanding.ts`、角色资料与记忆；
  接入需用户批准（risk-register「需要旭涛决定的事项」Q-1…Q-6）。

## 5. 未解决问题

1. **revision 洞与真实丢包的区分**：目前靠 `rev_watermark` 与连续两批覆盖情况推断，极端情况下可能把
   「发送方漏发一条可同步记录」误判为「未同步 kind」。需要发送方在消息里带「本批跳过的 kind 列表」才能严谨。
2. **epoch 分叉**：两实例同 epoch 不同内容的授权消息目前记冲突、不裁决；谁赢没有规则。
3. **状态机字段白名单**：`op=state` 的 `patch` 允许改哪些字段，应该进 Schema，第三轮补。
4. **ajv 依赖**：交叉检查依赖本机 `.tmp` 里的包；换机器会 `SKIP`，需要在报告中按实际输出写。

## 6. 提交与回退

- 提交：本轮全部改动一次提交（仅 `docs/design/stage7/`），提交后推送 `origin/main`。
- 回退：`git revert <本轮提交>`；本轮不依赖生产代码，目录删除无副作用。
- 与第一轮的关系：第一轮提交 `60a00d1b` 保留；本轮在其上修订，不重写历史。
