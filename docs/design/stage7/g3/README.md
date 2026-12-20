# G3 独立进程实验环境

第七阶段第五轮在 `stage7-g3` 分支新增了实验层实现与测试；第六轮（G3 独立审查与加固）和第七轮（独立复核修复、旧副本追平与合成演示）在分支 `stage7-g3-review-fixes` 上继续。只用于实验，不接生产。
第五轮成果说明与 C08/C09/C10、故障注入记录见 [`../report-round5.md`](../report-round5.md)，第六轮见 [`../report-round6.md`](../report-round6.md)，第七轮见 [`../report-round7.md`](../report-round7.md)。

## 第二十轮发布工程进度与普通窗口接续

[现场结果](../report-round20.md) · [发布与复核](demo/round20/README.md) · [脱敏观测](demo/round20/checkpoint.json) · [测试记录](test-output-round20.txt)

运行 `node docs/design/stage7/g3/demo/round20/run.mjs` 可复算四次现场分类。只有显式传入本机日志时才会校验发布记录。普通聊天原配置两次未命中，临时指令下两次命中，测试后已恢复。

## 第十九轮统一写入与撤回后的回答

[现场与边界](../report-round19.md) · [复核方法](demo/round19/README.md) · [脱敏观测](demo/round19/evidence.json) · [测试输出](test-output-round19.txt)

运行 `node docs/design/stage7/g3/demo/round19/run.mjs` 可复算 8 次问答、3 次发布和 D2 的旧值复述。原生界面的最终措辞尚不可控。

## 第十八轮跨入口读写与误写复盘

[实测与限制](../report-round18.md) · [离线核对](demo/round18/README.md) · [脱敏观测](demo/round18/evidence.json) · [测试输出](test-output-round18.txt)

运行 `node docs/design/stage7/g3/demo/round18/run.mjs` 应保留 T04 失败和 R02 复测通过两个结论。公开代码不会启动客户端或写入资料。

## 第十七轮共享进度离线验收

[独立复核](../report-round17.md) · [自描述记录和模拟页](demo/round17/README.md) · [测试输出](test-output-round17.txt)

## 第十六轮首次跨入口写回

[真实写入和审批阻塞](../report-round16.md) · [离线复跑](demo/round16/run.mjs)

## 第十五轮项目内新会话接续

[新会话实测](../report-round15.md) · [离线复算](demo/round15/README.md) · [合成观察](demo/round15/evidence.json) · [测试输出](test-output-round15.txt)

运行 `node docs/design/stage7/g3/demo/round15/run.mjs` 分开统计未设置来源、项目内已指定来源和个人原话题的结果。合成用例覆盖指向错误、版本落后、搜索预览和正文回读的区别。不会启动客户端或发送消息。

## 第十四轮私有项目页

[三端实测报告](../report-round14.md) · [离线复算](demo/round14/README.md) · [逐问脱敏明细](demo/round14/evidence.json) · [测试输出](test-output-round14.txt)

运行 `node docs/design/stage7/g3/demo/round14/run.mjs` 对照首次、点名、提供地址、同窗追问和换窗结果。合成测试覆盖页面范围、轮次回显、读取事件和回执判定。两者都不会向客户端发消息。

## 第十三轮受控接续

[实测报告](../report-round13.md) · [离线复跑](demo/round13/README.md) · [脱敏观察](demo/round13/evidence.json) · [测试输出](test-output-round13.txt)

运行 `node docs/design/stage7/g3/demo/round13/run.mjs`。离线演示用合成数据和独立的 Node 进程验证提交前读取、同题隔离、回传、纠正、重启和撤回。真实窗口的观察单列，运行演示不会启动客户端。

## 第十二轮钩子绑定与信任审核

[离线实验报告](../report-round12.md) · [离线演示与模块边界](demo/round12/README.md) · [完整测试输出](test-output-round12.txt)

运行 `node docs/design/stage7/g3/demo/round12/run.mjs`；测试 `node --test --test-force-exit docs/design/stage7/g3/test/round12.test.mjs`。
只做离线实验层：真实 Node 子进程当桥接、本机回环 host、按 Codex 报告的 hash 记信任账、fail-closed 和脱敏审计。
没有安装钩子到用户项目、没有调用客户端或模型、没有访问外网；原生 Codex 桌面的 UI 钩子审查没有做。

## 第十一轮自然提问与自动接续

[原生实测](../report-round11.md) · [离线演示和适配器](demo/round11/README.md) · [脱敏结果](demo/round11/evidence.json) · [完整测试输出](test-output-round11.txt)

运行 `node docs/design/stage7/g3/demo/round11/run.mjs`。按原话选取任务，跨窗口接进度、换交期。没有安装常驻钩子，直接新开的 Codex 桌面对照未得到最新状态。

## 第十轮冷启动与双向接续

[原生实测](../report-round10.md) · [离线演示与边界](demo/round10/README.md) · [脱敏结果](demo/round10/evidence.json) · [完整测试输出](test-output-round10.txt)

