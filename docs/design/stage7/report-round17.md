# 第十七轮 · 共享事实的接续、撤销与审批边界

2026-12-19 初稿，2026-12-20 独立复核。**本轮仅验收离线协议。** 三端真实窗口、审批和消息来源的证据单列在下一轮。用户允许将两轮脱敏成果分开交付到实验分支。本轮不改真实项目、角色、记忆、全局配置或线上服务。

## 1. 第十六轮的根因复核

- Codex 在第十六轮走的是非交互 `codex exec`，共享页写回经 MCP 工具触发审批，平台返回 `MCP tool call cancelled: interactive approval is unavailable in exec mode`。进程退出码 0、模型自称成功都不能证明写回成功；页面仍是周二的第 1 版（见[第十六轮报告](report-round16.md)）。
- 个人 Dot 把第 2 版读成第 2 批：旧格式只有一行列序，靠窗口里的列说明；脱离说明后字段边界不清。`labelled()` 只是提议，真实窗口未复测。
- 第十六轮有两处独立失败。Codex 写入没有完成审批。Dot 的答案混淆了字段，列序格式是待验证的可能原因。

## 2. Codex 写入审批：官方能力与弃选理由（P0-01）

已核对 `codex-cli 0.179.0-alpha.5.1` 的 `--help`、`codex exec --help` 和本地生成的协议 schema（`.tmp/codex-schema-0.179`，其中 `ServerRequest.json`、`CommandExecutionRequestApprovalParams/Response`、`FileChangeRequestApprovalParams/Response` 与官方 App Server 文档一致）：

