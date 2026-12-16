# 第十轮离线演示 · 重启后接着做

[原生实测报告](../../../report-round10.md) · [脱敏观察记录](evidence.json) · [测试输出](../../test-output-round10.txt)

在仓库根目录使用 Node.js 26 运行。

```sh
node docs/design/stage7/g3/demo/round10/run.mjs
```

这条命令不读账号、旧对话、真实记忆或模型配置，不发消息。参数一律拒绝，包括 `--live`。需要可写的系统临时目录、仓库的 `.tmp` 和本机回环连接。演示用新生成的测试码和不同于实测的工作项，进程、账本、重启和提案走 G3。页面与回答由程序构造，运行结果不能增加原生实验的样本数。

## 读结果

| 输出 | 预期 | 含义 |
| --- | --- | --- |
| `mode` / `nativeCalls` | `offline-synthetic` / `0` | 全程离线，无客户端实发 |
| `comparison.codeInBlindAnswer` | `false` | 对照回复没带北册核对码 |
| `comparison.codeInCodexAnswer` | `[false,true]` | 模拟首查失败，在重试的回答中找到核对码。进度行单独检查 |
| `comparison.receiptInChatAnswer` | `[false,true]` | 交接前无回执，交接后对同一问题有正确回执 |
| `comparison.restoredProgressTerms` | `true` | 末次回复出现两项已完成工作与下一步。语义仍需人工判断 |
| `comparison.otherTopicInAnswers` / `otherUnchanged` | `false` / `true` | 未命中南册特征词，南册视图也未变化 |
| `revision` | `2` | 第二版任务已在两个重启后的工作进程中读回 |

## 如何复核

- [sample.mjs](sample.mjs) 生成替身页。[source.mjs](source.mjs) 复用第九轮的 [checkPage](../../lib/native-window.mjs)，只读本实验能解析的回复。实际网页和桌面发送由另行获准的宿主完成。
- [lab.mjs](lab.mjs) 让旧副本缺席改期，再冷启动、追平、停机。回调结束后按原目录恢复，核对双方视图，签名提案必须从第 1 版进入第 2 版。重启后再次比较。实验里两册属于同一个合成身份。
- [recall.mjs](recall.mjs) 提供两种实验模式。原生测试使用双册临时快照和原问。演示使用后加的 `{ question }`，由宿主先选出唯一册别，再只写这一册。无唯一命中时停止。识别依赖明确册名，不支持任意指代。
- [facts.mjs](facts.mjs) 核验回执是否被任务引用，独立重建预期进度，分开记录改期原因和撤回原因。[audit.mjs](audit.mjs) 核对四页、题面、交接正文和结果。因果判断与真实关页重开需另行取证。
- 原生结果在 [evidence.json](evidence.json) 中只保留脱敏指标。该文件不作为演示输入。原生页标识、消息原文、工具调用原文及实际回执均未收录。

## 有限范围内的回归

```sh
node --test --test-concurrency=1 --test-timeout=60000 docs/design/stage7/g3/test/archive.test.mjs docs/design/stage7/g3/test/round10.test.mjs
```

临时查询文件只在回调期间使用，十分钟后读取程序拒绝返回。正常结束及回调失败会清除文件。若进程被强制终止，过期不等于磁盘内容已删除。此实验信任本机控制器和系统账号，摘要不能替代调用者身份验证。不应放入真实聊天材料。
