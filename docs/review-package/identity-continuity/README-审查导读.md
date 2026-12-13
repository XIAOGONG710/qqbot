# 审查导读

给冷清宁。这份文件是入口，其余九个文件按下面的索引看。

包内清单：

| 文件 | 是什么 |
|---|---|
| `README-审查导读.md` | 本文。按你列的六个审查方向逐条指路 |
| `DESIGN.md` | 完整设计文档 v1.2，约 1000 行 |
| `schema/records.schema.json` | 数据格式定义。顶层 `oneOf` 14 个分支，公共信封在 `$defs.envelope` |
| `reference/core.mjs` | 共用原语（68 行）：`canonical`/`sha256`/`claimId`/`estTokens`/`bigrams`/`sourceSetHash`/`novelChars` |
| `reference/continuity.mjs` | 参考实现（897 行，零依赖） |
| `fixtures/gen.mjs` | fixture 生成器（473 行）。所有哈希在这里算，所以数据是**算出来的**不是手写的 |
| `fixtures/store.jsonl` | 73 条合成测试数据 |
| `fixtures/id-map.json` | claim 语义名 → 内容派生 id 对照表 |
| `verify/run.js` | 50 条验收断言（221 行） |
| `verify/schema-check.js` | 零依赖最小 JSON Schema 校验器（132 行） |
| `verify/last-run.txt` | 完整测试运行日志（UTF-8） |

复现（Node v26.4.0，不需要 `npm install`，没有任何第三方依赖）：

```
node fixtures/gen.mjs        # 重新生成 73 条记录
node verify/run.js           # 通过 50 / 失败 0，exit 0
node verify/schema-check.js  # records=73  oneOf 分支=14  ok=true
```

全部人物与数据均为虚构：AI 人格 `阿岚`(a_lan)、用户 `陆知遥`(p_lu)、朋友 `沈屿`(p_shen)、
第三方 `周砚`(p_zhou)。未读取任何真实档案，未执行任何部署。

---

## 1. 原始经历与派生记忆的关联

**看**：`DESIGN.md` §2（分层存储模型）、§3.1–3.3（L0/L1/L2 的 JSON 示例）、§4.1（单次派生）。

**机制**：L0 `raw_event` 不可变、是唯一叶子层。所有派生记录带两块关联信息——
`derivation{producer, model_id, prompt_version, source_set_hash, depth}` 说明"谁用什么模型、
基于哪些源、算出来的"，`evidence[]{event_id, span, quote, source_id}` 说明"具体落在哪条源事件的
哪一段、原文是什么"。`depth` 被结构性限制为 1（不变量 I2），派生记录只准直接引用 L0，
**禁止摘要的摘要**，这是防套娃失真的第一道闸。

**断言**：AC-04（所有派生记录 `depth === 1`）、AC-05（L0 自身不带 derivation）、
AC-28（lineage/quote/detail/stale/orphan 五项审计全 0）、AC-29（`quote_fidelity === 1`，
即每条引语都是源事件原文的**精确子串**，不是近似匹配）。

**审查建议**：AC-29 是这一节最该盯的。它把"派生层引用原文"从口头承诺变成了可判定条件——
引语必须是子串，改一个字就挂。`verify/run.js` 里对应实现可以直接读到。

---

## 2. 人格变化追加链

**看**：`DESIGN.md` §6（人格自然成长）、§3.4（`persona_delta` + `voice_anchor` 的 JSON 示例）。

**机制**：人格不是可变对象，是 append-only 的 delta 链，每个 delta 带 `version` 和 `parent_hash`，
渲染时按序重放。每条 change 记 `{op, path, value, reason, evidence, since_version}`——
**改了什么、为什么改、凭什么改、从哪版开始生效**，四样缺一不可。
`applied: false` 的 delta（被否决的）也留在链上，不删。

另外有一条"感受→性格"的提升闸门 `tryPromoteFeeling`：一时的心情不许直接变成人格特质，
必须同时满足 `n_episodes >= 3` 且 `span_days >= 14` 才提升。这是防"某天心情差就被记成性格差"。

**断言**：AC-15（被否决的 `pd_v6_rejected` 不改变人格，v6 === v5）、
AC-16（v7 与 v5 不同，成长确实累积）、AC-17（persona@v7 精确快照相等）、
AC-18（`traits.patience` 这条成长确实来自上述 guard）。

**fixture 覆盖**：3 条 `persona_delta`（v5 初版、v6 被否决、v7 生效）+ 1 条 `voice_anchor`。

