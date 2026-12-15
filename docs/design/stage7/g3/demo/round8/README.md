# 第八轮合成记忆联通实验

[结论与限制](../../../report-round8.md) · [首次实测及复测数据](evidence.json) · [进程测试记录](../../test-output-round8.txt)

## 在仓库根目录离线复跑

需要 Node.js。实测版本为 26.4.0。演示只用 Node 内置模块，创建独立临时目录和本机回环连接。正常退出时清理本次创建的夹具。

```powershell
node docs/design/stage7/g3/demo/round8/run.mjs
```

无参数时固定走离线路径，即使配置了密钥也不调用模型。标准输出是 JSON，标准错误输出各场景的进度。每轮随机生成新的合成代号。看到 `offline` 表示只跑通取证和组装，`expected` 是判分标准。不要当作模型答复。

只看真实问答结果时，可以直接汇总已经保存的证据，无需联网。

```powershell
$e = Get-Content -Raw -Encoding utf8 docs/design/stage7/g3/demo/round8/evidence.json | ConvertFrom-Json
$e.run.cases | Select-Object name, match, tokens
$e.followups | Select-Object attempt, name, match, tokens
```

第八轮新增用例可单独运行。完整 Stage 7 命令在[报告](../../../report-round8.md)中。

```powershell
node --test --test-concurrency=1 --test-timeout=60000 docs/design/stage7/g3/test/round8.test.mjs docs/design/stage7/g3/test/continuity.test.mjs docs/design/stage7/g3/test/experiment.test.mjs docs/design/stage7/g3/test/model-budget.test.mjs
```

## 从窗口到模型

1. [lab.mjs](lab.mjs) 启动三组独立的 A/B 进程，每个身份拥有自己的目录、配对关系和账本。A 负责唯一写入，B 接收签名批次并能提交任务提案。M 和 L 在共享场景才启动。
2. [openWindow](../../lib/continuity.mjs) 创建时固定身份、进程和可询问的对方副本。调用 `ask(topic, generate)` 时，仅把通过筛选的视图拷贝交给回调。请求方、控制句柄和密钥不来自模型。绑定 `focus: { kind: 'task', id: 't1' }` 可只取本人的目标任务和证据。
3. [memoryView](../../lib/memory.mjs) 在每个来源进程内过滤话题、撤回记录和密文。跨身份只接受未到期、已签署、状态有效的 `memory:read` 许可，范围逐条指定为 `raw_event:<id>`。不同身份的同名记录保持独立。未获许可的对方视图为空。
4. 记录通过 `claim.evidence`、`episode.events`、`task.source_refs` 指向来源。原话纠正使用 `supersedes_event`，只改变当前视图。缺少有效来源、存在循环依赖或证据跨话题时，不向模型提供相应派生项。
5. 单次每个来源最多 64 条候选记录，所有视图合计不超过 8 KiB。超限、身份不符或无法追平时返回 `context_unavailable`，不在后台沿用旧答案。生成结束后再次读取，视图有变化时返回 `context_changed` 并丢弃答案。
6. 这里的主进程是受信实验控制器。旧的 `get/list/read` 是本地调试接口。不要把它们或工作进程的标准输入直接接给外部客户端或模型。

## 证据和费用边界

- 实测文件保存了合成问题、可见记录、标准答案、模型名称、用量、匹配结果和符合标准的答案。每个 `inputHash` 是当时两条消息数组经 `JSON.stringify` 后的 SHA-256。复核针对本地记录的一致性，无法独立证明服务端的执行。
- 首轮 `profile-work` 失败的原答未保存，无法追认某个字段为原因。后续运行在不匹配时只记录预期字段名。第 11、12 次是对该题单独复测，复用首轮的合成题面。
- [client.mjs](client.mjs) 仅在显式选择付费模式 `--live` 时由入口启用，使用 `DEEPSEEK_API_KEY`。一次完整执行会发送 10 个短问题。测试只使用本地替身和已存证据。
- 每次尝试发送前，在临时目录的 `g3-round8-attempts` 下独占创建一个空计数文件，失败也计数，不自动重试。12 次是同一临时目录下的保护上限，不能代替账号侧预算。本轮授权已经用完。新的付费实验需另行授权。
- 没有读取真实会话、角色、长期记忆或生产配置的入口。这里不提供任意文件导入参数、原生客户端接管或线上服务开关。
