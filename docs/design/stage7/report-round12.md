# 第十二轮 · Codex 提交前钩子的绑定与信任审核（离线实验层）

2026-12-16 ｜ `stage7-g3-review-fixes` ｜ 基线 `2aa005d9` ｜ 纯离线合成，未接生产、未装钩子

**这一轮把 Codex `UserPromptSubmit` 钩子的输入、按 `currentHash` 记的信任账本和本机回环宿主接了起来，验收只到离线实验层。** 真实 Node 子进程当桥接，只投影白名单字段，只连本机回环 host；只有宿主按钩子报告的 hash 明确批准过，才给附加上下文；未报告、未审批、改 hash、撤销、禁用、坏账本一律拒绝。新增 13 项测试和离线演示通过，第十一轮 23 项回归通过。没有安装钩子到用户项目，没有调用 Codex/ChatGPT 客户端或模型，没有访问外网；原生 Codex 桌面的 UI 信任审查没有做。

[离线复跑与模块边界](g3/demo/round12/README.md) · [完整测试输出](g3/test-output-round12.txt)

## 1. 为什么停在离线层

第十一轮已经验证受控入口（ChatGPT 与 Codex 的适配器）能通过 `lab.bindSubmit({session,cwd})` 拿到一份上下文。这轮要接的是真实 Codex `UserPromptSubmit` 钩子的输入形态和信任审核。此前在隔离的 `CODEX_HOME` 临时项目里实测过 `codex app-server` 的 `hooks/list`：项目级 `.codex/hooks.json` 会被解析，返回的 `hookKey` 形如 `<项目>\.codex\hooks.json:user_prompt_submit:0:0`，`trustStatus` 是 `untrusted`，`currentHash` 是 `sha256:<64 位小写 hex>`；即使 `config.toml` 里项目 `trust_level` 是 `trusted`，钩子仍是 `untrusted`。项目信任不等于钩子信任，要经过 Codex 客户端里的信任审查。往用户项目装钩子、点客户端里的信任、或者用绕过 flag，都不在本轮里。

## 2. 四个模块

- [trust.mjs](g3/demo/round12/trust.mjs)：`createTrustStore(file)` 维护 `{version:1,entries:{...}}`，`status` 返回 `trusted|untrusted|modified|revoked|corrupt`。无记录、非法 key/hash 返回 `untrusted`；hash 一致为 `trusted`，不一致为 `modified`；撤销固定为 `revoked`；文件坏、版本或结构不对时不崩，`status` 返回 `corrupt`，`approve` 抛错。保存用同目录临时文件 `wx` 写完再 rename 覆盖。
- [bridge.mjs](g3/demo/round12/bridge.mjs)：`pickInput(raw)` 只显式取六个字段并校验：`hook_event_name` 必须是 `UserPromptSubmit`，`agent_id` 必须为空（子代理不接），`session_id` ≤512、`turn_id` ≤256、`cwd` ≤1024、`prompt` 1–4096 字符；`transcript_path` 带抛错 getter 也不碰。作为主模块只认 `--endpoint <文件>`；stdin 上限 64KiB、端点文件上限 4KiB、只连 `127.0.0.1`、1500ms 超时；任何错误都只输出 `{}` 并退出 0，stdout/stderr 不带 token 或调试文本。桥只接受 `hookSpecificOutput.hookEventName==='UserPromptSubmit'` 且 `additionalContext` 非空的返回。
- [host.mjs](g3/demo/round12/host.mjs)：`createHookHost({lab,endpointFile,trustFile,hookKey,now})` 在 `127.0.0.1:0` 监听，随机 24 字节 token 只写进端点文件，用 `timingSafeEqual` 比较；单行 ≤16KiB、超时 1500ms。顺序是 token → 输入投影 → 会话绑定与 cwd 匹配 → 信任（没 report 记 `untrusted`；`enabled:false` 记 `disabled`；否则拿 `reportHook` 的 `currentHash` 去账本查，只有 `trusted` 才调用 handler）。审计项只有 `at/reason/session(sha256 前 8 位)/output(bool)`，不含 prompt、cwd、原始 session、token、端点路径或 `transcript_path`；`close()` 关连接并删端点文件。
- [run.mjs](g3/demo/round12/run.mjs)：离线演示。用 `samplePage` 合成两轮溪桥展/竹桥展展务，起一套 round11 的 `createLab` 双进程，临时目录在系统 temp 下（`dsh-round12-`），用真 `bridge.mjs` 子进程跑 7 步：no_report → unapproved → approved → modified → reapproved → revoked → after_restart。拒绝多余参数，结束时关 lab、删临时目录。

## 3. 验证结果

- `node --test --test-force-exit docs/design/stage7/g3/test/round12.test.mjs`：13 项全过（12.7s）。覆盖 bridge 坏输入/坏 JSON/子代理/超长 stdin/坏端点都 `{}` 退出 0、对端只连不回时 1500ms 超时、信任状态语义与非法入参 fail-closed、生命周期与持久化、重启恢复、`enabled:false` 与坏账本、错 token、双会话隔离与 cwd 不匹配、`transcript_path` 不读不泄露、lab 重启、host 关闭删端点、审计脱敏、离线演示拒绝额外参数。
- `node docs/design/stage7/g3/demo/round12/run.mjs`：exit 0，`mode:'offline-hook-lab'`、`nativeCalls:0`、`bridgeSubprocesses:7`，7 步结果和 `auditReasons` 一致，`passed:true`。
- `node --test --test-force-exit docs/design/stage7/g3/test/round11.test.mjs`：23 项全过（9.8s），第十一轮回归未受影响。
- 上面三段的完整原始输出都在 [test-output-round12.txt](g3/test-output-round12.txt)（由 CodeBuddy 生成；我又独立跑了 round12 测试和 `run.mjs`，结果一致）。

## 4. 边界和回退

- 只在隔离临时 `CODEX_HOME` 里验证过 `hooks/list` 对项目 `.codex/hooks.json` 的解析与 hash；没有在真实用户项目里装钩子，没有做原生 Codex 桌面 UI 的信任审查，没有验证真实客户端会执行桥接并注入上下文，也没做“绑定窗口 vs 空白窗口”的原生对照。这些都要用户点头后单独做。
- 没有改动 `main`（仍在 `38a13296`），生产代码、真实角色资料、长期记忆、原始聊天都没有动。
- 本轮单独提交在 `stage7-g3-review-fixes`。回退时可 `git log -1 --format=%H -- docs/design/stage7/report-round12.md` 定位后 `git revert <提交号>`。
- 已知小口子：trust.mjs 的 `revoke()` 作用在坏账本上时会清掉 corrupt 标记并覆盖写，放行仍被拒绝（状态为 revoked），但原来的坏账本证据不保留；记入风险 R-67。所有测试只在 Windows + Node v26.4.0 下跑过。
