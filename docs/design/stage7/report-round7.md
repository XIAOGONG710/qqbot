# 第七阶段第七轮：G3 独立复核修复、追平与合成演示报告

- 日期：2026-12-15
- 分支：`stage7-g3-review-fixes`（基线 `f1d94984`；`stage7-g3` 为 `aa655fbb`；`main` 保持 `38a13296`，未动）
- 范围：只动 `docs/design/stage7/g3/` 与协议参考实现 `docs/design/stage7/protocol-tests/v4/{cursor,wire}.mjs`；未改生产代码、`life/understanding.ts`、角色资料、长期记忆、原始聊天档案、生产配置；不接入生产项目
- 提交号：见本报告末尾「提交与回退」

## 1. 本轮修复

### P0-1 撤回禁读不可恢复

- 读判定收口到 `retractionBlocks(records, kind, id)`：只要存在指向该目标的 retraction 记录，无论其状态是 `pending`、`revoking`、`failed`、`destroyed`、`withdrawn` 等，目标都不可读。A（`authority.mjs` 的 `#retracted` / `readable`）与 B（协议参考实现 `protocol-tests/v4/cursor.mjs` 的 `Receiver.readable`）共用同一规则。
- 已密封正文在 failed 或销毁后仍拒绝读取；重复撤回 `already-retracted`；重启不复活；A/B 读结果一致。`round7.test.mjs` P0-1。

### P1-1 原始事件正文只追加

- `raw_event` 的 `update` 只允许存储保护字段 `body_enc` / `body_cipher`（密文与密文索引），用户原话不可改写；`sealRecord` 走 `update` 保持可用（正常加密、轮换、销毁有对照）。`round7.test.mjs` P1-1。

### P1-2 claim 状态单一来源

- claim 只以 `status` 为业务状态；`state` 操作同步写入 `payload.status`，payload 中不再保留 `state`；wire 校验拒绝 claim 携带 `state` 或状态投影不一致。schema 与一致性检查通过（`consistency-check.mjs`：kinds=15, stateful=6）。
- `transitions.test.mjs` 4 项与 `sync-cursor.test.mjs` 18 项保持通过；`round7.test.mjs` P1-2。

### P1-3 授权生命周期与签名绑定

- authorization 只能从 `pending` 创建；必须先 `state: active` 显式激活，才能 `sign_grant`；每次状态变更推进 `grant_epoch`，`active` 时写 `activated_at`、`revoked` 时写 `revoked_at`；`grant_epoch` 不允许通过 update 改写，状态变更必须走 state 操作。
- 签名覆盖 `grant_id`（`grantSignedPayload` / `verifyGrantSignature(payload, { now, grantId })`）；`#checkAuth` 传 grantId，撤销后旧 G 拒绝、新 H 仍可用；过期与签名被改的授权均拒绝且不落账。`round7.test.mjs` P1-3。
- 既有 `auth.test.mjs` / `external.test.mjs` 只改了前置步骤以走 pending→active，断言未删未弱化。

### P1-4 ack 语义

- 按本次 ack 的处理结果决定是否推进；缺口不推进；缺口补上后连续应用；超时未 ack 保持 pending；重发 duplicate 才算成功（否则 `no-pending-match` / `ack-mismatch`）。`round7.test.mjs` P1-4。

### P0-2 旧副本追平

- A 的 `pull` 校验 `after_seq`、流与代次及历史连续性：逐批补发；归档被截断时用 `checkpoint`（取全部对象最新状态，seq = afterSeq + 1，带最新撤回与授权水位/`authEpoch`）让旧副本追平；历史不匹配或副本进度超前判 `history_mismatch` / `progress_ahead`。
- B 在未追平或无法确认最新治理状态时进入 `syncBlocked`：`read` / `list` 返回 `sync_blocked`，`propose` 对新动作本地拒绝；追平并校验 checkpoint 后解除。A 重启后靠持久化 archive 补发。
- worker 的 ack 处理改为使用本次处理结果（`auth.lastAckResult`）。
- 测试覆盖：旧副本追平（归档截断→checkpoint→恢复）、追平途中进程被真正终止重启后继续追平、停着的旧副本续拉拿到 checkpoint。`round7.test.mjs` P0-2 / P0-2b。

## 2. 合成连续上下文演示（新）

位置：`docs/design/stage7/g3/demo/`

运行：`node docs/design/stage7/g3/demo/run.mjs`（退出码 0；输出同时写入 `demo-output.txt`）

全部在本地回环、独立 Node 子进程（Q 权威入口 A、Q 工作窗口副本 B、M、L）、合成夹具和一次性测试凭据上运行；不读真实档案、不接入生产。演示逐幕覆盖：