运行 `node docs/design/stage7/g3/demo/round10/run.mjs`。本机两进程实际停机重启，页面和回答使用替身。实测中出现过一次工具失败和一次原因误判，详见报告。

## 第九轮原生会话接续

[原生实测](../report-round9.md) · [离线复跑](demo/round9/README.md) · [脱敏结果](demo/round9/evidence.json) · [完整测试输出](test-output-round9.txt)

`node docs/design/stage7/g3/demo/round9/run.mjs` 只使用合成替身。原生会话访问由获准的宿主提供，项目脚本没有客户端读写权限。

## 第八轮记忆联通

[实测报告](../report-round8.md) · [复跑方法和接口边界](demo/round8/README.md) · [完整测试输出](test-output-round8.txt)

默认运行 `node docs/design/stage7/g3/demo/round8/run.mjs`，只创建临时合成数据，不调用模型。
第七轮的 `demo/run.mjs` 继续作为历史对照。第八轮窗口在每次生成前后检查可见记录，跨身份只读取来源方已追平的副本。

## 结构

- `demo/round11/` 展务话题选择、进度和更正、受控终端适配、原生观察的离线复算

- `demo/round10/` 从两个话题中选择一册，核验进度提案与事件原因，对照接收窗口交接前后的回答
- `lib/native-window.mjs` 核对原生测试页及已确认的历史前缀
- `demo/round9/` 代号核对、独立进度回传、限次登记和离线复核

- `lib/continuity.mjs` 固定调用身份和来源副本，处理生成期间发生的上下文变化
- `lib/memory.mjs` 按话题、权限和来源关系裁定哪些内容可送给模型
- `demo/round8/` 可复跑的十题实验与去除凭据的合成证据

- `lib/authority.mjs`：权威实例 A（单写账本、授权校验、密钥轮换、外部动作事务、同步发送端）
- `lib/replica.mjs`：副本实例 B（验签、批次校验、持久化、ack、快照/日志重建）
- `lib/worker.mjs`：子进程入口，`--role authority|replica --dir <数据目录>`，跨进程走本机 TCP
- `lib/durable.mjs`：链式日志（fsync 追加、尾部截断）与带校验和快照（损坏隔离）
- `lib/keys.mjs`：ed25519 签名/验签、AES-256-GCM 数据密钥环、轮换证书链与设备表回滚判定
- `lib/fake-tool.mjs`：本地假外部工具（独立状态文件，不触网；状态损坏 fail closed）

## 第六轮改动要点

- `keys.json` 损坏、校验和不符、已有状态但文件缺失都拒绝启动（fail closed）；只有全新目录才生成新身份；恢复时校验密钥对匹配。
- 首次身份绑定改为 owner 带外信任锚 + 设备证书链验证；A 只接受显式配对的对端，B 拒绝自签/篡改/回滚的 identified 与 key_update；轮换证书沿旧钥链验证；撤销对端持久化。
- `sealMessage` 签验都不含 `key_id`；`FakeTool` 状态损坏时抛错不回落初始值。

## 第七轮改动要点

- 撤回禁读不可恢复：存在指向目标的撤回记录即禁读，任何状态（含 failed）不解除；A/B 共用同一规则。
- 旧副本先追平再开放：pull 校验 after_seq、流/代次与历史连续性；归档被截断时发 checkpoint（带最新撤回与授权水位）；历史不匹配或进度超前时 B 进入 `syncBlocked`，读与新动作暂停，追平后解除。
- raw_event 只追加：update 只允许 `body_enc`/`body_cipher`；claim 只以 `status` 为业务状态；authorization 必须 pending→active→签名，`grant_epoch` 随状态变更推进且签名绑定 grant_id；ack 语义修正（缺口不推进、重发 duplicate 才算成功）。
- 合成演示见 [`demo/README.md`](demo/README.md)：`node docs/design/stage7/g3/demo/run.mjs`。

## 运行测试

Windows 上 `node --test` 传目录会报 `MODULE_NOT_FOUND`，需逐文件运行：

```powershell
node --test --test-force-exit docs/design/stage7/g3/test/auth.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/external.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/faults.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/identity.binding.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keys.multiprocess.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keys.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keystore.failclosed.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/multiprocess.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/robustness.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/round7.test.mjs
```

实测环境 Node v26.4.0：第七轮 10 个文件 49 项（原有 9 文件 42 项 + 新增 `round7.test.mjs` 7 项），49 pass / 0 fail；连同 protocol-tests 60 项与 checker-mutations 9 项合计 118 项全过。第七轮完整原始输出见 [`test-output-round7.txt`](test-output-round7.txt)，第六轮 [`test-output-round6.txt`](test-output-round6.txt)，第五轮 [`test-output-round5.txt`](test-output-round5.txt) 未改动。

## 边界

本机 loopback 两进程、进程级 SIGKILL 故障注入、假外部工具，均不等于跨机/掉电/真实外部服务验证；信任锚在测试里由 helper 带外写入，未实现真实设备注册的人工核对流程。
