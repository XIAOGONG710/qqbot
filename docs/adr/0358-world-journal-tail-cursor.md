# ADR 0358：世界账的尾游标——同一段租约内只读新追加的那截字节

日期：2026-12-09
状态：已落地（`packages/world`，未接宿主）
关联：0354（world 模块）、0355（单写者闸门）、0356（按日分片，默认关）、0357（租约内读缓存）

## 起因

0357 把「同一把租约里反复整本读」变成了内存数组复用，但每次 `readAll()` 仍要把整本 JSONL `readFile` + 逐行 `JSON.parse` 一遍才建得出那个数组。20000 行账本一次全量 parse 实测约 13ms（0357 探针：9 次读 119.52ms），`advanceAt()` 一轮要三次 `readAll`，`past()` 的时间窗还要 `filter` 两遍。账本按天涨，这个成本就按天涨。

这一批把「读全账」真正变成「读增量」：**给每个参与合并的文件记一个字节游标，只要它还在那儿没动过、末尾长出来的就是新行，只读那一段、只 parse 那几行。**

## 决定

`fileJournal` 的缓存结构（`journal.ts` 的 `ReadCache`）把原来那张 `sizes: Map<文件, 期望大小>` 换成 **`cursors: FileCursor[]`**：

```ts
interface FileCursor { file: string; offset: number; index: number; count: number }
```

- `offset`——这个文件已经读到第几个字节，**永远停在一个 `\n` 之后**。`[offset, size)` 就是没读过的尾巴。
- `index` / `count`——这个文件的记录在合并数组里从哪开始、占几行。新尾插回原位置靠它，不是靠猜。

`cacheOk()` 从「返回 bool」改成返回**三态判定**（`journal.ts:270` 起），任何一处读、写、`readRange` 都走它，不许自己判：

1. 没给 `gate` → `{ok:false}`，压根不建游标（0357 那条一票否决保留）；
2. `token` 或 `epoch` 变了 → `{ok:false}`；
3. 分片目录名单变了 → `{ok:false}`（名单用 `shards` 现算，不再比建缓存时存的字符串）；
4. 逐文件 `stat`：`size < offset` → `{ok:false}`（被截短或整个换掉，游标指到了不存在的字节）；`size === offset` → 这段没长；`size > offset` → 记成一段待读新尾；
5. 全都没长 → `{ok:true, mode:'fresh'}`，直接回缓存数组；有长 → `{ok:true, mode:'tail', parts}`。

**分片模式另加一条**：老账本 `path` 是冻结的（0356 定的），它只要有任何变化（含大小变大）一律 `{ok:false}` 整本重读，绝不当成「新尾」——因为它的行必须排在所有分片之前，从尾部插会破坏合并顺序。这条判据在 `journal.ts:289`。

