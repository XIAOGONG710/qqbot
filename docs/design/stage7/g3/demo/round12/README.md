# 第十二轮 · 钩子绑定与信任审核（离线实验层）

本目录只做离线实验层：真实 Node 子进程当桥接、`127.0.0.1` 回环 host、按 Codex 报告的 hash 记信任账、fail-closed、脱敏审计。
**没有安装任何钩子到用户项目，没有调用 Codex/ChatGPT 客户端或模型，没有访问外网。** 原生 Codex 桌面的 UI 信任审查没有做。

## 复跑

```sh
node docs/design/stage7/g3/demo/round12/run.mjs
node --test --test-force-exit docs/design/stage7/g3/test/round12.test.mjs
```

`run.mjs` 不接受任何额外参数（`offline_only`）。它用 `samplePage` 合成两轮展务，起一套 round11 的真实 lab（两个本机子进程），
在系统临时目录里生成端点与账本，用真 `bridge.mjs` 子进程依次演练：未报告 → 未审批 → 审批 → 改 hash → 重审批 → 撤销 → 重启后重审批。
输出 `mode:'offline-hook-lab'`、`nativeCalls:0`、`bridgeSubprocesses`、`steps`、`auditReasons`、`passed:true`；不会打印 token。

## 四个模块与边界

1. [trust.mjs](trust.mjs)：`createTrustStore(file)` 持久化 `{version:1,entries:{...}}`，`status` 给出
   `trusted|untrusted|modified|revoked|disabled|corrupt`，`approve`/`revoke` 用同目录临时文件 + rename 原子覆盖。
   非法 key/hash、坏账本一律 fail-closed。**本实现里坏账本固定记为 `corrupt`**（测试按这一值断言）：
   文件非法 JSON、版本不对、结构不对时 `createTrustStore` 不崩，`status` 返回 `corrupt`，`approve` 抛错。
2. [bridge.mjs](bridge.mjs)：导出 `pickInput(raw)` 做白名单投影（`transcript_path` 带 getter 也不读），
   作为主模块时只认 `--endpoint <文件>`；stdin 上限 64 KiB、端点文件上限 4 KiB、连接超时 1500ms。
   任何错误都只输出 `{}`，永远退出 0，stdout/stderr 不出现 token 或调试文本。
3. [host.mjs](host.mjs)：`createHookHost({lab,endpointFile,trustFile,hookKey,now})`。监听 `127.0.0.1:0`，
   随机 24 字节 token 只写进端点文件；单行 16 KiB、超时 1500ms，`crypto.timingSafeEqual` 同长比较。
   先查会话绑定，再算信任态；只有 `trusted` 才调用绑定的 handler。审计项只有
   `at/reason/session(sha256 前 8 位)/output`，不含 prompt、cwd、原 session、token、端点路径或 transcript_path。
   `enabled:false` 的报告固定记为 `disabled`。
4. [run.mjs](run.mjs)：上面的离线合成演示，退出码 0 才算成功。

这些边界不等于跨机、真实原生窗口或人工信任审查验证。
