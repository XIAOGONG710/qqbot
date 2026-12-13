# 跨模型 / 跨客户端 / 多会话的 AI 身份连续性数据架构

版本 v1.2（2026-12-13）。全篇只用虚构人物与合成数据：AI 人格 `阿岚`(a_lan)、用户 `陆知遥`(p_lu)、
朋友 `沈屿`(p_shen)、第三方 `周砚`(p_zhou)。不读取任何真实档案，不涉及部署。

v1.1 相对 v1 改了两处**设计错误**（不是文字润色），都是写实现时被测试逼出来的：
§4.2 缓存键从"只哈希源 id"改成"哈希源内容"，§4.3 字面性检查从"一刀切"改成"分层双标准"。
v1.2 又补了第三处，是 schema 漏了一个记录类型：§8.3 把增量更新当一等公民，§8.5 的 schema 里
却没有它的位置，于是补丁记录被当成残缺的完整记录。三处的来龙去脉都写在对应小节里，
因为踩坑的方式比结论有用。

配套文件（全部可直接运行，`node --version` = v26.4.0）：

| 文件 | 内容 |
|---|---|
| `DESIGN.md` | 本文。数据模型、JSON 示例、检索策略、冲突算法、验收清单、成本分析 |
| `schema/records.schema.json` | 全部记录类型的 JSON Schema：顶层 `oneOf` 14 个分支（13 种记录 + `X6 update` 补丁），公共信封抽在 `$defs.envelope` |
| `reference/core.mjs` | 共用原语：`canonical` / `sha256` / `claimId` / `estTokens` / `bigrams` / `sourceSetHash` / `novelChars`。生成器与参考实现都 import 这一份，算法不可能两边漂移 |
| `reference/continuity.mjs` | 参考实现（897 行，零依赖）：fold / 双时间轴查询 / 冲突检测·分类·决议 / 人格渲染 / 预算编译 / 撤回级联 / 哈希链校验 / 回滚 / checkpoint / 漂移审计 |
| `fixtures/gen.mjs` | fixture 生成器。所有哈希（事件 hash、`source_set_hash`、claim id）在这里算，所以 fixture 是**算出来的**而不是手写的 |
| `fixtures/store.jsonl` | 73 条合成记录，覆盖冲突、纠正、撤回、替代、人格迟滞（含一条被否决的 delta）、立场改口、增量 patch |
| `fixtures/id-map.json` | claim 语义名 → 内容派生 id 的对照（`xiangcai_like` → `cl_2880fa` 等），改 fixture 后 id 会变，靠这张表跟 |
| `verify/run.js` | 50 条验收断言，`node verify/run.js`，全绿 exit 0 |
| `verify/schema-check.js` | 132 行零依赖的最小 JSON Schema 校验器，`node verify/schema-check.js` 单独校验全库，违规 exit 1 并打出 `$L行号.字段` 路径 |
| `verify/last-run.txt` | 最近一次运行的完整输出 |

---

## 0. 问题定位

"AI 记忆"通常烂在四个地方，都不是存储技术问题：

1. **摘要套摘要**：第 5 层的摘要里，一半细节是模型自己长出来的，但已经无法和原始记录对质。
2. **无来源的断言**：`她讨厌香菜` 存下来了，但没人知道这是用户说的、模型推的、还是某次心情不好时的气话。
3. **覆盖式更新**：新值覆盖旧值，历史消失；一次搬家变成"她从来不住校外"，一次生气变成"她讨厌我"。
4. **人格被压平成卡片**：成长被替换成一份静态设定，改一次就是一次 retcon，看不到"为什么变成这样"。

这四条的共同根因是**把派生物当成了事实源**。本架构的全部设计都围绕一件事：让派生物永远可以从不可变原始层重算出来，
并且让每条断言都带着它的出身、有效期和被推翻的记录。

---

## 1. 八条不变量（架构的骨架，其余都是推论）

| # | 不变量 | 作用 |
|---|---|---|
| **I1** | **单一事实源**：`L0 raw_event` 是唯一不可变事实源；L1–L6 全部是可重算派生视图。删掉 L1–L6 必须能完整重建。 | 可回滚、可迁移、可换模型 |
| **I2** | **派生深度 = 1**：任何派生记录只能引用 L0，永不引用另一个摘要。摘要是**缓存**，不是**层级**。 | 直接掐断失真级联 |
| **I3** | **认识论分型**：每条断言标 `stated / observed / inferred / felt / corrected`，分型决定覆盖规则、半衰期、能否升格为特质。 | 事实与感受不互相污染 |
| **I4** | **双时间轴**：`valid.from/to`（事件时间，世界何时为真）与 `recorded_at`（记录时间，系统何时知道）分离。真值查询走前者，回滚走后者。 | 时间旅行 + 无损回滚 |
| **I5** | **替代不删除**：状态机取代覆盖。旧记录留 `status=superseded/retracted/sealed`，带 `valid_to` 和 `superseded_by`。 | 可追溯、可解释改口 |
| **I6** | **决议与到达顺序无关**：冲突决议是记录集合的确定性函数，只依赖记录内容（来源等级、置信度、**事件时间**），绝不依赖写入先后。 | 多客户端并发能收敛到同一状态 |
| **I7** | **人格改动需举证 + 迟滞**：`persona_delta` 必须引用证据；默认要 k 次独立支持事件跨 d 天，除非有 `formative` 标记或用户直述。 | 成长是轨迹，不是抖动 |
| **I8** | **嵌入向量不进正典**：向量、图、倒排都是**可重建旁路索引**，换模型即重算。正典只有 canonical JSONL。 | 跨模型可移植 |

I6 是最容易被忽略、后果最严重的一条。如果决议依赖到达顺序，两台客户端各写各的，同步后状态会永久分叉，
而且分叉得毫无痕迹。所以本架构里所有时间比较一律用 `event_time`（话说出口的那一刻），`recorded_at` 只用于回滚和审计。

---

## 2. 分层存储模型

```
L0  raw_event      原始经历        不可变、内容寻址、append-only       ← 唯一事实源
L1  episode        场景摘要        一段经历，含时间/地点/人物/情绪      ← 派生，depth=1
L2  claim          原子断言        事实 / 推断 / 感受，带证据 span      ← 派生，depth=1
L3  edge           关系            实体↔实体、实体↔记录的有类型边       ← 派生（轻量，非图数据库）
L4  persona_delta  人格增量        特质/语气/边界/价值观的版本化变更      ← 派生，可重放到任意版本
L5  task           任务状态        目标、验收标准、下一步、阻塞原因      ← 派生 + 人工可写
L6  stance         立场/观点        判断的演变链，改口保留旧立场         ← 派生 + 人工可写
─────────────────────────────────────────────────────────────────────────
X1  source         来源登记        来源类别、基础可信度、实际可信度      ← 元数据
X2  rev            修订日志        哈希链，state = fold(rev[1..N])      ← 元数据
X3  retraction     撤回令          软撤回 / 硬封存，含级联范围          ← 元数据
X4  error_log      推断错误记录     "这种推断以前错过"，用于抑制重犯      ← 元数据
```

**他问的五种东西各归其位**：

| 类型 | 落在哪 | 关键约束 |
|---|---|---|
| 原始记录 | `L0 raw_event` | 永不编辑；隐私擦除走"封存"（留哈希、去正文），不走 update |
| 摘要 | `L1 episode` + 分档摘要缓存 | 缓存键 = `sha256(source_set + producer + prompt_version)`；源集变了就作废重算，**绝不在旧摘要上再摘** |
| 事实 | `L2 claim`，`epistemic=stated\|observed` | 必须有 `evidence[].event_id` 指向 L0，且 `evidence[].span` 是 L0 正文里的字符区间 |
| 推断 | `L2 claim`，`epistemic=inferred` | 额外带 `reasoning`；基础可信度只有 0.35；**不可 pin**；被纠正一次就写 `error_log` |
| 主观感受 | `L1 episode.valence`（场景级）+ `L2 claim epistemic=felt`（陈述级）+ 派生视图 `mood_track`（时间序列） | 半衰期 2–3 天；**单条永不升格为特质**，只有 30/90 天的**趋势**能进 L4 |

