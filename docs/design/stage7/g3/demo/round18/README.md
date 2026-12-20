# 第十八轮 · 从普通对话接续到单次写入审批

**有一次只读查询造成真实误写。** 已在私有合成页更正并复测。完整经过、受控条件和未通过项见[第十八轮报告](../../../report-round18.md)。保持日常手记只读。

## 如何复核

在仓库根目录运行以下命令。默认只读取仓库内的合成样本和脱敏记录，不启动客户端、连接账号、发消息或修改资料。

```powershell
node docs/design/stage7/g3/demo/round18/run.mjs
node --test --test-reporter=spec "docs/design/stage7/g3/test/round18*.test.mjs"
```

第一条命令检验[观测清单](evidence.json)的结构、预算、前后序号、审批结果、异常归属与恢复边界。输出里的 `failed` 应保留 T04，`retest` 单列复测结果。命令正常结束只说明清单能自洽。原始网页和个人入口回答由本轮操作员逐项对照，公开清单没有保存原文，无法单凭此文件重新判读答案。

若操作员仍持有本轮隔离目录，可另行指定其中的 `local` 子目录做只读核对。不要把该目录提交或发给别人。

```powershell
node docs/design/stage7/g3/demo/round18/check-local.mjs "<本轮隔离目录的 local 子目录>"
```

[核对脚本](check-local.mjs)从初始视图逐步检查各次回读、受影响段、版本、纠错前后保留的来源、客户端的读写轨迹和审批顺序。只返回数量及末尾序号。缺档时停止，不补造记录。没有完整服务端日志或可独立证明账号所有权的材料。

## 模块与边界

| 文件 | 用途 |
|---|---|
| [projection.mjs](projection.mjs) | 从上轮已确认事件派生一个带标签的展示段。当前正文不再显示撤回前的值。初版、复测版的网页说明可分别生成。 |
| [page.mjs](page.mjs) | 检查个人页、所有者、共享及继承权限、三段结构、目标和投影序号。分别核对单段替换、工具回执、变更流和压缩后的只读恢复。 |
| [approval.mjs](approval.mjs) | 核对实际观察到的 MCP 空表单与单次人工决定。选项式形状仅用于离线测试。 |
| [trace.mjs](trace.mjs) | 按完整时序核对一轮客户端日志。读取、申请、人工决定、请求结束、工具完成和回读分别计证。 |
| [intent.mjs](intent.mjs) | 新增的离线写入检查。只接受合成纸展语料中的明确陈述，其他文本不生成补丁。 |
| [writer.mjs](writer.mjs) | 将已核对用户消息、快照、历史和单次审批组合起来。只产生协议响应，不连接服务。 |
| [run.mjs](run.mjs) | 从脱敏记录复算事件、用量及本轮验收结论。用户实际同意和聊天内容不能由复算代替。 |

## 客户端接入顺序

1. 在隔离目录使用官方 App Server 的标准输入输出接口。建立连接后依次完成 `initialize`、`initialized`、`thread/start`、`turn/start`。本轮实测设定对应 `threadOptions(cwd)`，人工审批、临时会话、本地只读。文件系统只读没有禁止外部应用修改资料。
2. 将创建时保留的页面和三个段落标识固定在可信控制端。每次都重读正文和共享范围。请求的原始用户消息、线程、轮次和预期变更必须来自独立渠道，不能把模型提出的补丁同时用作期望值。
3. `openTurn` 只在当前陈述和已验收的历史相符时构造预期。收到 `mcpServer/elicitation/request` 时用 `receive(request, pending)` 对齐唯一在途调用。把当前目标、旧值、新值和范围显示给人。空表单不代表默认放行。
4. 仅把当次人工决定传给 `respond(human, freshSnapshot)`。同意前重读共享和正文。拒绝不要求网络可用。响应后、请求被清理、会话结束或中断时立即关闭本次审查。需要再次写入时重新申请。
5. 保存工具完成结果，独立回读并调用 `verifyChange` 及 `toolReceipt`。网络超时、响应缺失或历史被压缩一律不重发。对已知快照可用 `recover` 确认眼前内容，仍须单独保留旧证据。

本轮真实客户端使用临时转接程序及逐次人工选择。公开适配器包含事后补充的离线保护，未接入网页原生写入链。命令、网页项目说明和会话 ID 不能互相替代。任何新的外部实测都需独立授权。

协议依据见 [OpenAI App Server 的交互请求说明](https://learn.chatgpt.com/docs/app-server)和[审批策略配置](https://developers.openai.com/codex/config-reference)。
