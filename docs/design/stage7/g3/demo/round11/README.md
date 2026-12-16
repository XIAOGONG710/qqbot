# 第十一轮 · 用原话接续展务

[六个窗口实测](../../../report-round11.md) · [脱敏观察值](evidence.json) · [完整回归](../../test-output-round11.txt)

## 在本机复跑

仓库根目录，Node.js 26。无需登录账号、启动聊天客户端或配置 API 密钥。

```sh
node docs/design/stage7/g3/demo/round11/run.mjs
node --test --test-concurrency=1 --test-timeout=60000 docs/design/stage7/g3/test/round11.test.mjs
```

演示拒绝所有额外参数。它用当次生成的工单和回执，在系统临时目录启动 G3 权威与副本，重启后再核对。页面、终端和模型使用[合成替身](sample.mjs)，不从原生证据文件读取答案。输出的 `nativeCalls` 应为 0。样本中的交期、工作项与实测不同。

| 演示字段 | 预期值 | 检验内容 |
| --- | --- | --- |
| `codexFirstAnswerKey` | `[false,true]` | 同一问题，对照答复没有工单号，接入后有 |
| `chatReceipt` | `[false,true,true,true]` | 分别核对 D 的三次回复和 E 的第一次回复 |
| `correctedDateTerm` | `[true,true]` | 原 Codex 窗口和新 ChatGPT 窗口都出现新交期用词 |
| `revisions` | `[2,3,4]` | 撤回交期、完成待办、重新确认交期 |
| `unrelatedTerms` / `otherUnchanged` | `false` / `true` | 未见另一展的特征词，另一份任务没有随之修改 |

特征词只能证明字面匹配。实测判断还要查原始提问、过程事件、确切回执和人工因果复核。故意给最后一页换成“不知道”时，复核器会如实返回最后一项为假。

## 接口和边界

1. [route.mjs](route.mjs) 核对两轮来源，识别这个实验的展名、简称和部分追问。遇到多个候选、换话题和无法确认的指代就返回 `need_topic`。宿主可追问或普通聊天，不会猜一份旧记录塞进来。
2. [journal.mjs](journal.mjs) 用原始投影和带版本的任务引用恢复事实。投影先写，任务引用成功才可见。读取时逐一复算引用和进度。使用一个合成身份，一个权威写入者。实验控制器在本机提交，授权范围由宿主控制。未实现跨人物的授权判断。
3. [lab.mjs](lab.mjs) 的 `createLab(source)` 接受宿主固定的初始两轮页面。每个新窗口单独 `connect(surface, deliver)`，其后只需 `ask(用户原话)`。回调收一条已选好资料的发送计划，回传已确认的会话、轮次、原文回显及最终答复。记录变化会丢弃过时结果，已送进原生窗口的内容不能追回。结束时必须 `await lab.close()`。
4. [ports.mjs](ports.mjs) 的 `codexPort` 接收已初始化的 `call` 和 `finish`。实测宿主按会话和轮次合并消息及完成通知。`bindCodex` 把这一层封装成 `call` 和 `subscribe` 的接口，订阅返回取消函数。仅当宿主明确提供相应能力时才可能连到真实服务。实测后的封装用假传输验证了早到通知、超时和冲突。
5. `chatPort` 要求宿主先绑定本轮已确认的测试页和一次发送再回读的函数。实测用受控宿主核对发送和回读。`bindChat` 把它拆成 `send(threadId, prompt)` 与只读的 `read(threadId)`。后者返回带目标与原生页的快照。超时暂停，禁止自动重复投递。新窗口的创建、数量和费用上限由获准宿主掌握。
6. `lab.bindSubmit({ session, cwd })` 提供只读的 `UserPromptSubmit` 输入输出转换。只接受指定实验会话和目录，按轮次去重，忽略显式子代理标记。只读问题，不读 `transcript_path`。它依赖受信宿主维持的活动账本与窗口绑定，不是独立安装程序。没有安装钩子或修改任何客户端设置。
7. [audit.mjs](audit.mjs) 使用宿主的已核对观察值进行离线重演，复算每一次应提供的字段及最终版本。原生聊天、服务端内部检索及模型推理无法通过本机演示重现。

这些适配器只适用于本文的短合成场景。每次 `ask` 只允许当前问题的相关事实。收到用户明确陈述可以确认日期，虚构进度更新只能由指定工作请求触发。没有对任意对话自动提取长期偏好，也没有对某个人物的真实记忆做写入。