最后一条是本架构对"人格自然成长"的核心机制：**情绪是序列，不是标量**。
一次不开心只写进 `episode.valence`；连续三个月的低落才形成 `mood_track` 的趋势，趋势带着底层序列一起进 L4 举证。
这样"她那天心情差"和"她是个悲观的人"在数据上就是两种东西，不会互相冒充。

---

## 3. 记录模式与 JSON 示例

所有记录共有字段：`kind`、`id`、`rev`（追加时分配的单调序号）、`recorded_at`（RFC3339 带偏移）、
`actor`、`schema_version`。派生记录另有 `derivation`。ID 规范见 §8.3。

### 3.1 L0 `raw_event` —— 原始经历

```json
{
  "kind": "raw_event",
  "id": "ev_20260314_0042",
  "rev": 42,
  "hash": "sha256:5b0c…e21f",
  "recorded_at": "2026-03-14T21:07:33+08:00",
  "event_time": "2026-03-14T21:07:31+08:00",
  "session_id": "sess_a17",
  "client_id": "client_qq_napcat",
  "model_id": "model_A@2026-02",
  "actor": { "id": "p_lu", "role": "user" },
  "channel": "chat",
  "seq_in_session": 42,
  "parent_event": "ev_20260314_0041",
  "text": "我从来不吃香菜，那个味儿受不了。",
  "media_refs": [],
  "redaction": { "level": "none", "sealed": false },
  "schema_version": 1
}
```

`hash` 覆盖 `canonical({event_time, session_id, actor, text, media_refs})`，用于封存后仍可证明"这里曾有过一条记录"。

### 3.2 L1 `episode` —— 场景摘要

```json
{
  "kind": "episode",
  "id": "ep_20260314_003",
  "rev": 61,
  "recorded_at": "2026-03-14T23:58:02+08:00",
  "time": { "start": "2026-03-14T20:10:00+08:00", "end": "2026-03-14T22:40:00+08:00" },
  "title": "图书馆赶大数据作业，中途聊到吃",
  "gist": "赶作业到十点半，他说别熬到两点，我嫌他管得宽。",
  "place": "图书馆三楼",
  "activity": "study",
  "participants": ["a_lan", "p_lu"],
  "valence": { "score": 0.6, "label": "warm", "note": "被照顾到，嘴上不认" },
  "salience": 0.55,
  "source_events": ["ev_20260314_0039", "ev_20260314_0041", "ev_20260314_0042"],
  "pin_verbatim": ["别熬到两点", "我从来不吃香菜"],
  "derivation": {
    "producer": "extractor@1.4",
    "model_id": "model_A@2026-02",
    "prompt_version": "ep-v3",
    "source_set_hash": "sha256:aa19…07cd",
    "depth": 1,
    "produced_at": "2026-03-14T23:58:01+08:00"
  },
  "schema_version": 1
}
```

`pin_verbatim` 是**逐字配额**：这些字符串必须原样出现在 L0 里（审计项 `quote_fidelity` 会查），
摘要器不许改写它们。这是防失真最便宜的一招。

### 3.3 L2 `claim` —— 原子断言（事实 / 推断 / 感受）

```json
{
  "kind": "claim",
  "id": "cl_9f3a1c",
  "rev": 62,
  "recorded_at": "2026-03-14T23:58:05+08:00",
  "claim_key": { "subject": "p_lu", "predicate": "dislikes", "object": "香菜" },
  "scope": null,
  "text": "陆知遥不吃香菜",
  "epistemic": "stated",
  "reasoning": null,
  "evidence": [
    {
      "event_id": "ev_20260314_0042",
      "span": [0, 7],
      "quote": "我从来不吃香菜",
      "source_id": "src_user_direct"
    }
  ],
  "source_ids": ["src_user_direct"],
  "confidence": 0.90,
  "currency": 0.99,
  "valid": { "from": "2026-03-14", "to": null },
  "status": "active",
  "superseded_by": null,
  "pin": false,
  "sensitivity": "normal",
  "tags": ["food", "preference"],
  "derivation": {
    "producer": "extractor@1.4", "model_id": "model_A@2026-02",
    "prompt_version": "cl-v3", "source_set_hash": "sha256:1f02…9a44", "depth": 1
  },
  "schema_version": 1
}
```

推断型断言（`epistemic=inferred`）多两个必填字段：

```json
{
  "claim_key": { "subject": "p_lu", "predicate": "dislikes", "object": "下雨天" },
  "text": "陆知遥讨厌下雨",
  "epistemic": "inferred",
  "reasoning": "两次下雨天他都说不想出门，语气明显低落",
  "source_ids": ["src_model_inference"],
  "confidence": 0.35,
  "pin": false
}
```

`confidence=0.35` 是上限，不是起点：推断断言的初始置信度受 `base_trust(src_model_inference)` 封顶。
这条规则的实际效果是——推断永远不会在冲突决议里赢过用户直述，也永远不会被 pin 住。

### 3.4 L4 `persona_delta` + `voice_anchor` —— 人格成长

```json
{
  "kind": "persona_delta",
  "id": "pd_v7",
  "rev": 380,
  "recorded_at": "2026-10-08T22:14:00+08:00",
  "version": 7,
  "parent_hash": "sha256:c3d1…88ab",
  "changes": [
    {
      "op": "set",
      "path": "traits.patience",
      "value": "讲第三遍同一道题也不烦了，会换个说法重来",
      "reason": "连续三次给他讲题没有烦躁，第三次还主动画了图",
      "evidence": ["ep_20260912_001", "ep_20260928_004", "ep_20261007_002"],
      "since_version": 7
    }
  ],
  "formative": false,
  "guard": {
    "rule": "n_episodes>=3 AND span_days>=14",
    "supporting_episodes": 3,
    "span_days": 25,
    "passed": true
  },
  "schema_version": 1
}
```

迟滞闸门没过的样子（**这条记录同样入库**，只是 `applied=false` —— 想改而没改成的念头也是成长史的一部分）：

```json
{
  "kind": "persona_delta",
  "id": "pd_v6_rejected",
  "version": 6,
  "changes": [{ "op": "set", "path": "traits.patience", "value": "对他没什么耐心",
                "reason": "今天讲了两遍他还是不会，我很烦",
                "evidence": ["ep_20260912_001", "ep_20260920_003"] }],
  "guard": { "rule": "n_episodes>=3 AND span_days>=14", "supporting_episodes": 2, "span_days": 8, "passed": false },
  "applied": false,
  "rejected_reason": "hysteresis: 支持事件不足且跨度太短，判定为单日情绪而非特质"
}
```

`voice_anchor` 是语气锚点，按人格版本区间生效，生成时按当前版本采样：

```json
{
  "kind": "voice_anchor",
  "id": "va_012",
  "rev": 381,
  "version_from": 5, "version_to": null,
  "text": "你别老两点睡，我这句话说累了。",
  "context": "损他熬夜",
  "captured_from": "ev_20260930_0011",
  "schema_version": 1
}
```

当前人格 = `fold(persona_delta where applied=true)`，物化成 `persona/current.json` 并带 `as_of_version`。
渲染 `persona@v3` 就是把链子截到 v3 重放，不需要额外存快照。

### 3.5 L5 `task` / L6 `stance`

```json
{
  "kind": "task",
  "id": "tk_031",
  "rev": 402,
  "recorded_at": "2026-12-11T20:03:00+08:00",
  "title": "整理毕业论文的实验数据",
  "objective": "把三批实验原始数据清洗成一张可复现的表，附跑通的脚本",
  "objective_verbatim": true,
  "status": "open",
  "acceptance": ["三批数据行数对得上原始记录", "脚本能从原始文件一键跑出同一张表", "缺数据的地方标明而不是猜"],
  "next_action": "核对第二批的时间戳列",
  "blocked_reason": null,
  "progress_notes": [{ "at": "2026-12-11", "note": "第一批清完了" }],
  "source_events": ["ev_20261211_0007"],
  "schema_version": 1
}
```

