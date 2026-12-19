# 第十七轮演示：自描述共享记录（离线）

本目录只做离线格式、模拟页面与受控变更，不连接 Chat/Codex/Dot，不调用平台，不写真实资料。

- [record.mjs](record.mjs)：纯文本自描述格式 `当前进度/v2`。头部写明格式、记录版本、最近更新来源/依据/变更号；每个字段单独一行，带值、状态（已确认/未定/已撤回/未知）、来源、依据。行顺序无关。旧列序行可由 `upgradeLegacy()` 保留值和最近入口，逐字段的原作者标记为未知。
- [run.mjs](run.mjs)：合成单段页面的 T01–T10 离线闭环与 C01 旧版并发拒绝。页面版本号/序列号用内存和哈希模拟，**不代表真实平台写入成功**。
- 测试：[原始测试](../../test/round17.test.mjs)和[独立复核](../../test/round17-review.test.mjs)。

## 运行（仓库根目录）

```powershell
node docs/design/stage7/g3/demo/round17/run.mjs
node --test --test-reporter=spec docs/design/stage7/g3/test/round15.test.mjs docs/design/stage7/g3/test/round16.test.mjs docs/design/stage7/g3/test/round17.test.mjs docs/design/stage7/g3/test/round17-review.test.mjs
```

## 真实 T01–T10 尚未执行

第十七轮的证据只覆盖离线模拟。模拟回执随内存页保存，来源为声明值。撤回后旧值仅供本地核对，展示时必须按状态过滤。真实写回和审批另列第十八轮。
