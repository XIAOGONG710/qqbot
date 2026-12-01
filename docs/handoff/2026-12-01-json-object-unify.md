# 把「按配对括号找 JSON 结尾」收成一个函数（2026-12-01）

## 起因

上一轮 CodeBuddy 的 20 轮改造发现：模型经常在 JSON 后面补一句说明，说明里带 `}`。
用 `text.lastIndexOf('}')` 当收尾，会把说明里的括号当成结尾，`JSON.parse` 整段失败——
那晚的自我回顾、承诺抽取、待跟进、想事情就整份作废。

那轮只改了 7 处，而且是**同一段约 13 行逻辑复制了 7 份**，另外还有 7 处同类代码没动。

## 这次做了什么

新建两个文件（一个语言一个插件，插件是 JS 不能 import TS）：

- `packages/bot/src/language/json-object.ts` → `jsonObjectEnd(text, start): number`
- `dsh-plugins/dsh-daily-schedule/lib/json-object.js` → 同名同行为

各调用点只保留自己的错误处理（有的返回 `undefined`，有的 `throw`，文案各处不同，不统一）。

替换的调用点：

| 文件 | 原来 |
| --- | --- |
| `packages/bot/src/language/chat-review.ts` | 复制的扫描 |
| `packages/bot/src/language/speech-notes.ts` | 复制的扫描 |
| `packages/bot/src/language/turn-weight.ts` | 复制的扫描 |
| `packages/bot/src/life/her-guesses.ts` | 复制的扫描 |
| `packages/bot/src/life/open-questions.ts` | 复制的扫描 |
| `packages/bot/src/life/promises.ts` | 复制的扫描 |
| `packages/bot/src/proactive/follow-ups.ts` | 复制的扫描 |
| `packages/bot/src/emotion/feeling-review.ts` | `lastIndexOf('}')` |
| `packages/bot/src/life/diary-insights.ts` | `lastIndexOf('}')` |
| `packages/bot/src/life/reading-takes.ts` | `lastIndexOf('}')` |
| `packages/bot/src/life/self-portrait.ts` | `lastIndexOf('}')` |
| `packages/bot/src/life/self-pursuits.ts` | `lastIndexOf('}')` |
| `dsh-plugins/.../lib/generate.js` `parseSchedule` | `lastIndexOf('}')` |
| `dsh-plugins/.../lib/generate.js` 穿搭解析 | `lastIndexOf('}')` |
| `dsh-plugins/.../lib/revise.js` `extractJson` | 逐个 `}` 试解析 |

`revise.js` 原本是「从最靠前的 `}` 起逐个试」，能工作但和别处两套写法；现在统一走 `jsonObjectEnd`，保留截断时捞半截 item 的兜底。

## 顺手修的上一轮遗留

`npx tsc -p .` 抓到两个上一轮引入的类型错误（测试没抓到，typecheck 抓到）：

1. `packages/bot/src/life/everyday.ts` 的 `startOf` 未被使用（第 12 轮改 `weekOf` 时留下的死函数）→ 删掉。
2. `packages/bot/test/everyday-quiz-week-dst-review.test.ts:11` 把 `quiz` 写成 `{ kind: 'math' }`，而 `CourseQuiz` 是字符串字面量 `'math' | 'core'` → 改成 `quiz: 'math'`。

**上一轮只跑了 `npm test`，没跑 `npx tsc -p .`，所以这两个没被发现。**

## 测试

- 新增 `packages/bot/test/json-object-review.test.ts`：函数本身（平、嵌套、字符串里的 `}`、转义引号、未闭合）+ 感受 / 日记发现 / 读书感想 / 我现在的样子 / 自己想做的事 五个解析函数的尾部说明反例。
- 新增 `dsh-plugins/dsh-daily-schedule/tests/smoke-json-object.mjs`：函数本身 + `parseSchedule` 在尾部说明带 `}` 时仍解析出整份日程。
- `npx tsc -p .` 无输出。
- `npm test`（packages/bot）全绿。
- 插件侧 smoke：`smoke-json-object` / `smoke-revise-json` / `smoke-revise` / `smoke-truncated` / `smoke-normalize-cap` / `smoke-usable-items` 全过。

## 新文件要登记的模块总表

`modules.test.ts` 会拿 `src` 下所有文件和 `platform/modules.ts` 的清单对，「新加文件忘了登记会红」。
`language/json-object.ts` 挂在语言模块（`'language/json-object.ts'` 跟 `chat-review.ts`、`speech-notes.ts` 排在一起），
然后 `node packages/bot/src/ops/modules-doc.ts` 重新生成 `docs/modules/`，`docs/modules/language.md` 多一行。
