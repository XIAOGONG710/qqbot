# 2026-12-02 上线：记忆窗口（7d3cad19）

用户 12-02 12:53 说「部署吧」。

## 上线了什么

`7d3cad19` 一个提交：记忆变淡放宽到 30/180 天、原文窗口 120 条、召回 16 条，阈值走 `dsh-plugins/dsh-linmengyao-memory/memory-thresholds.mjs` 那张表的默认值（她 11-27 自己定的口径）。

前一个 `f9c0993b`（把「按配对括号找 JSON 结尾」收成一个函数）已经在同一个 CHECKOUT 里。

## 实际动作

- 这台机器 12:02 整机重启，Koishi 12:07:04 由开机流程拉起，那时工作区已经是 `7d3cad19`（12-01 18:52 提交），所以**新代码随这次开机已经在跑**，没有额外的手动重启。
- 备份：`runtime/koishi/koishi.yml.bak-20261202-1255`。
- 开关快照：`exchange/live/koishi-2026-12-02-1255.yaml`（52 个开关）。
- 重启记录：`runtime/bot-shadow/restarts.log` 追加一行，`--to 7d3cad19 --kind behavior`，时间记 12-02 12:07。
- 上线预检：`npm run golive-check -- --live . --fetch` 无挡路项（它读不到 `runtime/koishi/koishi.yml` 是它自己的解析问题，文件在；这次不改开关，不影响）。

## 验证

- 12:07 启动日志无「配置有误」「插件没有启动」，档位、名单、天气、世界、记忆账本（554 条）都正常。
- 运行时取值：`RAW_MESSAGES=120 CLEAR_DAYS=30 VAGUE_DAYS=180`（`packages/bot` 里 tsx 直接 import `src/memory/fading.ts` 得到，与运行中的进程同一份源码）。
- 全量测试在提交前跑过：5527 项、0 fail。

## 回退

`git checkout f9c0993b` + 用 `runtime/koishi/koishi.yml.bak-20261202-1255` 覆盖 koishi.yml，再重启 Koishi。

## 没做的

- `dsh-plugins/dsh-daily-schedule` 与 `dsh-plugins/dsh-image-studio` 还没装进桌面 DSH（要 junction + `cordis.patch.yml` + 重启 DSH，还要先问她本人）。