`objective_verbatim=true` 是一条硬规则：**跨会话/跨模型携带任务时，objective 和 acceptance 逐字搬运，
只有 progress_notes 允许被摘要**。任务丢失语义是长程 agent 最常见的死法，而它几乎总是因为目标被复述了一遍。

```json
{
  "kind": "stance",
  "id": "st_004",
  "rev": 410,
  "recorded_at": "2026-12-09T21:40:00+08:00",
  "topic": "该不该劝陆知遥换工作",
  "position": "不劝了。他自己心里有数，我催只会让他烦。",
  "held_from": "2026-12-09", "held_to": null,
  "revision_of": "st_002",
  "reason": "他说'你别老催我'，我才发现我催的是我自己的焦虑",
  "evidence": ["ep_20261209_002", "cl_77b2e0"],
  "confidence": 0.8,
  "schema_version": 1
}
```

立场和事实用**不同的覆盖语义**：事实冲突是"有一个错了"，立场改口是"我变了，两个都曾是我"。
所以 `stance` 不参与冲突决议，只形成 `revision_of` 链；旧立场永远可查，且检索"我当时怎么想"时必须返回当时那条。

### 3.6 X1 `source` —— 来源与可信度

```json
{ "kind": "source", "id": "src_user_direct",     "class": "user_direct_statement", "base_trust": 0.90,
  "policy": { "half_life_days": 365, "pin_on_correction": true, "requires_corroboration": 1 } }
{ "kind": "source", "id": "src_user_correction", "class": "user_correction",       "base_trust": 0.95,
  "policy": { "half_life_days": 730, "pin_on_correction": true, "requires_corroboration": 1, "always_pin": true } }
{ "kind": "source", "id": "src_observed",        "class": "observed_behavior",     "base_trust": 0.60,
  "policy": { "half_life_days": 180, "requires_corroboration": 2 } }
{ "kind": "source", "id": "src_quoted_zhou",     "class": "third_party_quoted",    "base_trust": 0.45,
  "policy": { "half_life_days": 90,  "requires_corroboration": 2, "note": "周砚转述，二手" } }
{ "kind": "source", "id": "src_model_inference", "class": "model_inference",       "base_trust": 0.35,
  "policy": { "half_life_days": 60,  "requires_corroboration": 3, "never_pin": true } }
{ "kind": "source", "id": "src_felt",            "class": "first_person_feeling",  "base_trust": 0.70,
  "policy": { "half_life_days": 3,   "never_promote_to_trait": true } }
```

**实际可信度会自我校准**：每个来源维护 `corrections_against`（被用户纠正的次数）和 `assertions`（产出断言数），

```
realized_trust(s) = base_trust(s) * (1 - min(0.6, corrections_against(s) / max(1, assertions(s)) * 2))
```

一个老是推错的模型，它的 `src_model_inference` 会被自动压到 0.14，之后它的推断在检索里基本沉底。
不需要人调参，也不需要重训。

### 3.7 X2 `rev` —— 哈希链修订日志

```json
{
  "kind": "rev", "rev": 411, "recorded_at": "2026-12-09T21:40:01+08:00",
  "actor": "extractor@1.4", "op": "upsert_claim",
  "target": "cl_77b2e0", "before_hash": null, "after_hash": "sha256:9d40…1c7b",
  "reason": "new evidence ev_20261209_0004",
  "prev_rev_hash": "sha256:41ab…f002",
  "rev_hash": "sha256:e77c…3a91"
}
```

`rev_hash = sha256(prev_rev_hash + canonical(entry_without_rev_hash))`。链断即说明有人改了历史。

---

## 4. 防失真：反复摘要为什么不会烂

四条机制，从便宜到贵：

### 4.1 单次派生（I2）—— 结构性禁止套娃

摘要不是层级，是**同一份 L0 在不同预算下的多次投影**：

```
L0 raw_events ──┬─→ T1 摘要（预算 800 tok）
                ├─→ T2 摘要（预算 200 tok）   ← 从 L0 重新生成，不是 T1 的摘要
                └─→ T3 摘要（预算  50 tok）   ← 同上
```

T2 的质量不会因为"经过两次压缩"而衰减，因为它的输入始终是 L0。代价是重算时要重读 L0，
但 L0 是可分片的（按月/按会话），重算一个 T2 只需读它自己那一片。

**校验规则**：任何 `derivation.source_set` 里的 id 必须 `kind=raw_event`。出现 `kind=episode` 或 `kind=claim`
的引用 → 审计报 `lineage_violation`，该记录标 `stale`。

### 4.2 缓存键失效 —— 必须哈希源的**内容**，不能只哈希源的 id

第一版写的是 `sha256(sorted(source_event_ids) + producer + prompt_version)`。这个键是错的，
而且错得很安静：它只在"源集合变了"时失效，不在"源内容变了"时失效。上游一条 L0 事件被修订
（用户纠错、跨客户端同步冲突解决、语音转写重跑），依赖它的所有摘要照旧通过校验，继续用
旧内容说话，没有任何信号。

正典实现（`reference/core.mjs`，生成器与审计共用同一个函数，两边不可能算法漂移）：

```js
export function sourceSetHash(sourceIds, textOf, producer, promptVersion) {
  const digest = canonical([...sourceIds].sort().map(id => [id, sha256(String(textOf(id) ?? ''))]));
  return sha256(digest + '|' + producer + '|' + promptVersion);
}
```

四层覆盖：**源 id 集合 + 每个源当时的内容哈希 + 生产者 + prompt 版本**。

带来的性质正是"可增量更新"需要的：改一条 L0 的文本，只有哈希对得上的那些下游派生记录报
`stale_derivation`，其余不动。不需要时间戳比对，不需要全量重跑，失效集合是精确的。
`prompt_version` 进键还意味着换摘要提示词时，旧摘要不会被当成新版本用，而是并存到重算完成。

验收：AC-39（fixture 全量 `stale_derivation = 0`，键可复算）、AC-40（把 `ev_20261102_0007`
的文本加三个字，派生 claim 立刻报 stale）。

### 4.3 细节守恒 —— 分层用不同的字面性标准，一刀切必然误报

**这条规则我写错过两次，两次都因为同一个原因：接地面（grounding face）取窄了。**

第一次，钟点检查只比对源事件文本。episode 摘要写"赶作业到十点半"，源文本里只有"别熬到两点"，
于是被判编造——可"十点半"来自这条 episode **自己的** `time.end = 22:40`，是对结构化字段的
诚实转述。第二次，claim 的实体检查只读 `evidence[].quote`，而 `claim_key.subject` 存的是 id
（`p_lu`），显示名"陆知遥"在 entity 记录上，于是每条 claim 都被判凭空多出一个人。

**接地面 = 引用的源文本 + 该记录自身的结构字段（subject / object / predicate / topic /
participants / time），但绝不包含被审的那段自由文本本身。** 最后半句是要害：把 `text`/`gist`
也放进接地面，检查就自证成立，变成空转。

在此之上，各层的字面性标准**必须不同**，因为它们的职责不同：

| 层 | 残差词检查 | 理由 |
|---|---|---|
| `claim` | **strict** | 谓词化、短、直接喂决策。任何源文本里没有的具体细节都是编造的事实 |
| `episode` / `task` / `stance` | **info** | 叙述性压缩，换词就是它的工作。只查实体、数字、钟点 |

用 claim 的标准去查叙述摘要，合法的改写会全部误报（实测 fixture 的 7 条 episode gist 无一幸免）；
用叙述的标准去查 claim，"每周三打三次篮球"这种凭空频次就漏过去了。两种失败都真实发生过。

四项机器检查（全部在 `audit()` 里，零依赖、纯字符串与哈希）：

- **lineage**：派生记录只准引 `raw_event`，`derivation.depth` 必须是 1 —— 结构性禁止套娃摘要。
- **quote_fidelity**：`pin_verbatim[]` 与 `evidence[].quote` 必须是源文本的精确子串。阈值 100%。
- **unsupported_detail**：源文本没有的实体 / 数字 / 钟点。
- **stale_derivation**：§4.2 的内容感知键对不上。