**已知弱点**：迟滞阈值（3 个 episode / 14 天）是拍的，没有数据支撑。真实系统里这两个数
应该按人格维度分别调，且需要可配置。文档 §6 里标注了这一点。

---

## 3. 摘要漂移检测

**看**：`DESIGN.md` §4.2（缓存键失效）、§4.3（细节守恒，**这一节最长，是全文最值得审的**）。

**机制**：分两种字面性标准，一刀切必然误报——

| 层 | 标准 | 理由 |
|---|---|---|
| `claim` | **strict** | 谓词化、短、直接喂决策。源文本里没有的具体细节就是编造的事实 |
| `episode`/`task`/`stance` | **info** | 叙述性压缩，换词就是它的工作。只查实体、数字、钟点 |

四项机器检查：实体接地（已登记词表）、数字接地、钟点接地、残留细节。
strict 层的命中进 `unsupported_details` 并影响 `stats.clean`；info 层只进 `paraphrase_drift[]`
（含 `drift_ratio` 和 `novel_chars`），不判违规，作为按 producer/prompt_version 抽查的趋势指标。

**这一节有个反直觉的设计点，建议重点看**：接地面（grounding surface）= 引用的源文本
**+ 记录自身的结构字段**（subject/object/predicate/topic/participants/time），
但**绝不含被审的那段自由文本本身**。否则检查会自证成立、变成空转。

具体踩坑：某条 episode 的 gist 写「赶作业到十点半」，源事件文本里根本没有「十点半」三个字——
它来自这条 episode **自己的** `time.end = 22:40`。所以 `checkDetail()` 有第 7 个参数 `window`，
episode 传 `e.time`、task 传 `t.time`、claim/stance 不传。

中文钟点还要单独处理三件事：字面钟点没有 ASCII 数字（「十点半」≠「22:30」，要 `parseCjkClock`）、
12 小时制歧义（10 点和 22 点都要试）、墙上时间 vs UTC instant（直接换算会差 8 小时，
把正确细节判成编造）。容差 ±45 分钟，跨午夜拆两段。

**断言**：AC-30（叙述层改写记为 info 级 drift，不算违规）、AC-31（claim 编造频次 → 命中）、
AC-32（编造人物 + 编造钟点 → 两项都命中）、AC-33（钟点落在记录自身时间窗外 → 命中）、
**AC-34（正对照：22:40 说成「十点半」是四舍五入，不许误报）**、
AC-35（注入已登记概念「火锅」→ 实体接地命中）、
**AC-35b（边界：未登记的「去看了海」不判违规，但 `novel_chars` 升高）**。

**审计指标实测**：`{claims:10, episodes:7, events:18, tasks:1, stances:2, quote_fidelity:1,
mean_drift_ratio:0.355, mean_novel_chars:6.95, clean:true}`。

**明说的边界（重要）**：漂移检查的覆盖范围 = **已登记的实体词表**。未登记的新名词在字符层面
与合法的叙述性改写（「中途」「顺口」「重讲了一遍」）不可区分——我试过用两字符 bigram 抓，
误报率高到不可用，所以放弃了。这条边界写在 §4.3 末尾，AC-35 和 AC-35b 一正一反把它钉住了。

**AC-34 和 AC-35b 是整套用例里最重要的两条，因为它们钉的是误报方向。**
只写负例的审计测试一定会通过：把阈值调到什么都报，全绿毫无意义。

---

## 4. 用户纠正和矛盾记忆处理

**看**：`DESIGN.md` §5.1（检测）、§5.2（分类）、§5.3（裁决）、§5.4（用户纠正）、
§5.5（撤回：软撤回 vs 硬封存）、§5.6（过时信息）。

**机制**：先分类再裁决。大多数所谓"矛盾"根本不是矛盾——

| 分类 | 判据 | 处置 |
|---|---|---|
| `temporal_succession` | functional 谓词，新断言 `valid.from` ≥ 旧的 | 正常演进，旧的标 `superseded`，**不记为冲突** |
| `scope_difference` | 两条上下文限定不同 | 两条都 `active`，各加 `scope` |
| `mood_vs_trait` | 其中一条 `epistemic=felt` 或只有 1 个 episode 支撑 | 降级为 `episode.valence`，不许生成 claim |
| `genuine_contradiction` | 以上都不是 | 进裁决 |

谓词分 `functional`（同一时刻只能有一个真值：`lives_in`/`birthday`/`occupation`）和
`multi`（可并存多值：`likes`/`dislikes`/`works_on`），外加 `contradictory_pairs`
跨谓词互斥表（`likes(X)` ↔ `dislikes(X)`、`wants` ↔ `avoids`、`agrees` ↔ `opposes`）。