- `codex exec` 是非交互执行，没有客户端回答审批。`--approve-for-me` 把可审查的请求交给自动审查路由，不是用户逐次确认；`--dangerously-bypass-approvals-and-sandbox` 直接绕过审批/沙盒，两者都不作为正常确认方案。
- 官方 [Codex App Server](https://learn.chatgpt.com/docs/app-server) 用 JSON-RPC：服务端向客户端发请求，客户端返回决定；[subagents 文档](https://developers.openai.com/codex/subagents)说明非交互或无法弹出新审批时，需要新审批的动作会失败并把错误交回工作流。
- 服务端请求方法包括 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/tool/requestUserInput`、`mcpServer/elicitation/request`、`item/permissions/requestApproval`，以及旧式 `applyPatchApproval`/`execCommandApproval`。命令审批有 `accept`、`acceptForSession`、`acceptWithExecpolicyAmendment`、网络策略修订、`decline`、`cancel`；文件变更审批有 `accept`、`acceptForSession`、`decline`、`cancel`。`item/tool/requestUserInput` 也用于应用/连接器工具的审批（如 Accept/Decline/Cancel）。
- 按 [配置参考](https://developers.openai.com/codex/config-reference) 的说明，`on-request` 用于交互运行，`never` 用于非交互运行；MCP 工具可用 `default_tools_approval_mode` 与每工具 `approval_mode` 控制，但这是配置层，不等于用户对每次写入的确认，也不能扩大成无条件放行。
- 目前**没有真实探测**这些路径。还不能声称：App Server 的单次确认已在共享页写入上跑通、能精确限制只改目标页、审批能在新会话复用、拒绝/超时/撤销行为已验证。桌面/交互 CLI 的真实窗口测试与 App Server 客户端探测需另行实测；不得用控制端代写冒充。

## 3. 自描述共享格式（P0-02）

演示在 [demo/round17](g3/demo/round17/README.md)，核心是 [record.mjs](g3/demo/round17/record.mjs) 的 `当前进度/v2` 纯文本：

```
共享记录格式：当前进度/v2
记录版本：2
最近更新来源：Codex
最近更新依据：用户明确更正
最近变更号：evt-17-02
已完成：打样｜状态：已确认｜来源：Chat｜依据：用户明确确认
下一步：校对｜状态：已确认｜来源：Chat｜依据：用户明确确认
交期：周四｜状态：已确认｜来源：Codex｜依据：用户明确更正
原因：交通调整｜状态：已确认｜来源：Codex｜依据：用户明确更正
批次号：ABC123XY｜状态：已确认｜来源：Chat｜依据：用户明确确认
```

- 每行自带**字段名**；行顺序可打乱，解析结果不变（有测试）。`记录版本`、`批次号`、`最近变更号`分开，不再共用“第几”的说法。
- 每个事实有值、状态、来源、依据。状态区分 `已确认`、`未定`（用户明说还没定）、`已撤回`（值保留供审计但不再生效）、`未知`（从未记录）；缺失字段直接拒绝，未知必须显式标记。
- 旧列序行可用 `upgradeLegacy()` 原样迁移：旧 `未定` 对应 `未定` 状态；其余值变成带标签记录，头部保留最近入口，字段来源只能标记为“旧版未分项”。
- 这是**离线协议**：没有验证真实页面里的模型是否能自然写出这套格式，也没有验证三端平台对格式变更的回执。

## 4. 离线闭环与并发（P0-03、P1-01 的模拟部分）

`node docs/design/stage7/g3/demo/round17/run.mjs` 跑出 T01–T10 与 C01，但全部是内存合成页（哈希模拟 `expected_hash`），**不是平台实测**：

| 编号 | 合成动作 | 结果 |
|---|---|---|
| T01 | Chat 确认五个字段 | v1，写入 |
| T02 | 新 Codex 按纯文本读 | 读到打样/周一 |
| T03 | Codex 更正交期与原因 | v2，写入 |
| T04 | 新 Chat 独立解析 | 读到周四/交通调整 |
| T05 | 个人 Dot 独立解析 | 版号 2、批次 ABC123XY、交期周四分列 |
| T06 | Chat 纯假设 | 不写，仍为 v2 |
| T07 | Codex 重复相同请求 | 不写，仍为 v2 |
| T08 | Chat 撤回交期与原因 | v3，两项变 `已撤回`，原值保留 |
| T09 | Codex 再读 | 撤回项不再作为生效事实 |
| T10 | Dot 对比初始页 | 撤回页=`已撤回`，初始页=`未知` |
| C01 | 两个客户端基于同一旧版 | 后写者 `stale` 拒绝；重读后可写 v2，先写者不被覆盖 |

未覆盖的真实来源环节：页面变更流里的 `actor_summary.conversation_id` 若为不可用占位值，只能判未归属；来源可信度分层、真实跨入口归属、真实并发和平台超时仍待验证（P1-02/P1-03 未实测）。

## 5. 独立验收与修复

先对原始交付运行[新增的 14 项反例](g3/test/round17-review.test.mjs)，14 项都失败。保留[原版 8 项断言](g3/test/round17.test.mjs)，修复后两组都通过。

| 可复现条件 | 修复前 | 现在的判定 |
|---|---|---|
| T03 只改交期与原因，查看批次来源 | 全部来源被改为 Codex，和第 3 节示例矛盾 | 只更新发生变化的字段，允许单字段更正 |
| 撤回后复用旧行，只改下一步 | 已撤回交期恢复为已确认 | 保留撤回状态，直接修改已撤回值须拒绝 |
| 同一变更号隔一版换正文、原样重送撤回 | 换正文可写，原样重送可能报旧版 | 模拟页逐次重放回执，冲突拒绝，重复无副作用 |
| 同一批次混用确认与更正、交期与原因仅一项未定、非法状态或空来源 | 存在歧义和错记 | 更正要求已有记录，核对批次、状态、来源与完整性 |
| 旧行声明最近入口 | 逐字段作者都被推成该入口 | 区分整行最近入口与未分项来源 |
| 修改正文沿用旧摘要、替换页号、保留版次却换另一写入 | 可能被判成功 | 回算完整内容摘要，逐项比对同页、原意图、前后快照和变更序列 |

模拟回执只在内存中保存成功变更。它从空页开始，假设每次写入只前进一个序号；重放成本随历史增长。缺失账本会停止写入。纯文本导入无法恢复此前的回执、平台身份或信任关系。单独调用 `changeRecord` 不提供跨版本去重。撤回不删除旧记录，向其他入口展示时应另做筛选。未验证真实持久性、并发、跨设备或平台来源。

在仓库根目录复核

```powershell
node docs/design/stage7/g3/demo/round17/run.mjs
node --test --test-reporter=spec docs/design/stage7/g3/test/round15.test.mjs docs/design/stage7/g3/test/round16.test.mjs docs/design/stage7/g3/test/round17.test.mjs docs/design/stage7/g3/test/round17-review.test.mjs
```

[测试输出](g3/test-output-round17.txt)共 36 项通过，含第十五、十六轮的 14 项。[证据清单](g3/demo/round17/evidence.json)保留真实测试的 `not_run`。本轮独立提交，后续有关联提交时先逆序撤销，再用 `git revert <本轮提交>` 回退。

## 6. 四条验收

| 验收 | 状态 | 说明 |
|---|---|---|
| Chat 写入、Codex 读取并更正的 T01–T10 真实闭环 | 未验证 | 本轮只运行离线模拟 |
| 自描述共享格式与离线闭环 | 部分通过 | 协议、旧行迁移、模拟 T01–T10 与本轮 22 项测试通过；真实平台未测 |
| Codex 正常审批与最小授权 | 未验证 | 已核对官方文档和 schema；真实 approval 路径未探测 |
| 并发旧版、来源归属、自然语用判断 | 部分通过 | 旧版 `stale` 拒绝离线通过；真实来源/自然语言分类未测 |

## 7. 下一轮建议

1. 按第十八轮的单独授权新建一张私有合成页；用交互入口（Codex App Server 客户端或桌面/交互 CLI）跑一次单字段写入，逐条记录用户确认、server request、resolved、item/completed 和页面独立回读。
2. 单字段成功后再做 T01–T10 全套、来源归属（可用时）与拒绝/超时/会话复用测试。
3. 验证前不把本轮的合成检查器输出当作真实写入证据，不把 `evidence.json` 的 `not_run` 改成通过。