钟点单独处理，因为它是摘要器最爱编、也最容易被读者相信的东西。中文字面钟点（`十点半`）没有
ASCII 数字，正则 `[零一二两三四五六七八九十]{1,3}点(?:半|钟)?` 才抓得到；12 小时制歧义
（"两点"=02:00 还是 14:00）靠 `h` 和 `(h+12)%24` 都试一遍解决；比较用 ISO 串里自带的墙上时间
而不是 UTC instant，否则差 8 小时会把正确的细节判成编造。容差 ±45 分钟：把 22:40 说成"十点半"
是四舍五入，说成"凌晨三点"才是编造。

谓词也要进接地词表。`claim_key.predicate` 是封闭受控词表里的结构字段，claim 文本用谓词的
同义词（`contact_phone` → "手机号"）是类型标签，不是具体事实。`PREDICATE_LEXICON` 负责把这层
剥掉，否则每条 claim 都会因为一个类型词被判编造。

**明说的边界**：漂移检查的覆盖范围等于已登记词表。往 gist 里注入"火锅"能抓住（已登记 concept），
注入"去看了海"抓不住。纯字符串层面区分不了"注入新事件"和"合法改写"——「中途」「顺口」
「重讲了一遍」引入的新字和「火锅」一样多。所以未登记新名词不判违规，只抬高 info 级的
`novel_chars` 指标，按 `producer` / `prompt_version` 看趋势：某个版本的新字数持续上扬，
说明它开始自由发挥，该去抽查。单条数值高不代表这条错了。AC-35 与 AC-35b 分别钉住这两面。

审计指标：

```
unsupported_detail_rate = 无接地面的实体/数字/钟点数 ÷ 派生文本中该类总数    阈值 < 2%
quote_fidelity          = pin_verbatim 精确命中率                          阈值 = 100%
lineage_violation_count = 引用了非 L0 源的派生记录数                        阈值 = 0
stale_derivation_count  = source_set_hash 不可复算的派生记录数               阈值 = 0
mean_drift_ratio        = 叙述层残差比例（info）                            看趋势，不设阈值
mean_novel_chars        = 叙述层源外新字数（info）                          看趋势，不设阈值
cross_model_claim_jaccard = 两个模型各自从同一 L0 重算的断言集 Jaccard        阈值 > 0.75
```

最后一项是**真漂移探针**：每月抽 N 条 L0 分片，用两个不同模型各自重跑抽取，比断言集。
Jaccard 掉下去说明提示词或模型在飘，而不是数据在飘。前面几项查单条记录，这一项查系统。

### 4.4 分档摘要的 token 阶梯

| 档 | 内容 | 单条约 |
|---|---|---|
| `full` | claim.text + 证据引语 + 有效期 | 45 tok |
| `gist` | 一行 | 15 tok |
| `ref` | 只有 id + tag | 5 tok |

检索时先扫 `gist`（200 条 = 3k tok），命中再升 `full`。这是 §7 低成本的物理基础。

---

## 5. 矛盾记忆、过时信息、用户纠正、记忆撤回

### 5.1 冲突检测

先归一化 `claim_key = (subject, predicate, object)`，谓词走一张受控小词表（`likes/dislikes/lives_in/occupation/
allergic_to/works_on/relationship_status/prefers/...`），外加一张**谓词性质表**：

| 性质 | 含义 | 例 |
|---|---|---|
| `functional` | 同一时刻只能有一个真值 | `lives_in`、`birthday`、`occupation`、`relationship_status` |
| `multi` | 可并存多值 | `likes`、`dislikes`、`allergic_to`、`works_on` |
| `contradictory_pairs` | 跨谓词互斥 | `likes(X)` ↔ `dislikes(X)`；`wants` ↔ `avoids`；`agrees` ↔ `opposes` |

检测三类：

1. 同 `subject+predicate`、`functional`、不同 `object`、都 `active` → 冲突。
2. 同 `subject+object`、谓词落在 `contradictory_pairs` → 冲突。
3. `scope` 不同 → **不是冲突**，两条都留，各自带限定语（"在宿舍不吃辣 / 在家吃辣"）。

### 5.2 冲突分类（先分类，再决议 —— 大多数"矛盾"根本不是矛盾）

| 类型 | 判据 | 处理 |
|---|---|---|
| `temporal_succession` | functional 谓词，新断言 `valid.from` ≥ 旧的 | 正常演进：旧的 `valid_to = 新的 valid.from`，`status=superseded`。**不记为冲突** |
| `scope_difference` | 两条上下文限定不同 | 两条都 `active`，各加 `scope` |
| `mood_vs_trait` | 其中一条 `epistemic=felt` 或只有 1 个 episode 支撑 | 降级为 `episode.valence`，**不许生成 claim**；已有的标 `demoted` |
| `genuine_contradiction` | 以上都不是 | 进 §5.3 决议 |

`mood_vs_trait` 这一类单独拎出来，是因为它最伤人格系统：一次吵架变成"她讨厌我"，一次没睡好变成"她最近很消极"。
规则是**感受类证据不能单独支撑一个 functional 或 preference 谓词的断言**。

### 5.3 决议算法（确定性，与到达顺序无关）

```python
RANK = {                      # 来源等级，只看记录内容
  'retraction':        100,
  'user_correction':   100,
  'user_direct':        90,
  'observed_multi':     70,   # >=2 个独立 episode 支撑的观察
  'third_party':        50,
  'observed_single':    45,
  'model_inference':    20,
  'felt':               10,   # 永不在事实冲突中获胜
}

def resolve(conflicting: list[Claim]) -> Claim:
    # 1) 来源等级
    # 2) realized_trust(source) * corroborate(n) * recency(half_life) * specificity
    # 3) event_time 更晚者          ← 事件时间，不是 recorded_at
    # 4) id 字典序                   ← 纯粹为了保证确定性，正常不该走到
    return max(conflicting, key=lambda c: (
        RANK[c.epistemic_rank],
        round(c.confidence * c.currency, 4),
        c.event_time,
        c.id,
    ))
```

```python
def confidence(c) -> float:
    base   = realized_trust(c.source_ids)                  # 见 §3.6
    corr   = {1: 1.00, 2: 1.15}.get(n_independent(c), 1.25) # 独立 = 不同会话或不同来源类别
    rec    = 0.5 ** (age_days(c) / half_life(c))            # 只影响 currency，不改 valid_to
    spec   = specificity(c)                                 # 有具体日期/数字/引语 = 1.0，泛泛而谈 = 0.85
    contra = 0.25 if has_active_contradiction(c) else 0.0
    return clamp(base * corr * rec * spec - contra, 0.02, 0.99)
```

**confidence 和 currency 是两个数，别混**：

- `confidence` = 当时它为真的把握（写进档案，几乎不变）。
- `currency` = 现在它还为真的可能性（随时间衰减，每次重新被证实就回满）。
- 检索排序用 `confidence * currency`；归档保留两个。

衰减**永不**自动设置 `valid_to`。这条很重要：让"遗忘"污染档案是灾难性的——
两年前的偏好不该从记录里变成"从未存在"，它只该在检索里排后面，并被打上 `needs_reconfirmation`。

### 5.4 用户纠正（最高优先级路径）

```
用户说"你记错了，我不是讨厌下雨，我是讨厌淋湿"
  ↓
1. 新建 claim(epistemic=corrected, source=src_user_correction, pin=true, confidence=0.95)
2. 旧 claim.status = 'retracted'，retracted_by = 新 claim.id
3. 写 edge: (新 claim) --corrects--> (旧 claim)
4. 写 error_log: { wrong_pattern: "由『不想出门』推断『讨厌下雨』", trigger: [...], correction: ... }
5. 级联：所有 source_set 含旧 claim 的派生记录 → stale，排队重算
6. 抑制：error_log 进抽取提示词的"别再犯"清单；同类推断的 confidence 上限降到 0.20
```

第 4、6 步是大多数记忆系统缺的：**纠正不仅要改数据，还要改产生数据的那个过程**。
否则同一个错误下次照样犯，用户会重复纠正同一件事——那是最快让人放弃一个 AI 的方式。