新尾用 `createReadStream(file, { start: offset, end: size - 1 })` 读（只取这一段），在拿到的缓冲里找**最后一个 `\n`**：`[0, 那个位置]` 是完整行，parse 出来 `splice` 进该文件原本的位置后面，`offset` 推进到那个 `\n` 之后；**整段都没有 `\n` 就什么都不做**——既不 parse 也不推进，下次连这段一起重读，所以半个对象绝不会变成一条记录，也不会重复计。切字节位置安全的前提是 `\n`（0x0A）不可能出现在 UTF-8 多字节序列内部、也不可能出现在 `JSON.stringify` 的输出里（字符串里的换行被转义成 `\` + `n` 两个字符），这条写在 `journal.ts` 的注释里。

写侧配合：单文件 `append` 只有判定为 `fresh` 才保留缓存（`journal.ts:311-314`），写成功后除了 `records.push` 还把 `cursors[0].offset += Buffer.byteLength(line)`、`count += 1`——**自己写的字节数自己清楚，不用回头重读**；分片 `append` 仍直接 `cache = null`（`journal.ts:329`）。`readRange` 只在 `fresh` 时命中缓存，`tail` 情况走老路，且**不许拿它的部分结果建游标**。

`ReadInfo` 加了两个字段：`parsedLines`（这次真 parse 了几行）与 `tailBytes`（这次真读了几个尾字节），`onRead` 命中缓存也回调（`bytes:0`）。这两个数是给验收用的——「只读增量」这句话必须能被现场数出来，不然等于没测。

## 性能账（本机 win32 x64 / Node v26.4.0）

探针 `.tmp/world-b14/01/probe-tail-cursor.mjs`，合成 20000 行（1062000 字节），一轮模拟 `advanceAt` 的顺序：`readAll → append 2 → readAll → append 2 → readAll`，每种 3 轮取中位。原始输出 `.tmp/world-b14/01/probe-output.txt`。我复跑一次（`m03823`）：

- 无游标基线（不给 gate，压根不缓存）：中位 **47.61 ms**，三步 `parsedLines` = 20000 / 20002 / 20004；
- 有游标：中位 **28.22 ms**，三步 `parsedLines` = **20000 / 0 / 0**（后两次靠 append 推进的游标，一行没重解析）；
- **一轮加速 1.7×**（CodeBuddy 那台同脚本跑出 2.0×；机器抖动，这里以我复跑的 1.7× 为准）；
- 外部绕过闸门追加 2 行：`parsedLines = 2`、`tailBytes = 70`（等于实际追加字节）、`cached = false`——游标靠 `stat` 发现文件变大、只把新尾那 70 个字节读回来，这条最能证明「真的只读了增量」。

口径要说清楚：基线是「完全不带缓存」，所以 1.7× 里含 0357 的缓存收益。本批自己的净增益是**第二轮、第三轮不再整本 parse**：按 0357 量的约 13ms/次全量读算，一轮省掉两次 ≈ 26ms，占基线 47.61ms 的一半多——和 1.7× 对得上。

## 没做的事

- **分片模式的 `append` 仍作废整个缓存**（`journal.ts:329`），所以带分片跑 `advanceAt` 拿不到游标收益。下一批把它补上：当日分片文件落哪个自己知道、写字节数自己知道，让游标跟着推进即可，同一段租约内目录名单不会变。补完再谈 0356 的分片默认开——**在那之前分片仍默认关**（0356 的前置条件这条我确认过：光有读侧游标不够，写侧一作废就白干）。
- **`past()` 的时间窗仍从全量数组起步**：拿到游标数组后还是 `filter` 整本。真按日期只读相关分片是另一件事，得先给每个分片建 `at` 范围索引，这一批不做。
- **不改合并口径**：老账本在前、分片按日期升序接后，不按 `at` 重排（0356）。新尾一律插回该文件原段末尾，`applyTail` 从后往前插避免前面的 `index` 被带偏。
- **不动 `packages/bot`**：全仓没有任何包 import `@qqbot/world`，world 仍未接宿主。

## 已知极限

- 安全阀还是**文件大小 + 分片名单**：绕过闸门做等字节原地改写，游标看不出来，会读到旧值。前提假设「账本只追加、写都走闸门」同 0357；真要连这个也防，就得比内容哈希，代价是把这批省的全读回来，本末倒置。
- 分片模式下若老账本末尾**没有** `\n`（历史脏文件），它的 `size` 永远不等于 `offset`，每次读都触发整本重读——只是慢，不会错。
- `readTail` 读失败（文件被并发删走等）返回 null，调用方**退化成整本重读**，绝不拿半截结果作答。

## 验收（命令都能当场复跑）

- `cd packages/world && node --test "test/**/*.test.ts"` → **125/125**（既有 116 个一字未改，新增 9 个），`cancelled 0`；
- `npm run typecheck -w @qqbot/world` → 无输出、退出码 0；
- 全仓 `npm test` → 除 world 116→125 外，各包计数与本批改动前一轮完全一致，0 fail；
- 新增 `test/journal-tail-cursor.test.ts` 逐条带 `onRead` 计数断言，不是空转：等价性 oracle（外部追加三行后带游标读与**新实例无缓存整本读**逐字段一致、含顺序）；只 parse 新增行且 `tailBytes` 等于追加字节；截短后整本重读且不残留；分片凭空多一天 → 整本重读、老前新后；新 token / 崩溃接管 epoch 变大 → 第一次读绝不拿上一任游标；闸门内 `append` 后紧接的 `readAll` `cached:true` 且 `parsedLines:0`；分片模式下老账本被外部改动 → 整本重读且顺序不变；`readRange` miss 不建游标；无结尾 `\n` 的半行反复读不重复计、补全后一条不少。

## 悬着的事

- 分片 `append` 推进游标（上面「没做的事」第一条）→ 做完才评估 0356 默认开。
- `past()` 按日期裁剪读取。
- world 接宿主（`packages/bot` 调 `@qqbot/world`）：改的是她言行可见范围，动手前必须问用户。