0. 身份与入口：Q 的权威入口、工作窗口、M、L 各自独立子进程与数据目录。
1. 来源分页倒序到达、入库顺序与因果序对照、重复导入去重、同 ID 异文另存、缺附件占位状态未知。
1b. G-work 授权完整生命周期：pending→active→签名→同步→验签。
1c. 两个窗口分别推断；用户只确认「仅这一次」；另一窗口采纳确认，未确认推断保持争议；低能力入口按能力回答。
2. 增量导出纠正：改到周四、仅这一次；旧结论保留为可追溯历史；摘要 ep-1。
3. 工作窗口接任务、重启 ins_B 后从持久化恢复上下文、重放同一操作 `duplicate=true`、回传结果；聊天入口回答进度且明确未调用校对工具；身份配置变更显式批准留痕。
4. 撤回约定、摘要及关联来源，保留独立事件 F；撤销 G-work 授权；旧副本恢复后追平前读取受阻（sync_blocked）、追平后读已撤回内容返回 `retracted`、上下文不再含旧约定文本、F 仍正常。
5. M、L 与 Q 的同编号按 owner 隔离；M 只把一条共享项目事件只读授权给 Q；Q 可见、L 不可见；M 撤销后 Q 立即失去（缓存令牌变化自动失效），M 自己的仍可读；检索缓存命中 2、未命中 9。

演示层 `SharedRetrieval` 直接读取各 Authority 记录做权限判定，不经过 g3 的 A→B 批次传输；G3 传输、撤回、授权持久化行为由 `test/` 下测试证明。确定性模板只核对「给模型的上下文里有什么」，不宣称真实模型理解、主观体验连续或原生客户端同步。

## 3. 测试与验证结果（2026-12-15 实跑）

原始输出：`docs/design/stage7/g3/test-output-round7.txt`

| 套件 | 结果 |
| --- | --- |
| g3 实验测试 10 个文件 | 49 pass / 0 fail（原有 9 文件 42 项 + 新增 `round7.test.mjs` 7 项） |
| protocol-tests：sync-cursor、transitions、v4 cursor/ledger/wire | 18 + 4 + 12 + 13 + 13 = 60 pass / 0 fail |
| schemas：checker-mutations.test.mjs | 9 pass / 0 fail |
| 合计 | 118 pass / 0 fail |
| `validate.mjs`（自研校验器） | 正例 17 通过；负例 21 全拒、0 漏 |
| `ajv-check.mjs`（AJV 8.20.0） | 正例 17 通过；负例 21 全拒、0 漏；与自研校验器一致 |
| `consistency-check.mjs` | OK（kinds=15, stateful=6） |
| `demo/run.mjs` | 退出码 0，输出见 `g3/demo/demo-output.txt` |

未删除原有断言：`auth.test.mjs`、`external.test.mjs` 只调整了授权前置步骤（pending→active），`protocol-tests/v4/cursor.mjs` 的禁读规则改为调用 `retractionBlocks`，`wire.mjs` 增加 claim 禁止 `state` 的校验。

## 4. 已修复且验证 / 已实现但验证不足 / 尚未实现 / 已知限制 / 阻塞

- 已修复且验证通过：P0-1、P0-2、P1-1、P1-2、P1-3、P1-4；原有 42 项与新增 7 项全部通过。
- 已实现但验证不足：`checkpoint` 追平只在归档被截断的合成场景验证；`syncBlocked` 的解除路径用 `pull_custom` 构造，未覆盖真实长时断网；`SharedRetrieval` 的缓存令牌失效只在演示层验证，未并入协议测试。
- 尚未实现：原生客户端/真实模型接入；跨机验收；真实备份恢复流程；真实掉电持久性。
- 已知限制：见 `risk-register.md` 第六轮 R-32～R-42 仍开放，例如 TCP 活动 socket 槽覆盖、`rotateSigningKey` 跨文件非原子、`executeExternal` 的 auth 可选、外部动作 `sent` 后崩溃无自动对账、假工具同幂等键并发 in-flight、控制通道无鉴权、快照写无目录 fsync、peerDevices 不入快照。
- 生产接入阻塞项：未改生产代码；D4（`life/understanding.ts`）、备份密钥独立介质、跨机验收等仍需用户决定。

## 5. 提交与回退

- 提交：`615525ca`（`docs(stage7): G3 第七轮独立复核修复与合成演示`），已推送到 `origin/stage7-g3-review-fixes`；`main` 保持 `38a13296` 未动。
- 回退：`git revert 615525ca`；本轮只新增/修改 `docs/design/stage7/g3/` 与 `docs/design/stage7/protocol-tests/v4/{cursor,wire}.mjs`，生产代码未改，回退无副作用。
