# 日程 / 生图插件自迭代循环（2026-11-30）

按 `.tmp/task-codebuddy-loop.md` 执行。只动 `dsh-plugins/dsh-daily-schedule/` 与 `dsh-plugins/dsh-image-studio/`；
不碰工作区里别人的 21 个未提交文件，不用 `git add -A/.`，不改 `tests/check-day.mjs` 的 C1–C29，
不动 `lib/revise.js` 与 `lib/index.js` 的 revise effect，不开分支，不重启 DSH。

基线：`tests/check-day.mjs` 七天（12-01…12-07）全部 28/28 PASS；`smoke-plain-outfit`、`fake-react`、
`diff-qq-schedule` 通过；`smoke-host` / `smoke-client` / `smoke-wardrobe` 因原版 fixture 过期失败（非本循环引入），
`smoke-now` 因当前账 `weatherUnknown` 已消失而失败（断言过期，非本循环引入）。

格式：`- 轮次 N｜问题｜改了什么｜验证结果｜提交 hash`

- 轮次 1｜真模型偶发把日程 JSON 截在半截（没有收尾 `}`），整日退回模板，丢掉全部已生成内容｜`lib/generate.js` 新增 `salvageTruncated()`：扫描已写完整的 item 对象与 title/mood，捞回 ≥4 段继续走处理链，不足则照旧抛错；新增 `tests/smoke-truncated.mjs` 覆盖正例（截断/尾逗号）与反例（段数不足/无 items/无 JSON）｜`smoke-truncated` ALL PASSED；七天 check-day 仍 28/28；真模型 `gen-full 2026-12-02` 跑通，关键段「09:55-11:15 高等数学课 @知行楼704」「19:30-21:00 把作业补完 @宿舍」「23:30-24:00 刷手机拖到睡 @宿舍」｜待提交