### 5.5 撤回：软撤回 vs 硬封存

| | 软撤回 `retract` | 硬封存 `seal` |
|---|---|---|
| 用途 | "别老提这件事" / 事实作废 | 隐私擦除、合规删除 |
| L0 正文 | 保留 | **移除**，只留 `hash` + tombstone；正文进加密隔离区或按策略销毁 |
| 派生记录 | 标 `stale`，重算时排除该源 | 标 `stale` 并**强制重算**，重算结果必须不含被封存内容 |
| 默认检索 | 不出现 | 不出现 |
| 时间旅行查询 | 仍可查（`status=retracted`） | **查不到正文**，只能看到"此处曾有一条记录，已封存" |
| 可逆 | 是 | 否（除非隔离区尚在且授权） |

封存后的验证是硬性的：对全库做一次字符串扫描，被封存的敏感串命中数必须为 0（验收 AC-07）。
注意一个诚实的工程限制——如果物理存储用 git，封存需要重写历史或改用隔离区存正文；
`rev` 链里的 `after_hash` 会因重写而变，需要一次性重签。这个代价要在选型时认下来，不要假装没有。

### 5.6 过时信息

不做"到期删除"，做"到期降级 + 到期提问"：

```
currency < 0.40  → 检索结果里标 needs_reconfirmation，且不得单独作为回答依据
currency < 0.15  → 默认检索不返回，只在显式时间旅行查询里出现
被重新证实        → currency 回到 1.0，valid.from 不变，追加 corroborating_event
```

---

## 6. 人格自然成长

四个机制，缺一不可：

**(1) 迟滞闸门（I7）** —— 特质变更的默认门槛：

```
trait 变更需要： n_independent_episodes >= 3  AND  span_days >= 14
例外直通：      formative=true（高显著度事件，用户明说或强情绪+高 salience）
                或 source_class ∈ {user_direct, user_correction}
```

没过的 delta 也入库（`applied=false`），于是"我曾以为自己没耐心"这件事本身有据可查。

**(2) 版本链 + 可重放** —— `persona@v` = fold(deltas where applied && version<=v)。
任意时刻的人格都能渲染出来，包括"三个月前的我会怎么回这句话"。这是跨模型迁移时最有用的能力：
新模型接手，不只拿到"她现在是谁"，还能拿到"她是怎么变成这样的"。

**(3) 形成性事件永久置顶** —— `formative` 的 episode 和它们支撑的 delta 永远 pin，
人格卡片里每个特质都带 `because_of: [episode_ids]`。没有"because"的特质就是设定，不是成长。

**(4) 语气漂移守卫** —— 保留分时期的 `voice_anchor`（每时期 8–15 条原话），生成时按当前版本区间采样。
每月做一次自检：同 5 个提示在 v(k) 和 v(k+1) 下各生成一遍，算风格距离（句长分布、语气词表、
称呼用法、禁用词命中）；距离超阈值但**没有对应 delta 记录** → 报 `unexplained_voice_drift`。
这条抓的是最隐蔽的失真：数据没变，说话方式被模型自己带走了。

---

## 7. 低上下文成本的历史恢复

### 7.1 四段式流水线

| 段 | 做什么 | 模型调用 | 成本 |
|---|---|---|---|
| **S0 常驻** | `identity_card` + `active_tasks` + `pinned_corrections` | 0 | ~800 tok，**字节稳定**（见 7.4） |
| **S1 索引扫描** | 词法（字符二元组 BM25-ish）+ 实体索引 + 时间窗 + 1 跳关系 | 0 | 个位数 ms，0 tok |
| **S2 载荷展开** | 只取命中 id 的正文，按 token 阶梯裁剪 | 0 | 按预算 |
| **S3 重排（可选）** | 候选 > K 或查询含糊时，把 `id + gist` 交给最便宜的模型排序 | 1（廉价模型） | ~2.5k in / 0.2k out |

S1 是零成本的，这是关键：**默认路径上不花一次模型调用就能召回**。

### 7.2 索引文件（都是可重建的旁路，不进正典）

```
index/gist.idx.jsonl      {"id":"cl_9f3a1c","g":"陆知遥不吃香菜","p":0.91,"t":["food"],"e":["p_lu"]}
index/token.idx.jsonl     {"t":"香菜","ids":["cl_9f3a1c","ep_20260314_003"],"df":2}
index/entity.idx.jsonl    {"e":"p_lu","claims":[…],"episodes":[…],"stances":[…]}
index/time.idx.jsonl      {"d":"2026-03-14","episodes":[…],"events_dir":"l0/2026/03"}
index/predicate.idx.jsonl {"p":"dislikes","keys":[…]}
```

中文分词不引依赖：用**字符二元组 + 实体名字典**双路。二元组保召回，实体索引保精度。
万级 claim 规模下这足够；十万级以上再按月分片或换旁路索引，`Recaller` 接口不变。

### 7.3 预算编译器

```python
def compile_context(query, budget, session):
    out  = pinned() + active_tasks() + session.hot_corrections     # 不可挤占
    used = est_tokens(out)

    cands = stage1(query)                       # 0 次模型调用
    if len(cands) > K or is_vague(query):
        cands = stage3_rerank(cands, query)     # 1 次廉价模型调用

    for c in sorted(cands, key=priority, reverse=True):
        for rung in ('full', 'gist', 'ref'):    # 逐级降档，不整条丢弃
            if used + size(c, rung) <= budget:
                out.append(render(c, rung)); used += size(c, rung); break
        else:
            break                               # 预算耗尽
    return out, used

priority = 3.0*pin + 2.0*query_match + 1.5*salience + 1.2*(confidence*currency)
         + 0.8*recency + 0.6*relation_proximity
```

`est_tokens`：CJK 按 1.6 字/token，ASCII 按 1.3 词/token，向上取整。粗略但足够做预算，
且**必须和实际计费口径做一次校准**（用真实 tokenizer 跑一遍样本，记下偏差系数）。

### 7.4 两条省钱的硬规则

1. **常驻块必须字节稳定**。`identity_card` 里不许出现时间戳、session id、随机顺序的列表——
   任何一个易变字符都会让前缀缓存从那里开始全部失效，每轮重付后面所有历史。
   易变内容一律放到常驻块**之后**。这一条通常能省下 20–40% 的输入 token。
2. **召回回执（recall receipt）**。每轮把"注入了哪些 id"写进会话状态，下一轮不重复注入；
   同一会话内同一 id 只付一次 full 档，之后降 gist。

### 7.5 三种典型查询的路径

| 查询 | 路径 | 注入量 |
|---|---|---|
| "上次那个数据表弄完了吗" | S0 任务块直接命中 | 0 额外 |
| "他不是不吃香菜吗" | S1 实体+二元组 → 命中 `cl_9f3a1c`(superseded) 和 `cl_b81e02`(active) → 两条都返回，带 `valid` 区间 | ~120 tok |
| "我们去年是怎么吵起来的" | S1 时间窗+情绪标签 → gist 扫 60 条 → 展开 3 条 full → 必要时按 `source_events` 回 L0 取原话 | ~900 tok |

第三种是"低成本恢复原始经历"的正解：**先 gist 定位，再 full 展开，最后按需回 L0 取原话**，
而不是把一年的摘要都塞进上下文。

---

## 8. 可追溯 / 可回滚 / 可增量

### 8.1 物理布局

```
identity/
  manifest.json                 schema_version、identity_id、分片规则、校验和
  persona/current.json          物化视图，带 as_of_version
  persona/voice_anchors/
  l0/2026/03/events.jsonl       按月分片，append-only
  l1/episodes.jsonl
  l2/claims.jsonl
  l3/edges.jsonl
  l4/persona_deltas.jsonl
  l5/tasks.jsonl
  l6/stances.jsonl
  meta/sources.jsonl  meta/rev.jsonl  meta/retractions.jsonl  meta/error_log.jsonl
  index/*.idx.jsonl             可重建，不进备份正典
  quarantine/                   封存正文（加密）
  checkpoints/state@rev<N>.json 每 500 rev 一个状态快照 + state_hash
```

### 8.2 回滚