裁决是确定性的，比一个全序元组：
`(来源层级 rank, currency 时效, realized_trust 实测可信度, confidence, event_time, id)`，
`id` 兜底打破平局，所以**与到达顺序无关**（不变量 I6）。

来源层级表 `RANK`：`retraction`/`user_correction` 100 > `user_direct` 90 > `observed_multi` 70 >
`third_party` 50 > `observed_single` 45 > `model_inference` 20 > `felt` 10。

`realizedTrust(src)` 会按这个源历史上被纠正的比例打折：
`base_trust × (1 − clamp(corrections_against / max(1, assertions) × 2, 0, 0.6))`。
fixture 六个源的实测值：`src_user_correction` 0.95 > `src_user_direct` 0.8561 >
`src_felt` 0.7 > `src_observed` 0.5111 > `src_quoted_zhou` 0.225 > `src_model_inference` 0.175。

**断言**：AC-06（当下为真的 claim 集合精确相等）、AC-07（时间旅行到 2026-08-01 拿到旧世界）、
AC-08（旧世界里「住校外单间」仍在、「能吃香菜」尚未出现）、
AC-09（软撤回后仍可显式取回，`includeRetracted:true`）、
AC-10（fixture 自洽：当下 0 组活跃冲突）、AC-11（注入 likes/dislikes 香菜矛盾对 → 检出 2 组）、
AC-12（分类为 `genuine_contradiction`）、AC-13（裁决动作 `supersede_loser`）、
**AC-14（来源层级压过 confidence：`user_direct`(rank 90) 胜 `observed_single`(rank 45)，
即便后者 confidence 更高）**、AC-38（realizedTrust 分级可算）。

**AC-14 是这一节的关键**：用户直接说的话，可信度高于观察到的行为，即使模型对后者更有信心。
实测裁决分 90.83 vs 45.85。

**已知弱点**：`mood_vs_trait` 这条分类路径在 §10.2 里标为 **AC-P2-06，尚未实现断言**——
因为"从 episode 抽不抽 claim"这件事本身发生在提示词侧，参考实现里没有可测的抽取函数。
分类和裁决逻辑在代码里，但生成端没有被测试钉住。

---

## 5. 「200 Token 左右恢复记忆」的实际条件 —— 这里我上一轮口径不严，先更正

**我上一轮汇报说"实测一次查询两百多个 token 就够了"，这个数字有两个前提我没说清楚：**

**前提一：270 不是 200。** 实测拆解是 S0 常驻骨架 **136 tok** + S2 检索召回 **134 tok**
= `usedTokens` **270**，预算 900。

**前提二：这是在小 fixture 上量的，不是稳态。** 136 tok 的 S0 对应的是
3 个 `persona_delta`、1 个 `voice_anchor`、1 个 pinned task、2 个 stance。
S0 的具体构成：persona 47 + voice 18 + pinned 14 + tasks 28 + stances 29。
成熟态按 8 个人格键 / 3 个语气锚 / 8 条 pinned / 4 个任务 / 3 个立场放大，
S0 约 **450–500 tok**。文档 §11.0 里那个 800 tok 是**保守上界**，不是实测值。

**看**：`DESIGN.md` §7.1（四段式流水线）、§7.3（预算编译器）、§7.4（两条省钱的硬规则）、
§4.4（full/gist/ref 三档 token 阶梯）、§11.0（实测锚点）。

**机制**：省钱靠两条硬规则。一是三档阶梯——`full`（claim.text + 证据引语 + 有效期，45 tok）/
`gist`（一行，15 tok）/ `ref`（只有 id + tag，5 tok），按预算逐档降。
二是本地扫描代替模型扫描：扫完 10 条 claim 只要 95 tok、7 条 episode gist 只要 110 tok，
**这部分在本地做，付 ¥0**；如果丢进模型里做就是实打实的钱。

`compileContext` 返回 `{blocks, usedTokens, budget, s0Tokens, candidates, degraded}`。
注意 `degraded` 是**被丢弃块的数组**，不是布尔——空数组表示没降级。
（我第一版测试就把它当布尔用，`String([])` 打印成空串，看不出问题。）

**断言**：AC-19（预算 900 tok 下 S2 召回 4 条且顺序正确）、AC-20（实际占用在预算内）、
AC-21（活跃的 `likes` 排在 superseded 的 `dislikes` 之前）、
AC-22（S0 常驻骨架 < 预算的 20%）、AC-22b（未触发降级）、
AC-23（预算收紧到 150 tok 时**降级而非超支**）。

