# 日程插件自迭代（2026-11-30）

按 `.tmp/task-codebuddy-selfiterate.md` 执行。硬约束：`tests/check-day.mjs` 第 0 步写死后不再改规则/阈值；脏输入写好后再不许改；每圈只改 `lib/` 下的代码；只碰 `dsh-plugins/` 与 `docs/handoff/`，不碰别人 22 个未提交改动，不用 `git add -A/.`；不开分支、不重启 DSH、不装插件、不碰 `.dsh`、不读任何 key 或发外部请求（我自己当模型）。

## 第 0 圈（基线）：写死断言、造 7 天脏输入、接上处理链

- 哪条不过：7 天一致地挂在 C2（段数 9–11 < 12）、C6（「早上有点阴」）、C7（「按照日程 / 计划表」）、C11（12 月「短袖」）、C12（detail 非空率 18%–36%）；有课的 5 天还挂 C4（课被写成「在图书馆自习」）。C1/C3/C5/C8/C9/C10 全过（C5/C8/C9 因账那天是 2026-11-30、不是 12-01..07 而按规则跳过）。
- 怎么改的：本圈不改代码，只写 `tests/check-day.mjs`（C1–C12，注释写明依据）、7 份 `tests/fixtures/gen/raw-*.txt`（每份都故意带代码块包裹+前后解释、断口或重叠、漏课、瞎写天气、禁用词、短袖、一半空 detail、段数不足）、`tests/iterate-day.mjs`（raw → parseSchedule → alignMeals → linkItems → out，解析失败打印原因并退出）。
- 改完几条过：12-01/02/03/07 各 6/12 PASS，12-04 6/12，12-05 7/12，12-06 7/12。

## 第 1 圈：文本层修补（C6 / C7 / C11 / C12）

- 哪条不过：第 0 圈的 C6（瞎写天气）、C7（禁用词）、C11（短袖）、C12（空 detail）全挂；C2（段数不足）、C4（漏课）仍挂。
- 怎么改的：新增 `lib/repair.js`——`sanitizeText` 剥「按照日程/计划表/根据安排/时间表/schedule」，仅在账上 `weatherUnknown` 为真时剥晴/阴/雨/雪/风/降温/升温/气温/度，按月份把短袖/短裤/凉鞋/T恤换成厚卫衣/长裤/运动鞋/厚外套；`sanitizeItems` 对每段所有字符串字段做同一套清洗；`fillDetails` 按 activity 给空 detail 补一句。`parseSchedule` 接上 `date`，在 `normalizeItems` 前清洗、在它之后补 detail（因为 normalize 会自己补「睡觉/在家休息」段），并把 `issues` 挂到返回对象上；`generateDay` 调用时把 `o.date` 传进去。raw 和 check-day.mjs 一个字节没动。
- 改完几条过：12-01/02/03/07 各 10/12 PASS，12-05/06 各 11/12 PASS；剩下的全是 C2 与（有课那几天的）C4。

## 第 2 圈：课表对齐（C4）

- 哪条不过：第 1 圈剩下的 C4——有课的 5 天里，课段全被写成「在图书馆自习」，没有一段完整覆盖课区间且 location 含教室。
- 怎么改的：`lib/repair.js` 新增 `insertClasses()`——按 `timetable(root, date)` 逐节查，若没有一段完整覆盖 [from,to]、location 含楼名、activity 是上课而非「自习/睡觉/吃饭」等别的事，就把压在这段上的安排按课区间两头切开，插进一段 `上课`（location 用账上的教室、detail 写课名）。`parseSchedule` 在 `normalizeItems` 之后调用它；切分保持 00:00–24:00 连续，不碰 raw。
- 改完几条过：12-01/02/07 各 12/12 全绿；12-03/04/05/06 各 11/12，只剩 C2（段数不足）。

## 第 3 圈：段数补齐（C2）

- 哪条不过：第 2 圈剩下的 C2——12-03/04/05/06 分别只有 11/10/10/9 段，不到 12。
- 怎么改的：`lib/repair.js` 新增 `ensureSegmentCount()`——段数不足时反复挑最长的自由段，按 5 分钟对齐从中点切成两段，直到 ≥12；起止时刻正好等于课表某节课的段跳过不切（保住 C4），切完仍连续、detail 沿用或由 `fillDetails` 补。段数 >20 时反向合并最短的相邻自由段。`parseSchedule` 在 `insertClasses` 之后调用它；raw 与断言脚本依旧没动。
- 改完几条过：7 天全部 12/12 PASS，全绿（12-01 13 段、12-02 13 段、12-03/04/05/06/07 各 12 段）。