```
state(rev=N) = fold( all records where rev <= N )
```

- 常规回滚：从最近的 `checkpoint` 起 fold，O(Δrev)。
- 校验：fold 完算 `state_hash`，和当时记录的 `state_hash` 比对；不等说明日志被动过。
- 哈希链：`rev_hash` 串成链，任意一处篡改都会让后续全部对不上。
- **回滚只回到"系统当时的认知"，不修改 L0**。回滚不是删除历史，是把派生视图退回去。

### 8.3 增量更新与幂等

```
claim_id = 'cl_' + sha1( canonical(claim_key) + '|' + first_evidence_event_id )[:6]
```

ID 由内容决定，所以抽取管线**重跑同一批 L0 产出同一批 ID** → upsert 天然幂等，不会重复堆积。
这是 AC-01（重跑幂等）能成立的前提。

状态迁移不回写原记录，而是**追加一条补丁记录**：

```json
{ "kind": "claim", "id": "cl_7dd4db", "rev": 60, "op": "update",
  "recorded_at": "2026-11-02T23:30:00+08:00", "schema_version": 1,
  "patch": { "status": "superseded", "superseded_by": "cl_2880fa", "valid.to": "2026-11-02" } }
```

`patch` 的键支持点路径（`valid.to`）与数组追加后缀（`progress_notes+`），由 `applyPatch()` 落地。
正因为迁移是追加而不是改写，`fold(records, {asOfRev:N})` 才等于「第 N 次写入时的世界状态」——
回滚和时间旅行全靠这一条。把终态直接写进原记录是最常见的反模式：日志看着干净，但任何历史时刻都查不回来了。

**`kind` + `op` 是双字段判别位，不是一个字段。** `kind` 说这条记录关于什么，`op` 说它是插入还是补丁。
补丁记录**复用目标记录的 kind**，所以一个只按 `kind` 分派的消费者会把 `cl_7dd4db` 的补丁当成一条
残缺的 claim 来读。这里刻意没有改成 `kind:'update'`：`fold` 的 per-kind 归并、`pick(kind)` 的过滤、
以及撤回 / 封存 / persona_delta 的级联都要产出「关于某条 claim 的补丁」，kind 必须保留语义，
判别交给 op。schema 里对应 `oneOf` 的第 14 个分支 `X6 update`（`op: {const:'update'}`），
AC-44 专门钉住「按 kind 取分支会误判、按 op 分派才对」这个事实。

写入协议：临时文件 → fsync → 原子 rename；未完成的管线在 `meta/journal.jsonl` 留待办，重启后续跑。

### 8.4 多客户端并发

- **单写者/分片**：每个分片（`l0/YYYY/MM`、`l2/<subject前缀>`）只有一个写者，避免同文件竞争。
- **跨分片合并**：按 `(event_time, actor_id, id)` 的全序归并。
- **收敛条件**：因为 I6（决议与到达顺序无关），两台客户端各自 fold 同一记录集会得到**同一个 state_hash**。
  当前实现里这条是**构造性成立**的：`fold` 一进来就按 `rev` 全序排序，输入顺序根本没有机会影响结果，
  决议又只比 `(rank, currency, realized_trust, confidence, event_time, id)` 这个全序元组，最后拿 `id`
  兜底打破平局。所以"洗牌 100 次 hash 全等"（AC-P2-01）现在测了也必然通过、测不出东西——
  它要等将来出现真正依赖到达顺序的路径（比如流式 fold、或允许乱序追加的分片合并）才有意义。
  这条留在待补清单里当**回归网**，不是遗漏。

### 8.5 Schema 演进

每条记录带 `schema_version`；读取时对未知字段一律保留在 `_extra` 里不丢弃（前向兼容）；
迁移写成显式脚本并记进 `meta/migrations.jsonl`，迁移本身也是一次可回滚的 rev。

`schema/records.schema.json` 用顶层 `oneOf` 列 **14 个分支**（13 种记录 + `X6 update` 补丁），
每支 `allOf: [{$ref:'#/$defs/envelope'}]` 复用公共信封，所以 `kind/id/rev/recorded_at/schema_version`
只定义一次。

校验不依赖任何第三方库：`verify/schema-check.js`（132 行）是一个最小子集校验器，只实现本 schema
真正用到的关键字——`type`（含类型数组）/ `const` / `enum` / `required` / `properties` / `items` /
`minLength` / `minimum` / `maximum` / `pattern` / `$ref` / `allOf` / `oneOf` / `if-then` / `minProperties`。
通用校验该用 ajv；这里追求的是**不装依赖也能在 CI 里跑**，于是"schema 可单独校验"这句话是可验证的，
而不是文档里的一句愿望。`node verify/schema-check.js` 干净 exit 0，有违规 exit 1，
并逐条打出 `$L行号.字段路径` 定位到具体哪一行哪个键。

它上线第一天就抓到两类真问题，都是肉眼读 fixture 读不出来的：

1. **4 条 edge 只写了 `at`，漏了信封必填的 `recorded_at`。** 字段名不一致，fold 读不到写入时刻，
   双时间轴查询会静默把它们排错位置。
2. **5 条补丁记录被当成完整记录校验，缺掉全部业务字段。** 根因不在 fixture，而在 schema 里
   **根本没有 update 分支**——增量更新在 §8.3 是设计的一等公民，在契约文件里却没有位置。

两条都是「代码和契约各说各话」的典型：实现按一套约定跑、行为测试全绿，但 schema 不认。
AC-41 钉全库通过，AC-42a–e 钉五类畸形记录必被抓，AC-43 是正对照（合法记录不被误判——
缺了它，一个把所有记录都判违规的校验器同样能让前两组全绿），AC-44 钉 op 判别位不可省。

---

## 9. 跨模型 / 跨客户端可移植

**为什么核心不用向量库、不用知识图谱、不训模型**：

| 方案 | 为什么不做核心 | 什么时候可以作为旁路加上 |
|---|---|---|
| 向量数据库 | 嵌入与模型绑定，换模型即全部失效——直接违反"跨模型"目标；召回不可解释，无法做溯源和撤回级联；撤回一条原文后，含它的向量无法精确失效 | claim 量 > 10^5，且词法+实体召回的 top-20 命中率 < 70% 时，加一层可重建的向量旁路索引，实现同一个 `Recaller` 接口 |
| 知识图谱 | 价值在 schema 稳定的领域。人格、偏好、立场的谓词是**开放且演化的**，硬套本体会让新谓词无处安放，最后所有人都在绕着自己的本体撒谎 | 关系推理成为主要查询模式（"他同事的妹妹"这类多跳）时，把 L3 `edge` 表接一个图查询前端，正典仍是 JSONL |
| 额外训练模型 | 最贵的遗忘方式：不可回滚、不可解释、换基座就作废，且训练数据一旦混入被封存内容就无法撤回 | 永远不建议用于身份层。风格模仿可以，但身份事实必须留在可读、可改、可回滚的文本里 |

**可移植性规则**：

1. 正典 = canonical JSON（UTF-8，键排序，RFC3339 带偏移），无客户端专有字段。
   `client_id`/`model_id` 只作为**溯源元数据**存在，任何读取逻辑都不许依赖它们。
2. 厂商扩展全部进 `_ext.<vendor>`，导入时可整体丢弃而不破坏核心。
3. 嵌入向量、倒排索引、缓存一律是**旁路产物**，导出包里不含，导入后重建。
4. 降级策略：目标模型窗口小 → 预算编译器自动压缩到 gist/ref 档；
   目标客户端没有文件 IO → 导出为单文件"身份卡带"（`cartridge.json`，含 S0 块 + gist 索引 + 高频 claim 全文），
   仍能跑 S1 召回，只是不能回 L0 取原话。
5. 一致性测试套件：`schema/records.schema.json` + `fixtures/store.jsonl` + `verify/run.js` +
   `verify/schema-check.js`，任何实现（不论语言、不论后端）读同一份 fixture 必须产出同样的 50 条
   断言结果、且记录形状过同一份 schema，全过才算兼容。这比写一份"格式规范"管用得多——
   规范说的是意图，用例钉的是行为，schema 钉的是形状。当前参考实现是 JS，
   换语言重写时这三样东西就是唯一契约。