**AC-23 是这一节最该看的**：预算不够时的正确行为是降档，不是超支，也不是报错。

**估算器的偏差也要说**：`estTokens` 校准下来 14 个 CJK 字 → 13 tok，1.6 字/tok 的比例是对的，
但每条调用有 +4 的块开销，所以**短字符串会被高估**。按块估时准，按句估时偏大。

---

## 6. 缓存失效与版本管理

**看**：`DESIGN.md` §4.2（缓存键失效）、§8.3（增量更新与幂等）、§8.5（Schema 演进）。

### 6.1 缓存失效

```js
export function sourceSetHash(sourceIds, textOf, producer, promptVersion) {
  const digest = canonical([...sourceIds].sort().map(id => [id, sha256(String(textOf(id) ?? ''))]));
  return sha256(digest + '|' + producer + '|' + promptVersion);
}
```

四层覆盖：源 id 集合 + **每个源内容的哈希** + producer + prompt_version。

**这是被测试逼出来的一处真设计错误。** 原来只哈希源 id，不哈希源内容：上游 L0 文本被修订
（用户纠错、跨客户端同步、语音转写重跑）之后，派生摘要会**静默继续用旧内容**，没有任何信号。
改成内容感知之后，失效集合是精确的——只有哈希变了的源，其下游需要重抽，
不需要时间戳比对，也不需要全量重跑。

生成器和审计**共用这一个函数**（`fixtures/gen.mjs` 和 `reference/continuity.mjs` 都 import
`core.mjs`），所以两边算法不可能漂移。

**断言**：AC-39（fixture 全量 `stale_derivation = 0`，键可复算）、
AC-40（把 `ev_20261102_0007` 文本加"（修订）"，派生 claim 立即报 stale）。

### 6.2 增量更新

状态迁移不回写原记录，而是**追加一条补丁记录**：

```json
{ "kind": "claim", "id": "cl_7dd4db", "rev": 60, "op": "update",
  "recorded_at": "2026-11-02T23:30:00+08:00", "schema_version": 1,
  "patch": { "status": "superseded", "superseded_by": "cl_2880fa", "valid.to": "2026-11-02" } }
```

`patch` 的键支持点路径（`valid.to`）和数组追加后缀（`progress_notes+`）。
因此 `fold(records, {asOfRev:N})` 等于「第 N 次写入时的世界状态」——回滚和时间旅行全靠这个。
把终态直接写进原记录是最常见的反模式：日志看着干净，但任何历史时刻都查不回来了。

**`kind` + `op` 是双字段判别位，不是一个字段。** 补丁记录复用目标记录的 kind，
所以只按 `kind` 分派的消费者会把它当成一条残缺的 claim。刻意没改成 `kind:'update'`，
因为撤回、封存、人格级联都要产出「关于某条 claim 的补丁」，kind 必须保留语义。
schema 里对应第 14 个分支 `X6 update`。

ID 由内容派生（`'cl_' + sha1(canonical(claim_key) + '|' + first_evidence_event_id)[:6]`），
所以抽取管线重跑同一批 L0 产出同一批 ID → upsert 天然幂等。

**断言**：AC-01（重跑幂等）、AC-24（rev-log 哈希链校验通过，73 条）、
AC-25（回滚到 rev30 得到不同的确定状态哈希）、AC-26（同一 rev 重放可复现）、
AC-27（checkpoint 可在不重放全量的前提下取回历史态）、
AC-44（补丁必须走 X6 分支：按 kind 取分支会报 7 处缺字段）。

### 6.3 版本管理

每条记录带 `schema_version`；读取时未知字段保留在 `_extra` 不丢弃（前向兼容）；
迁移写成显式脚本并记进 `meta/migrations.jsonl`，迁移本身也是一次可回滚的 rev。

**已知弱点（要说清楚）**：`schema_version` 目前只有字段和约定，
**迁移脚本执行器和 `meta/migrations.jsonl` 都还没实现**，fixture 里全部记录都是 `schema_version: 1`，
所以版本迁移路径是**设计完备、实现为零**。这一条不在 §10.2 的待补清单里，是我漏标的，
应该补成 AC-P2-07。

### 6.4 schema 自身的可校验性

`verify/schema-check.js` 是 132 行的最小子集校验器，只实现本 schema 真正用到的关键字
（`type`/`const`/`enum`/`required`/`properties`/`items`/`minLength`/`minimum`/`maximum`/
`pattern`/`$ref`/`allOf`/`oneOf`/`if-then`/`minProperties`）。通用校验该用 ajv，
这里追求的是**不装依赖也能在 CI 里跑**，于是"schema 可单独校验"这句话是可验证的，
而不是文档里的一句愿望。

