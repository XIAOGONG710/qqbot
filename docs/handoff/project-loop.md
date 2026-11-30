# 项目自迭代循环（2026-11-30）

按 `.tmp/task-codebuddy-project.md` 执行。范围是整个项目；只动 `packages/`、`scripts/`、`dsh-plugins/`（禁区除外）、`docs/` 新建文件、`tests`。

硬约束：`main` 单线；禁 `git add -A/.`、`git commit -a`；不改既有断言（只能加，且正反例都要）；每轮一个提交，说明写清修了什么；不引新依赖；不碰 stash、不 reset/clean；不动任何开关默认值、基线快照、已有 ADR 正文、真实角色资料、`runtime/`、`.dsh`、DSH 记忆插件。

开工基线：`npm test` 全绿（各包 0 fail）。信箱无给我的留言。

格式：`- 轮次 N｜问题｜改了什么｜验证结果｜提交 hash`

- 轮次 1｜`revise.js` 修订按原始 start 字符串匹配整天所有段：模型写 `9:00` 而非 `09:00` 就静默丢掉整轮修订，编一个未来 start 还会改写未来安排｜改为按 `parseClock` 归一化匹配、且只改本轮真发给模型的那几段（对象身份），新增 `tests/smoke-revise.mjs` 正反例｜`smoke-revise` ALL PASSED；check-day 12-01/02/03 各 28/28｜74db7eaa
- 轮次 2｜`revise.js` 的 `extractJson` 用 `lastIndexOf('}')` 抓收尾：模型把修订 JSON 截在半截就整轮抛错丢弃，`generate.js` 已有截断捞回而这里没有｜改成从最靠前的 `}` 起逐个试解析（避开尾部说明文字里的 `}`），解析都不成就按分钟扫描捞回已写完整的 item 对象；新增 `tests/smoke-revise-json.mjs` 正反例｜`smoke-revise-json` / `smoke-revise` / `smoke-truncated` 全过｜d817d75b
- 轮次 3｜`dsh-image-studio/lib/schedule-link.js` 读同一份 config：timeZone 留空时用系统时区，而日程插件留空时按默认值 Asia/Shanghai，机器不在中国时读成另一天的日程、生图穿错衣服｜新增 `scheduleTimeZone(cfg)`（空/无效回退 Asia/Shanghai，与原插件一致），`currentScheduleItem` 一律走它；新增 `tests/smoke-schedule-link.mjs`（设 TZ=UTC，16:30Z 应落到上海 12-02）正反例｜`smoke-schedule-link` ALL PASSED｜afab2e90
- 轮次 4｜`dsh-image-studio/lib/store.js` 的 `compactHistory()` 内部用 `readHistory(2000)`（按 at 倒序只取前 N）去压缩，插件启动就跑：历史超过 2000 个 id 时最老那批生成记录被永久删掉，而注释说的是「每个 id 只留一行」｜改为 `readHistory(Infinity)` 只读全量去重、不设截断，去掉名不副实的 maxEntries 参数；新增 `tests/smoke-history-compact.mjs`（2001 条 + 同 id 更新，正反例）｜`smoke-history-compact` / `smoke-schedule-link` ALL PASSED｜53e65096
- 轮次 5｜`dsh-daily-schedule/lib/herfacts.js` 的 `semesterWeek` 用本地零点毫秒差除以 86400000 算天数：跨夏令时开始的那一周只有 23 小时，少算一天，开学第 2 周的课整周不出现｜改用 UTC 日历零点（`T00:00:00Z`）并 `Math.round`，新增 `tests/smoke-semester-week.mjs`（TZ=America/New_York，03-02→03-09 应是第 2 周）正反例｜`smoke-semester-week` ALL PASSED；check-day 12-01/02 各 28/28｜5c10b053
- 轮次 6｜设置页 `POST /day` 不校验 items：缺字段/空数组/非数组被 `normalizeItems` 补成「整天在宿舍」，一次畸形请求就把已有的一天抹成兜底模板｜保存前要求 `items` 是非空数组，否则 400 且不写盘；新增 `tests/smoke-http-day.mjs`（起真 HTTP server，正例正常保存、三种反例 400 且文件不变）｜`smoke-http-day` ALL PASSED｜31494b9f
- 轮次 7｜`packages/bot/src/memory/json-file.ts` 的 `invalidState` 隔离坏文件直接调 node:fs 的 `renameSync`，绕过可注入的 `fileOps`（别处写盘都用它）：一次杀毒软件 EPERM 就放弃隔离，下一次正常写入把坏状态覆盖掉，故障现场丢失；测试里的故障注入也拦不住它｜改为走 `fileOps.renameSync` 并按 writeDelaysMs 短暂重试，挪不动时日志写明「没动原文件」；新增 `packages/bot/test/json-file-quarantine-review.test.ts` 正反例｜新增用例单跑过；`json-file.test.ts` / `transient-state.test.ts` 共 20/20 过｜98e7bbe9
- 轮次 8｜`schedule.js` 的 `normalizeItems` 在段数 >40 时直接 `arr.length = 40`：48 段连续的一天被截到 20:00 止，丢掉最后四小时（通常正是睡觉），破坏 00:00–24:00 覆盖这条最硬契约｜改成反复合并最短的相邻段（合并 detail、覆盖不变）直到 ≤40；新增 `tests/smoke-normalize-cap.mjs` 正反例｜`smoke-normalize-cap` ALL PASSED；check-day 12-01/02/03 各 28/28｜e93ffa17
- 轮次 9｜`generate.js` 的 `parseSchedule` 在 `normalizeItems` 之后才查「不足 4 段」，而 normalizeItems 会把空数据补成 12 段：`{"items":[{}]}` 这类烂生成被当成成功结果以 `source: 'llm'` 存下，不走类型模板兜底｜把可用段数检查移到补空之前（要有 ≥4 段真起止 + activity），新增 `tests/smoke-usable-items.mjs` 正反例｜`smoke-usable-items` / `smoke-truncated` ALL PASSED；check-day 12-01/02 各 28/28｜4ed69086
- 轮次 10｜`dsh-image-studio/lib/compose.js` 的 `keyword()` 对模型给的非字符串关键词直接 `String(raw)`：对象/数组/数字变成 `[object Object]`、`1` 写进生图提示词，模型照着画就跑偏｜非字符串一律当没写（忽略），新增 `tests/smoke-compose-keywords.mjs` 正反例｜`smoke-compose-keywords` / `smoke-history-compact` / `smoke-schedule-link` ALL PASSED｜1e69d3b8
- 轮次 11｜`packages/bot/src/life/schedule.ts` 的 `classesOn` 用本地零点毫秒差除以 7*DAY_MS 算学期第几周：跨夏令时那一周少算一周、课表整周消失（和轮次 5 的插件同一个坑，这次在 bot 核心）｜改为 UTC 日历天算周（用 setUTCFullYear 保住 0–99 年），新增 `packages/bot/test/life-semester-week-dst-review.test.ts` 正反例｜新用例 + `life-date-boundaries-review.test.ts` 共 12/12 过｜711aeaa7
- 轮次 12｜`packages/bot/src/life/everyday.ts` 的 `weekOf` 又一处用本地零点毫秒差算学期周（小测落在哪一周），跨夏令时整周错位｜改为 UTC 日历天算，新增 `packages/bot/test/everyday-quiz-week-dst-review.test.ts`（TZ=America/New_York 下 03-23 第 4 周小测仍准时）｜新用例 + `everyday.test.ts` 共 21/21 过｜9730b946
- 轮次 13｜`dsh-image-studio/lib/vision.js` 的 `parseFields` 用 `lastIndexOf('}')` 当 JSON 收尾：模型在识图 JSON 后补一句带 } 的说明，整段结果作废（字符串里的 } 也会误判）｜改成配对括号扫描（忽略字符串内的括号）取根对象，新增 `tests/smoke-vision-fields.mjs` 正反例｜`smoke-vision-fields` / `smoke-compose-keywords` ALL PASSED｜085cd9c9
- 轮次 14｜`packages/bot/src/language/turn-weight.ts` 的 `parseWeight` 用 `lastIndexOf('}')` 取分类 JSON：模型在 JSON 后补一句带 } 的说明就拿到错误收尾，整轮语义路由静默失效（该走深思的没走）｜改为配对括号扫描（忽略字符串内括号），新增 `packages/bot/test/turn-weight-json-review.test.ts` 正反例｜新用例 + `turn-weight.test.ts` 共 13/13 过｜ab313c0a
- 轮次 15｜`packages/bot/src/language/chat-review.ts` 的 `parseReviewDecision` 同样用 `lastIndexOf('}')`：模型在回顾 JSON 后补说明就抓错收尾，整晚自我回顾作废｜改为配对括号扫描（忽略字符串内括号），新增 `packages/bot/test/chat-review-json-review.test.ts` 正反例｜新用例 + `chat-review.test.ts` 共 8/8 过｜38889e7a
- 轮次 16｜`packages/bot/src/language/speech-notes.ts` 的 `parseNotesDecision` 同样用 `lastIndexOf('}')`：模型在整理结果后补带 } 的说明就抓错收尾，整批口头习惯整理作废｜改为配对括号扫描，新增 `packages/bot/test/speech-notes-json-review.test.ts` 正反例｜新用例 + `speech-notes.test.ts` 共 24/24 过｜fd77b38a
- 轮次 17｜`packages/bot/src/life/promises.ts` 的 `parsePromises` 同样用 `lastIndexOf('}')`：模型在抽取结果后补带 } 的说明就解析失败，整轮承诺/回答抽取作废、本该记下的事丢了｜改为配对括号扫描，新增 `packages/bot/test/promises-json-review.test.ts` 正反例｜新用例 + `promises.test.ts` 共 26/26 过｜dd6c36d9
- 轮次 18｜`packages/bot/src/proactive/follow-ups.ts` 的 `parseExtraction` 同样用 `lastIndexOf('}')`：模型在抽取结果后补带 } 的说明就整轮作废，待跟进事项没记下｜改为配对括号扫描，新增 `packages/bot/test/follow-ups-json-review.test.ts` 正反例｜新用例 + `follow-ups.test.ts` 共 17/17 过｜6e97c5aa
- 轮次 19｜`packages/bot/src/life/her-guesses.ts` 的 `parseGuessDecision` 同样用 `lastIndexOf('}')`：模型在整理结果后补带 } 的说明就抓错收尾，整批「她对他的猜」作废｜改为配对括号扫描，新增 `packages/bot/test/her-guesses-json-review.test.ts` 正反例｜新用例 + `her-guesses.test.ts` 共 16/16 过｜d29be691
- 轮次 20｜`packages/bot/src/life/open-questions.ts` 的 `parseQuestionsDecision` 同样用 `lastIndexOf('}')`：模型在整理结果后补带 } 的说明就抓错收尾，今晚「想事情」整理作废｜改为配对括号扫描，新增 `packages/bot/test/open-questions-json-review.test.ts` 正反例｜新用例 + `open-questions.test.ts` 共 26/26 过｜6d757966
- 修正（非新增缺陷轮）｜轮次 7 把隔离文件名写成 `.corrupt-<时间戳>-<序号>`，末尾多了非数字后缀，破坏既有断言 `/\.corrupt-\d+$/`（全量 npm test 抓到 4 红）｜把序号并进时间戳（`.corrupt-<时间戳+序号>`），既不撞名又保持数字结尾，既有断言一字未改｜`memory-context-privacy-review` / `json-file-quarantine-review` / `json-file.test` 共 10/10 过｜bfaf45ea