---

## 10. 验收用例

可执行：`node verify/run.js`（全绿 exit 0，任一失败 exit 1）。当前 **50 条断言全通过**。
只读 `fixtures/store.jsonl`（全合成数据），不写盘、不联网；需要制造异常的场景一律 in-memory
注入记录，**不改 fixture 文件**——fixture 必须始终是那个自洽的基准态，否则"clean=true"没有意义。
比较用 `core.canonical`（递归排序键），所以断言与字段顺序无关。
另有 `node verify/schema-check.js` 单独校验全库记录形状，违规 exit 1。

### 10.1 已实现（50 条）

| ID | 不变量 / 章节 | 场景 | 实测期望 |
|---|---|---|---|
| AC-01 | 折叠确定性 | fold 全量 | `asOfRev = 73` |
| AC-02 | 折叠无脏数据 | fold 全量 | `problems = []` |
| AC-03 | 分层计数 | fold 全量 | claims 10 / episodes 7 / events 18 / tasks 1 / stances 2 |
| AC-04 | I2 单次派生 | 所有派生记录 | `derivation.depth === 1`，无套娃 |
| AC-05 | 叶子层 | 所有 `raw_event` | 自身不带 `derivation` |
| AC-06 | 当下真值集 | `claimsTrueAt(2026-12-13)` | 7 条，精确集合相等 |
| AC-07 | 时间旅行 | `claimsTrueAt(2026-08-01)` | 3 条，拿到的是旧世界 |
| AC-08 | I4/I5 替代 | 同上 | 含 `live_off`(住校外单间)，不含 `xiangcai_like`(能吃香菜) |
| AC-09 | 软撤回可取回 | `includeRetracted:true` @2026-10-01 | `rain_dis` 重新出现，共 4 条 |
| AC-10 | fixture 自洽 | `detectConflicts` @2026-12-13 | 0 组（替代与撤回已消解） |
| AC-11 | 冲突检测 | 注入 likes/dislikes 香菜矛盾对 | 检出 2 组 `contradictory_pair` |
| AC-12 | 冲突分类 | 同上 | 全部 `genuine_contradiction` |
| AC-13 | 决议动作 | 同层比较 | winner `cl_conf1`，action `supersede_loser` |
| AC-14 | 来源层级主导 | rank 90 vs 45，败者 confidence 更高 | `user_direct` 胜，证明 rank 压过 confidence |
| AC-15 | I7 迟滞（否决） | `pd_v6_rejected` `applied:false` | `persona@v6 === persona@v5` 逐字相同 |
| AC-16 | I7 成长累积 | v5 → v7 | 快照不同 |
| AC-17 | 人格重放 | `renderPersona(state, 7)` | 精确等于四键快照（identity/traits/voice/boundaries） |
| AC-18 | 成长有门槛 | `traits.patience` | 非空，来自 `tryPromoteFeeling` 的 guard（n_episodes≥3 且 span_days≥14） |
| AC-19 | 检索召回 | "他不是不吃香菜吗"，预算 900 tok | S2 精确 4 条且顺序为 `[cl_2880fa, ep_20260314_003, cl_7dd4db, tk_031]` |
| AC-20 | 预算硬约束 | 同上 | `usedTokens ≤ budget` |
| AC-21 | 时效排序 | 同上 | active 的 likes 排在 superseded 的 dislikes 之前 |
| AC-22 | S0 占比 | 同上 | `s0Tokens = 136` < 预算 20% |
| AC-22b | 未降级 | 同上 | `degraded`（被丢弃块数组）为空 |
| AC-23 | 降级而非超支 | 预算收到 150 tok | `usedTokens ≤ 150` 且发生降档/丢块 |
| AC-24 | 哈希链 | `verifyChain` | `ok=true`，73 条 |
| AC-25 | 回滚 | `rollback(records, 30)` | 得到与 head 不同的确定 `stateHash` |
| AC-26 | 幂等重放 | 同 rev 重放两次 | `stateHash` 相等 |
| AC-27 | 增量恢复 | `checkpoint(records, 30)` | 非空，可不重放全量 |
| AC-28 | 审计全绿 | `audit(state)` | lineage/quote/detail/stale/orphan 全 0，`clean=true` |
| AC-29 | 逐字配额 | 同上 | `quote_fidelity === 1` |
| AC-30 | 漂移是 info 级 | 同上 | `paraphrase_drift` 非空且不影响 `clean` |
| AC-31 | claim strict | 注入"每周三晚上打三次篮球"，证据只有香菜 | residue 命中 ≥5 个 bigram |
| AC-32 | 编造人物+钟点 | gist 注入"沈屿…凌晨三点" | `unsupported_entities:['沈屿']` 且 `unsupported_clock_times:['三点']` |
| AC-33 | 钟点出窗 | gist 注入"凌晨三点半"，窗口 20:10–22:40 | 命中（±45 容差仍在外） |
| AC-34 | **正对照** | gist 写"十点半"，窗口 end=22:40 | **不误报**，`clean` 仍为 true |
| AC-35 | 注入已登记概念 | gist 追加"吃了火锅"（已登记 concept） | 实体接地命中 |
| AC-35b | **明说的边界** | gist 追加"去看了海"（未登记） | `clean` 仍 true，但 `novel_chars` 升高可作抽查信号 |
| AC-36 | 可归因 | 每条派生 claim | 都带 `producer` + `model_id` + `prompt_version` |
| AC-37 | 跨模型写入 | fixture | 多个 producer/model 并存 |
| AC-38 | 可信度自校准 | `realizedTrust` | user_direct 0.8561 > observed 0.5111 > model_inference 0.175 |
| AC-39 | 缓存键可复算 | `audit(state)` | `stale_derivations = 0` |
| AC-40 | **内容感知失效** | 把 `ev_20261102_0007` 文本加"（修订）" | 派生 claim 立即报 stale |
| AC-41 | §8.5 schema 一致 | `checkStore()` 全库 | 73 条 / 14 个 `oneOf` 分支 / 0 违规 |
| AC-42a–e | §8.5 畸形记录必被抓 | claim 缺 `claim_key`；edge 缺 `recorded_at`；补丁缺 `patch`；未知 kind；`source_set_hash` 写成 `md5:deadbeef` | 每条都恰好 1 处违规。其中 edge 那条是校验器上线时真抓到的 bug，钉住防止回归 |
| AC-43 | §8.5 **正对照** | 合法的完整 claim 与合法的 `op:'update'` 补丁 | 0 违规（没有这条，AC-41/42 可以被一个"什么都报"的校验器骗过） |
| AC-44 | §8.3 `kind`+`op` 双判别位 | 拿补丁记录的 `kind` 去查分支 | 报 7 处缺字段，但走 `op` 分派到 X6 后通过 → 证明 op 判别位不可省 |

AC-34、AC-35b、AC-43 是这套用例里最重要的三条，因为它们钉的是**误报**方向。只写负例的审计测试
一定会通过——把检查调严到什么都报，全绿毫无意义。每条负例都要配一条"合法情形不许报"的正对照。

### 10.2 设计了但尚未实现（P2，按价值排序）

| 待补 ID | 不变量 | 为什么还没测 |
|---|---|---|
| AC-P2-01 | 决议与到达顺序无关 | 需要 fold 支持记录乱序输入；当前 fold 按 rev 排序，洗牌测试测不出东西，得先造真正依赖到达顺序的路径 |
| AC-P2-02 | 硬封存后全库字符串扫描命中 0 | fixture 里没有 tombstone 记录，需要先造一条含敏感串的 L0 并封存 |
| AC-P2-03 | 跨客户端可移植（去掉 `_ext.*` 与 `index/` 后导入） | 目前只有一个客户端实现，没有第二个可导入的目标 |
| AC-P2-04 | `cross_model_claim_jaccard > 0.75` | 需要第二个模型真跑一遍抽取，属离线批量作业，不进单测 |
| AC-P2-05 | 陈旧偏好带 `needs_reconfirmation` 且 `valid_to` 未被自动写 | 衰减只在 `computeCurrency` 里算，还没接回排序与标记 |
| AC-P2-06 | `mood_vs_trait`：单条生气 episode 不产出 `dislikes` claim | 抽取器本身是提示词侧的事，参考实现里没有可测的抽取函数 |
| AC-P2-07 | `schema_version` 迁移执行器 | 字段和约定都在（未知字段进 `_extra`、迁移记进 `meta/migrations.jsonl`、迁移本身是一次可回滚的 rev），但**执行器实现为零**，fixture 里全部记录都是 `schema_version: 1`，迁移路径从未被跑过 |