**它上线第一天就抓到两类真问题，都是肉眼读 fixture 读不出来的：**

1. 4 条 `edge` 只写了 `at`，漏了信封必填的 `recorded_at`——字段名不一致，
   fold 读不到写入时刻，双时间轴查询会静默排错位置。
2. 5 条补丁记录被当成完整记录校验，缺掉全部业务字段。根因不在 fixture，
   是 **schema 里根本没有 update 分支**——增量更新在 §8.3 是设计的一等公民，
   在契约文件里却没有位置。

两条都是「代码和契约各说各话」的典型：实现按一套约定跑、行为测试全绿，但 schema 不认。

**断言**：AC-41（全库 73 条 / 14 分支 / 0 违规）、AC-42a–e（五类畸形记录必被抓）、
**AC-43（正对照：合法记录不被误判）**、AC-44。

---

## 7. 尚未实现的部分（`DESIGN.md` §10.2）

这六条设计了但没有断言，逐条注明了为什么还没测，不是遗漏：

| 待补 ID | 不变量 | 为什么还没测 |
|---|---|---|
| AC-P2-01 | 裁决与到达顺序无关 | 当前是**构造性成立**的：fold 一进来就按 rev 全序排序，输入顺序没机会影响结果，裁决又只比全序元组且 id 兜底。洗牌测试现在测不出东西，留作回归网 |
| AC-P2-02 | 硬封存后全库字符串扫描命中 0 | fixture 里没有 tombstone 记录，需要先造一条含敏感串的 L0 并封存 |
| AC-P2-03 | 跨客户端可移植（去掉 `_ext.*` 与 `index/` 后导入） | 目前只有一个客户端实现，没有第二个可导入的目标 |
| AC-P2-04 | `cross_model_claim_jaccard > 0.75` | 需要第二个模型真跑一遍抽取，属离线批量作业，不进单测 |
| AC-P2-05 | 陈旧偏好带 `needs_reconfirmation` 且 `valid_to` 未被自动写 | 衰减只在 `computeCurrency` 里算，还没接回排序与标记 |
| AC-P2-06 | `mood_vs_trait` 分类路径 | 抽取器本身是提示词侧的事，参考实现里没有可测的抽取函数 |

外加 **AC-P2-07（`schema_version` 迁移执行器，实现为零）**，见上面 §6.3。
这一条是我写本导读时才发现自己漏标的，已补进 `DESIGN.md` §10.2。

---

## 8. 性能实测与外推

| 项 | 实测 |
|---|---|
| fold 73 条 | 2.31 ms |
| 单次预算编译 | 0.18 ms（500 次平均） |
| S0 常驻骨架 | 136 tok（小 fixture）／约 450–500 tok（成熟态推算） |
| S2 召回 | 134 tok |
| 本地扫完 10 条 claim | 95 tok（在模型里做要付钱，本设计本地做付 ¥0） |
| 本地扫完 7 条 episode gist | 110 tok |

外推：1500 条 claim 约 16 ms；10 万条 claim 约 1.1 s，**必须按月分片**（分片后单次查询回到约 90 ms）；
fold 10 万条约 3 s，靠 checkpoint 兜住冷启动。

外推是线性放大的粗估，没有真跑过 10 万条量级。这一点文档 §11.3 里标了。

---

## 9. 三个被测试逼出来的设计错误

写在这里是因为踩坑的方式比结论有用。完整的来龙去脉在 `DESIGN.md` §4.2、§4.3、§8.5。

1. **缓存键只哈希源 id，不哈希源内容**（§4.2）。上游一改，下游静默用旧数据。
   改成 `sourceSetHash` 四层覆盖。AC-39/AC-40 钉住。
2. **细节守恒检查一刀切**（§4.3）。第一版把 claim 和 episode 用同一个字面性标准，全量误报。
   拆成 strict/info 两层后又发现接地面的坑：钟点来自记录自身的 `time` 字段而不是源文本，
   所以接地面必须包含结构字段、但绝不含被审的自由文本本身。AC-30 到 AC-35b 钉住。
3. **schema 漏了 update 这个记录类型**（§8.5）。增量更新在设计里是一等公民，
   在契约文件里没有位置，导致补丁记录被当成残缺的完整记录。补 X6 分支，
   并确认 `kind`+`op` 必须是双字段判别位。AC-41 到 AC-44 钉住。