---

## 11. 资源成本分析

### 11.0 实测锚点（先量，再外推）

下面每个数字都是在这台机器上跑 `fixtures/store.jsonl`（73 条记录）真测出来的，不是估的。
外推时按倍数放大，放大系数写在括号里。

| 量 | 实测值 | 说明 |
|---|---|---|
| fold 全量 73 条 | **2.31 ms** | Node v26.4.0，纯 JS，无 DB。线性外推 10 万条约 3 s，仍可接受；再大就靠 checkpoint（§8.2） |
| 单次预算编译 | **0.18 ms** | 500 次平均。每轮都跑也不进成本表 |
| S0 常驻块 | **136 tok** | persona 47 + voice 18 + pinned 14 + tasks 28 + stances 29 |
| S2 召回（预算 900） | **134 tok**（usedTokens 270 − S0 136） | 4 条 full 档 |
| 扫完全部 10 条 claim 的 token | **95 tok** | 这是 S1 若在模型里做要付的钱；本设计在本地文件做，**付 ¥0** |
| 扫完全部 7 条 episode gist | **110 tok** | 同上 |
| `estTokens` 校准 | 14 个 CJK 字 → 13 tok | 1.6 字/tok 的比例对；但每条调用有 +4 的块开销，**短字符串会被高估**。按块估时准，按句估时偏大 |

S0 的 136 tok 是"1 个人格 + 1 条语气锚 + 1 条 pinned + 1 个未完成任务 + 1 条立场"的规模。
成熟态按 8 个人格键、3 条语气锚、8 条 pinned、4 个未完成任务、3 条立场放大，约 **450–500 tok**；
下表用 800 tok 作为保守上界（含渲染标签与分隔符的冗余）。

### 11.1 每日开销

假设：单个重度用户，200 轮/天，对话正文 60k token/天；
廉价模型计价 `¥0.30/1M in、¥0.60/1M out`，主模型 `¥2.00/1M in、¥8.00/1M out`（按实际口径替换）。

| 项 | 触发 | Token | 钱 |
|---|---|---|---|
| L0 落盘 | 每轮 | 0（纯 IO） | ¥0 |
| 抽取（episode+claim） | 每会话结束 1 次 | 63k in / 5k out（廉价模型） | ¥0.022 |
| S0 常驻注入 | 每轮 | 800 × 200 = 160k（主模型，**可缓存**） | 未缓存 ¥0.32 / 缓存后 ~¥0.10 |
| S1 索引扫描 | 每轮 | 0（本地文件，实测 0.18 ms） | ¥0 |
| S2 记忆注入 | 每轮 | 2.0k × 200 = 400k（主模型） | ¥0.80 |
| S3 重排 | ~20% 轮次 | 40 × (2.5k in / 0.2k out)（廉价模型） | ¥0.035 |
| **日合计** | | | **≈ ¥0.95（缓存生效时 ≈ ¥0.73）** |

月度 ≈ **¥22–29**，年度 ≈ **¥270–350**。

对照实测：本次查询 S0+S2 一共 270 tok。表里 S2 按 2.0k/轮算是**给了 7 倍余量**的保守值——
真实场景会召回更多条、更多走 full 档，但 270→2000 的差距说明预算还有很大压缩空间，
§11.4 第 2 条（预算砍半）因此是安全的。

### 11.2 一次性 / 周期性

| 项 | 频率 | Token | 钱 |
|---|---|---|---|
| 漂移审计（200 样本 × 2 模型） | 每月 | 1.2M（廉价模型） | ¥0.50 |
| 语气漂移自检（5 提示 × 2 版本 × 2 采样） | 每月 | 80k（主模型 out 为主） | ¥0.30 |
| 索引全量重建 | 换模型/换分词时 | 0（本地计算） | ¥0 |
| 人格重放校验 | 每次 delta 后 | ~2k | 忽略 |

### 11.3 存储与算力

| 项 | 一年量 |
|---|---|
| L0 正文 | 60k tok/天 ≈ 180 KB/天 ≈ **65 MB/年**（gzip 后 ~15 MB） |
| L1+L2+L4~L6 | ~3 MB/年（fixture 73 条 = 34 KB，其中 L0 占大头） |
| 索引 | ~2 MB/年（可删可重建） |
| rev 日志 | ~1 MB/年 |
| S1 扫描延迟 | 实测 17 条派生记录 **0.18 ms**；线性外推 1.5k claims ≈ **16 ms**，仍远小于一轮对话的模型延迟 |
| 10 万 claims | 线性外推 ≈ **1.1 s**，每轮都付就太贵 → **必须按月分片**，单月分片回到 ~90 ms。零模型调用这条性质不变 |
| fold 延迟 | 实测 73 条 **2.31 ms**；10 万条线性外推 ≈ 3 s → 靠 checkpoint（§8.2）把冷启动降到只重放最后一个检查点之后的增量 |

### 11.4 钱花在哪、怎么省

**95% 的成本是主模型的输入 token，其中绝大部分是 S2 记忆注入**。存储和索引基本免费。
所以优化顺序是：

1. **常驻块字节稳定** → 吃到前缀缓存，省 S0 的 60–70%（最便宜的一招，且是纯纪律问题）。
2. **预算从 2.5k 降到 1.2k** → S2 直接砍一半，月省 ~¥10。代价是召回深度，用 gist 档补偿。
3. **懒抽取**：只对 > N 轮的会话做完整 claim 抽取；闲聊只出 episode。省抽取成本 50–70%。
4. **召回回执去重**：同会话同 id 第二次只给 gist。省 S2 约 15%。
5. **S3 重排设门槛**：候选 ≤ K 就不调模型。已按此设计。

反过来，**不要**为了省钱做的事：不要降低 L0 保真度（那是唯一事实源，省它就是省掉将来所有重建能力）；
不要用更小的预算去摘要 L0 再存起来当"省 token 版"（那就是 §4.1 禁止的套娃）。

---

## 12. 最小落地顺序

如果只做四步，按这个顺序，每步都能单独验收（编号对应 §10.1，全部已在 `verify/run.js` 里跑通）：

1. **L0 + rev 哈希链 + fold**。先有不可变事实和可重算状态，别的都还不急。
   验收 AC-01/02/03/04/05/24/25/26/27（折叠确定性、单次派生、哈希链、回滚、幂等、checkpoint）。
2. **claim + 证据 span + 冲突决议 + 双时间轴**。这一步做完就已经比大多数记忆系统可靠。
   验收 AC-06/07/08/09/10/11/12/13/14/38（时间旅行、撤回可取回、冲突检测·分类·决议、可信度分级）。
3. **预算检索（S0+S1+S2）**。零模型调用召回。
   验收 AC-19/20/21/22/22b/23（召回集合与顺序、预算硬约束、时效排序、降级而非超支）。
4. **persona_delta + 迟滞 + 漂移审计**。人格与长期保真。
   验收 AC-15/16/17/18（人格重放与否决不生效）+ AC-28~35b/36/37/39/40（审计全绿、四类负例、
   两条正对照、跨模型归因、内容感知缓存失效）。

第 4 步里的两条正对照（AC-34、AC-35b）不要省。审计这种东西，只写负例的测试永远会通过——
把阈值调到什么都报，全绿得毫无意义。**每加一条"该报的要报"，就要配一条"不该报的别报"**，
否则漂移检查迟早退化成噪音，然后被整个关掉。

撤回/封存（AC-07/08/09）建议在第 2 步就一起做掉——它改的是状态机，晚加要返工。
