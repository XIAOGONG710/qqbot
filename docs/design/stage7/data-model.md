# 统一数据模型

第七阶段所有模块、协议和 Schema 都从这一份文件派生。**如果这里和别处冲突，以这里为准**，
其余文档引用本文件的章节号，不再复述字段表。

- 版本：stage7-dm-1（2026-12-13）
- 状态：设计定稿，未接入生产
- 关联：[`architecture.md`](architecture.md) §3（模块与写入权）、[`module-specifications.md`](module-specifications.md)、
  [`schemas/records.schema.json`](schemas/records.schema.json)

---

## 1. 设计约束

1. **所有记录共用一个信封。** 十四类记录只在 `kind` 之后的专属字段上不同，信封字段一字不差。
2. **每条记录只有一个写入者。** 写入权按 `kind` 分配，见 §4；跨模块的修改一律走命令，不直接改别人的记录。
3. **状态变化留痕，正文不被改写。** 改状态一律追加 `revision` 补丁，原记录正文保持写入时的样子，`fold(asOfRev=N)` 得到第 N 次写入时的世界。状态机记录（撤回、授权、任务、外部动作）允许物化副本原地更新 `state`，但每次变化必须同时追加 `op=state` 补丁；日志是权威，物化副本可重建（[`revision-model.md`](revision-model.md)）。
4. **身份不绑模型。** `identity` 记录里没有任何模型、客户端、会话字段；模型和客户端只出现在 `instance`、`creator`、`derivation` 里。
5. **可见性默认私有。** 没有显式 `visibility` 的记录按私有处理，读到就算越权。
6. **撤回不是删除。** 撤回是 `retraction` 记录 + 状态迁移；原始密文删除后只留审计哈希。
7. **时间有两条轴。** `effective_at` 是事情发生的时间，`created_at` 是记录写入的时间；两者永远分开存。

---

## 2. 公共信封

```json
{
  "kind": "claim",
  "id": "cl_01J8Z3K4QD",
  "owner": "idn_01J8Z3K4Z9",
  "creator": {
    "instance_id": "ins_01J8Z4A1",
    "actor": "engine:memory",
    "model_id": "qwen3.8-max",
    "client_id": "dsh"
  },
  "source": { "type": "derived", "ref": "ev_01J8Z3K5A1" },
  "created_at": "2026-12-13T21:10:00+08:00",
  "effective_at": "2026-12-13T20:55:00+08:00",
  "rev": 412,
  "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "append_only" },
  "retraction": { "policy": "soft", "key_id": "k_20261213_a" }
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `kind` | 枚举，15 值 | 记录类型判别位，见 §3 |
| `id` | 字符串 | 前缀 + 26 位 Crockford Base32（ULID 风格），全局唯一、可按时间排序 |
| `owner` | identity id | 这条记录属于哪个身份。跨身份共享靠 `visibility`，不靠改 `owner` |
| `creator.instance_id` | instance id | 哪个实例写的。导入的记录写导入它的实例 |
| `creator.actor` | 字符串 | `user` / `engine:<模块>` / `import` |
| `creator.model_id` | 字符串，可空 | 只有模型参与生成时才有；人工或规则生成留 `null` |
| `creator.client_id` | 字符串，可空 | `chat` / `codex` / `dsh` / `reunion` / `cli` |
| `source.type` | 枚举 | `observed`（观察到）/ `told`（被告知）/ `derived`（派生）/ `imported`（导入）/ `system`（系统产生） |
| `source.ref` | 字符串，可空 | 上游 id；派生记录必须指向真实存在的源 |
| `created_at` / `effective_at` | ISO 8601 带时区 | 写入时刻 / 生效时刻，永不互相替代 |
| `rev` | 整数，≥1 | **按 owner 单调递增**的全局版本号，由存储服务分配，调用方不许自带 |
| `schema_version` | 整数 | 记录结构版本；迁移见 [`migration-plan.md`](migration-plan.md) |
| `visibility.scope` | 枚举 | `private` / `shared` / `system` |
| `visibility.principals` | identity id 数组 | `shared` 时必填且非空；`private` 只含 owner 自己 |
| `modify.policy` | 枚举 | `immutable` / `append_only` / `patchable`，见 §5 |
| `retraction.policy` | 枚举 | `none` / `soft` / `seal`，见 §5 |
| `retraction.key_id` | 字符串，可空 | `seal` 时必填，指向可销毁的加密密钥 |

`extra` 字段保留：读取端遇到未知字段放进 `extra` 不丢弃（前向兼容），写回时不覆盖。

### 2.1 ID 规则

| 前缀 | 类型 | 示例 |
| --- | --- | --- |
| `idn_` | identity | `idn_01J8Z3K4Z9` |
| `ins_` | instance | `ins_01J8Z4A1` |
| `ev_` | raw_event | `ev_01J8Z3K5A1` |
| `ep_` | episode | `ep_01J8Z3K6B2` |
| `cl_` | claim | `cl_01J8Z3K4QD` |
| `rel_` | relationship | `rel_01J8Z3K7C3` |
| `pd_` | persona_delta | `pd_01J8Z3K8D4` |
| `st_` | stance | `st_01J8Z3K9E5` |
| `tk_` | task | `tk_01J8Z3KAF6` |
| `au_` | authorization | `au_01J8Z3KBG7` |
| `rt_` | retraction | `rt_01J8Z3KCH8` |
| `rv_` | revision | `rv_01J8Z3KDJ9` |
| `aud_` | audit | `aud_01J8Z3KEK0` |
| `sy_` | sync_message | `sy_01J8Z3KFL1` |

**内容派生的 id 例外**：`claim`、`episode` 允许用内容派生 id（`sha1(canonical(key) + '|' + first_evidence_id)[:12]`），
这样重跑抽取天然幂等。派生 id 只在派生记录上使用，`raw_event`、`authorization`、`retraction` 必须随机生成，
否则重放会撞号。

---

## 3. 十四类记录

下面每类给：职责、关键字段、示例。信封字段不重复列。

### 3.1 Identity Record `identity`

身份的根。**不含模型名、客户端名、会话 id。**

| 专属字段 | 说明 |
| --- | --- |
| `display_name` | 对外展示名 |
| `persona_anchors` | 人格锚点数组 `{anchor_id, statement, weight}`，是身份的最小稳定描述 |
| `lineage.parent_identity_id` | 派生自哪个身份（分叉、复制），根身份为 `null` |
| `lineage.reason` | 分叉原因 |
| `status` | `active` / `archived` |
| `auth_epoch` | owner 级授权水位：任何 grant 的增删改撤销都让它 +1；请求必须带等于它的值 |

```json
{
  "kind": "identity", "id": "idn_01J8Z3K4Z9", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "user", "model_id": null, "client_id": "dsh" },
  "source": { "type": "system", "ref": null },
  "created_at": "2026-12-13T09:00:00+08:00", "effective_at": "2026-12-13T09:00:00+08:00",
  "rev": 1, "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "append_only" }, "retraction": { "policy": "none" },
  "display_name": "梦瑶",
  "persona_anchors": [
    { "anchor_id": "an_core_01", "statement": "说话口语，不列点", "weight": 0.9 },
    { "anchor_id": "an_core_02", "statement": "正经事上不糊弄，先给结果", "weight": 0.9 }
  ],
  "lineage": { "parent_identity_id": null, "reason": "initial" },
  "status": "active",
  "auth_epoch": 3
}
```

### 3.2 Instance Record `instance`

一个运行中的客户端/进程。

| 专属字段 | 说明 |
| --- | --- |
| `identity_id` | 它承载哪个身份 |
| `client` / `model_id` | 客户端类型、模型 |
| `capabilities` | 能力标签数组，如 `["memory.read","memory.write","external.shell"]` |
| `state` | `active` / `suspended` / `retired` |
| `fence_epoch` | 最近一次注册获得的栅栏世代，写操作必须带且不小于它 |
| `last_seen_at` | 最近心跳 |

```json
{
  "kind": "instance", "id": "ins_01J8Z4A1", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "system", "model_id": "qwen3.8-max", "client_id": "dsh" },
  "source": { "type": "system", "ref": null },
  "created_at": "2026-12-13T09:00:05+08:00", "effective_at": "2026-12-13T09:00:05+08:00",
  "rev": 2, "schema_version": 1,
  "visibility": { "scope": "system", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "patchable" }, "retraction": { "policy": "none" },
  "identity_id": "idn_01J8Z3K4Z9",
  "client": "dsh", "model_id": "qwen3.8-max",
  "capabilities": ["memory.read", "memory.write", "task.claim"],
  "state": "active", "fence_epoch": 7,
  "last_seen_at": "2026-12-13T21:00:00+08:00"
}
```

### 3.3 Raw Event `raw_event`

原始经历。**不可变，唯一叶子层。**

| 专属字段 | 说明 |
| --- | --- |
| `actor` | `{kind: user|ai|third_party|system, id}` |
| `environment` | `{channel: chat|shell|desktop|phone, session_id?}` |
| `content` | `{text, modalities[]}`；敏感正文可放加密体，明文留空 |
| `event_time` | 事情发生时刻（与信封的 `created_at` 不同） |
| `causal_parent` | 上游事件 id 数组，根事件为 `[]` |
| `status` | `occurred` / `planned` / `attempted` / `failed`；**计划绝不能写成 occurred** |
| `status_source` | 谁判定这个状态：`user` / `observed` / `model`（`model` 判定的 occurred 要降级审计） |

```json
{
  "kind": "raw_event", "id": "ev_01J8Z3K5A1", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "user", "model_id": null, "client_id": "chat" },
  "source": { "type": "observed", "ref": null },
  "created_at": "2026-12-13T20:54:12+08:00", "effective_at": "2026-12-13T20:54:10+08:00",
  "rev": 3, "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "immutable" }, "retraction": { "policy": "seal", "key_id": "k_20261213_a" },
  "actor": { "kind": "user", "id": "p_owner" },
  "environment": { "channel": "chat", "session_id": "s_8821" },
  "content": { "text": "今晚把资料包推上去，别拖", "modalities": ["text"] },
  "event_time": "2026-12-13T20:54:10+08:00",
  "causal_parent": ["ev_01J8Z3K4Q0"],
  "status": "occurred", "status_source": "observed"
}
```

### 3.4 Episode `episode`

一段经历的摘要（L1）。派生自若干 `raw_event`。

| 专属字段 | 说明 |
| --- | --- |
| `events` | 被摘要的事件 id 数组，非空 |
| `summary` | 一段叙述 |
| `time` | `{start, end}`，可空一端 |
| `derivation` | `{producer, model_id, prompt_version, source_set_hash, depth}`，`depth` 固定 1 |
| `evidence` | `[{event_id, span, quote}]`，`quote` 必须是源文本精确子串 |
| `state` | `active` / `superseded` / `retracted`；被源事件撤回时由 M8 级联置 `retracted` |

```json
{
  "kind": "episode", "id": "ep_01J8Z3K6B2", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:memory", "model_id": "qwen3.8-max", "client_id": "dsh" },
  "source": { "type": "derived", "ref": "ev_01J8Z3K5A1" },
  "created_at": "2026-12-13T21:00:00+08:00", "effective_at": "2026-12-13T20:54:10+08:00",
  "rev": 5, "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "append_only" }, "retraction": { "policy": "soft", "key_id": "k_20261213_b" },
  "events": ["ev_01J8Z3K5A1"],
  "summary": "他催我今晚把资料包推上去，说别拖。",
  "time": { "start": "2026-12-13T20:54:10+08:00", "end": "2026-12-13T20:54:20+08:00" },
  "derivation": {
    "producer": "engine:memory", "model_id": "qwen3.8-max",
    "prompt_version": "ep-v3", "source_set_hash": "sha256:6f1c…", "depth": 1
  },
  "evidence": [
    { "event_id": "ev_01J8Z3K5A1", "span": [0, 14], "quote": "今晚把资料包推上去" }
  ],
  "state": "active"
}
```

### 3.5 Claim `claim`

谓词化的原子事实（L2）。`epistemic` 区分事实、推断、感受。

| 专属字段 | 说明 |
| --- | --- |
| `subject` / `predicate` / `object` | 三元组；`object` 可为字符串或 `{kind, value}` |
| `epistemic` | `fact` / `inference` / `felt` |
| `confidence` | 0–1 |
| `valid` | `{from, to}`，`to` 为 `null` 表示当前仍有效 |
| `status` | `active` / `superseded` / `retracted` / `sealed` |
| `derivation` / `evidence` | 同 episode |

`predicate` 分两类：`functional`（`lives_in`/`birthday`/`occupation`，同时刻只能一个真值）与
`multi`（`likes`/`dislikes`/`works_on`，可并存）。

```json
{
  "kind": "claim", "id": "cl_01J8Z3K4QD", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:memory", "model_id": "qwen3.8-max", "client_id": "dsh" },
  "source": { "type": "derived", "ref": "ev_01J8Z3K5A1" },
  "created_at": "2026-12-13T21:01:00+08:00", "effective_at": "2026-12-13T20:54:10+08:00",
  "rev": 6, "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "append_only" }, "retraction": { "policy": "soft", "key_id": "k_20261213_b" },
  "subject": "p_owner", "predicate": "prefers", "object": "夜间工作",
  "epistemic": "inference", "confidence": 0.62,
  "valid": { "from": "2026-12-13", "to": null }, "status": "active",
  "derivation": {
    "producer": "engine:memory", "model_id": "qwen3.8-max",
    "prompt_version": "cl-v4", "source_set_hash": "sha256:6f1c…", "depth": 1
  },
  "evidence": [
    { "event_id": "ev_01J8Z3K5A1", "span": [0, 20], "quote": "今晚把资料包推上去" }
  ]
}
```

### 3.6 Relationship `relationship`

关系与共享授权。

| 专属字段 | 说明 |
| --- | --- |
| `parties` | 至少两个 `{identity_id, role}` |
| `relation` | `partner` / `friend` / `family` / `colleague` / `self` |
| `shared_scope` | 允许共享的记录 kind 与字段范围，如 `["raw_event.text","claim"]` |
| `grant_ids` | 支撑该共享的授权记录 |
| `since` | 关系开始时间 |

```json
{
  "kind": "relationship", "id": "rel_01J8Z3K7C3", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "user", "model_id": null, "client_id": "dsh" },
  "source": { "type": "told", "ref": "ev_01J8Z3K5A1" },
  "created_at": "2026-12-13T09:10:00+08:00", "effective_at": "2025-07-01T00:00:00+08:00",
  "rev": 7, "schema_version": 1,
  "visibility": { "scope": "shared", "principals": ["idn_01J8Z3K4Z9", "idn_PARTNER"] },
  "modify": { "policy": "append_only" }, "retraction": { "policy": "none" },
  "parties": [
    { "identity_id": "idn_01J8Z3K4Z9", "role": "self" },
    { "identity_id": "idn_PARTNER", "role": "partner" }
  ],
  "relation": "partner",
  "shared_scope": ["raw_event.text", "episode", "claim"],
  "grant_ids": ["au_01J8Z3KBG7"],
  "since": "2025-07-01"
}
```

### 3.7 Persona Delta `persona_delta`

人格追加链的一环。

| 专属字段 | 说明 |
| --- | --- |
| `version` | 人格版本号，从 1 递增 |
| `parent_hash` | 上一版渲染结果的哈希，链式 |
| `applied` | `false` 表示被否决，仍留在链上 |
| `changes[]` | `{op, path, value, reason, evidence, since_version}` |
| `promotion` | `{from: "feeling", episodes: n, span_days: d}`，感受升格为特质时必填 |

```json
{
  "kind": "persona_delta", "id": "pd_01J8Z3K8D4", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:persona", "model_id": "qwen3.8-max", "client_id": "dsh" },
  "source": { "type": "derived", "ref": "ep_01J8Z3K6B2" },
  "created_at": "2026-12-13T21:02:00+08:00", "effective_at": "2026-12-13T21:02:00+08:00",
  "rev": 8, "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "append_only" }, "retraction": { "policy": "soft", "key_id": "k_20261213_b" },
  "version": 7, "parent_hash": "sha256:9ab2…", "applied": true,
  "changes": [
    { "op": "add", "path": "traits.patience", "value": 0.55,
      "reason": "连续三期对同一类事保持耐心", "evidence": ["ep_01J8Z3K6B2"],
      "since_version": 7 }
  ],
  "promotion": { "from": "feeling", "episodes": 3, "span_days": 21 }
}
```

### 3.8 Stance `stance`

对某个话题的立场，和 `claim` 的区别是：立场有理由和有效期，允许被推翻。

| 专属字段 | 说明 |
| --- | --- |
| `topic` | 话题键 |
| `position` | 立场文本 |
| `rationale` | 为什么这么站 |
| `evidence` | 支撑事件/断言 id |
| `valid` | 有效期 |

```json
{
  "kind": "stance", "id": "st_01J8Z3K9E5", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:cognition", "model_id": "qwen3.8-max", "client_id": "dsh" },
  "source": { "type": "derived", "ref": "cl_01J8Z3K4QD" },
  "created_at": "2026-12-13T21:03:00+08:00", "effective_at": "2026-12-13T21:03:00+08:00",
  "rev": 9, "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "append_only" }, "retraction": { "policy": "soft", "key_id": "k_20261213_b" },
  "topic": "熬夜",
  "position": "反对他熬夜，但只在他第二天有正事时说",
  "rationale": "说过很多次，他改不了；只在关键节点讲才有用",
  "evidence": ["cl_01J8Z3K4QD", "ep_01J8Z3K6B2"],
  "valid": { "from": "2026-11-01", "to": null }
}
```

### 3.9 Task `task`

跨实例可领取的任务，带租约与栅栏。

| 专属字段 | 说明 |
| --- | --- |
| `goal` | 任务目标 |
| `state` | `open` / `leased` / `running` / `done` / `failed` / `cancelled` |
| `lease` | `{holder, fence, expires_at}`，无租约时 `null` |
| `progress` | 进度条目数组 |
| `origin_event` | 由哪条事件发起 |

```json
{
  "kind": "task", "id": "tk_01J8Z3KAF6", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "user", "model_id": null, "client_id": "chat" },
  "source": { "type": "told", "ref": "ev_01J8Z3K5A1" },
  "created_at": "2026-12-13T20:54:30+08:00", "effective_at": "2026-12-13T20:54:30+08:00",
  "rev": 10, "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "patchable" }, "retraction": { "policy": "none" },
  "goal": "把审查资料包推到 origin/main",
  "state": "running",
  "lease": { "holder": "ins_01J8Z4A1", "fence": 12, "expires_at": "2026-12-13T22:00:00+08:00" },
  "progress": [
    { "at": "2026-12-13T20:56:00+08:00", "note": "提交 7bdf3185，已推送" }
  ],
  "origin_event": "ev_01J8Z3K5A1"
}
```

### 3.10 Authorization `authorization`

授权记录。**唯一权威来源是这份记录，进程内变量不作数。**

| 专属字段 | 说明 |
| --- | --- |
| `grant_epoch` | **grant 级**授权世代，每份授权自己递增；与 owner 级 `identity.auth_epoch` 分开 |
| `grantee` | `{identity_id, instance_id?}` |
| `scope` | 允许的动作与数据范围 |
| `purpose` | 为什么授权（给审计看） |
| `state` | `pending` / `active` / `revoked` / `expired`；撤销只作用于这一份 grant，不存在全局 revoked 布尔 |
| `issued_at` / `revoked_at` / `revoked_by` | 时间与撤销者 |

```json
{
  "kind": "authorization", "id": "au_01J8Z3KBG7", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "user", "model_id": null, "client_id": "dsh" },
  "source": { "type": "told", "ref": "ev_01J8Z3K5A1" },
  "created_at": "2026-12-13T09:15:00+08:00", "effective_at": "2026-12-13T09:15:00+08:00",
  "rev": 11, "schema_version": 1,
  "visibility": { "scope": "system", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "patchable" }, "retraction": { "policy": "none" },
  "grant_epoch": 3,
  "grantee": { "identity_id": "idn_PARTNER", "instance_id": "ins_01J8Z4B2" },
  "scope": ["relationship.read", "episode.read", "claim.read"],
  "purpose": "伴侣查看共同经历摘要",
  "state": "active",
  "issued_at": "2026-12-13T09:15:00+08:00",
  "revoked_at": null, "revoked_by": null
}
```

### 3.11 Retraction `retraction`

撤回事务。**先落意图，再做清理，最后记完成。**

| 专属字段 | 说明 |
| --- | --- |
| `target` | `{kind, id}` |
| `mode` | `soft`（逻辑撤回，保留可显式取回）/ `seal`（硬封存，销毁密钥） |
| `state` | `pending` / `revoking` / `withdrawn` / `destroying` / `destroyed` / `failed` / `superseded` |
| `key_id` | 要销毁的密钥 |
| `intent_rev` / `done_rev` | 意图写入与完成时的 revision |
| `failure` | 失败原因，成功时 `null` |

```json
{
  "kind": "retraction", "id": "rt_01J8Z3KCH8", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:governance", "model_id": null, "client_id": "dsh" },
  "source": { "type": "told", "ref": "ev_01J8Z3K5A1" },
  "created_at": "2026-12-13T21:05:00+08:00", "effective_at": "2026-12-13T21:05:00+08:00",
  "rev": 13, "schema_version": 1,
  "visibility": { "scope": "system", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "patchable" }, "retraction": { "policy": "none" },
  "target": { "kind": "raw_event", "id": "ev_01J8Z3K5A1" },
  "mode": "seal",
  "state": "withdrawn",
  "key_id": "k_20261213_a",
  "intent_rev": 12, "done_rev": 14,
  "failure": null
}
```

### 3.12 Revision `revision`

补丁日志。状态变化只追加，不回写记录正文；状态机记录的物化 `state` 可更新，但必须同时有 `op=state` 补丁。
三类可变性与 fold 规则见 [`revision-model.md`](revision-model.md)。

| 专属字段 | 说明 |
| --- | --- |
| `target` | 被修改的记录 |
| `op` | `create` / `update` / `state` / `revoke` |
| `patch` | 部分字段，支持点路径与 `数组+` 追加；`op=state` 时为 `{from,to,at,by}` |
| `prev_hash` / `hash` | 日志哈希链 |

```json
{
  "kind": "revision", "id": "rv_01J8Z3KDJ9", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:memory", "model_id": null, "client_id": "dsh" },
  "source": { "type": "system", "ref": "cl_01J8Z3K4QD" },
  "created_at": "2026-12-13T21:06:00+08:00", "effective_at": "2026-12-13T21:06:00+08:00",
  "rev": 41, "schema_version": 1,
  "visibility": { "scope": "system", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "immutable" }, "retraction": { "policy": "none" },
  "target": { "kind": "claim", "id": "cl_01J8Z3K4QD" },
  "op": "update",
  "patch": { "status": "superseded", "superseded_by": "cl_01J8Z3K5QE", "valid.to": "2026-12-13" },
  "prev_hash": "sha256:11aa…", "hash": "sha256:22bb…"
}
```

> 注意 `patch` 里的 `superseded_by` 不是信封字段，是 claim 允许扩展的专属字段（在 schema 里用 `additionalProperties: true` 于 `patch`，但 `patch` 的键必须属于 target 的合法字段集，由写入端校验）。

### 3.13 Audit `audit`

审计与决策记录：谁在什么时候做了什么判断，结论是什么。

| 专属字段 | 说明 |
| --- | --- |
| `action` | `authorize` / `revoke` / `retract` / `judge` / `invoke_external` / `restore` |
| `subject` | 被审计对象 `{kind, id}` |
| `result` | `ok` / `denied` / `irreversible` / `failed` |
| `evidence` | 证据 id 数组 |
| `decided_by` | `{actor, instance_id}` |

```json
{
  "kind": "audit", "id": "aud_01J8Z3KEK0", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:cognition", "model_id": "qwen3.8-max", "client_id": "dsh" },
  "source": { "type": "derived", "ref": "cl_01J8Z3K4QD" },
  "created_at": "2026-12-13T21:07:00+08:00", "effective_at": "2026-12-13T21:07:00+08:00",
  "rev": 42, "schema_version": 1,
  "visibility": { "scope": "system", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "immutable" }, "retraction": { "policy": "none" },
  "action": "judge",
  "subject": { "kind": "claim", "id": "cl_01J8Z3K4QD" },
  "result": "ok",
  "evidence": ["cl_01J8Z3K4QD", "cl_01J8Z3K5QE"],
  "decided_by": { "actor": "engine:cognition", "instance_id": "ins_01J8Z4A1" }
}
```

### 3.14 Sync Message `sync_message`

实例之间交换的批次。**默认只带原始事件与撤回/授权变更，不带摘要和人格状态**（见 [`protocols.md`](protocols.md)）。

| 专属字段 | 说明 |
| --- | --- |
| `message_id` | 与 `id` 相同，保留双写便于网关路由 |
| `from_instance` / `to` | 发送方；`to` 为实例 id 或 `"broadcast"` |
| `sync_seq` | 本消息在 `(from_instance → to)` 流内的序号，严格连续，从 1 开始 |
| `rev_watermark` | 发送方写到的最大 `local_rev`（含未同步 kind），用于判断 revision 洞的来源 |
| `auth_epoch` | 发送方所见的身份级授权 epoch（不是记录 revision） |
| `rev_range` | `{from, to}`，本批覆盖的 revision 区间；只用于解释洞，不作断档判据 |
| `records` | 记录数组（id + kind + rev + hash；正文走独立传输） |
| `ack` | 回执 `{stream, ack_seq, applied_rev, watermark}` |
| `conflicts` | 接收方记录的冲突摘要 |

> 三个计数不要混：`rev` 属于 owner 的记录流（允许洞）、`sync_seq` 属于发送流（不允许洞）、
> `ack_seq` 属于接收方。断档只按 `sync_seq` 判断，续传用 `ack.applied_rev`。详见
> [`protocols.md`](protocols.md) §3 与 [`protocol-tests/sync-cursor.mjs`](protocol-tests/sync-cursor.mjs)。

```json
{
  "kind": "sync_message", "id": "sy_01J8Z3KFL1", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:protocol", "model_id": null, "client_id": "dsh" },
  "source": { "type": "system", "ref": null },
  "created_at": "2026-12-13T21:08:00+08:00", "effective_at": "2026-12-13T21:08:00+08:00",
  "rev": 43, "schema_version": 1,
  "visibility": { "scope": "system", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "immutable" }, "retraction": { "policy": "none" },
  "message_id": "sy_01J8Z3KFL1",
  "from_instance": "ins_01J8Z4A1",
  "to": "ins_01J8Z4B2",
  "sync_seq": 41,
  "rev_watermark": 43,
  "auth_epoch": 3,
  "rev_range": { "from": 38, "to": 43 },
  "records": [
    { "kind": "raw_event", "id": "ev_01J8Z3K5A1", "rev": 38, "hash": "sha256:33cc…" },
    { "kind": "retraction", "id": "rt_01J8Z3KCH8", "rev": 43, "target_id": "ev_01J8Z3K5A1", "hash": "sha256:44dd…" }
  ],
  "ack": { "stream": "ins_01J8Z4B2", "ack_seq": 40, "applied_rev": 37, "watermark": 40 },
  "conflicts": []
}
```

### 3.15 External Action `external_action`

一次对外部世界的动作（发消息、调工具、写别的服务）。**独立记录类型，不是 `task` 的子结构**：
task 记「谁在做」，external_action 记「做了什么、做到哪一步、能不能收回」。

| 专属字段 | 说明 |
| --- | --- |
| `action` | 动作名，如 `send_message`、`shell.exec` |
| `args_hash` | 参数规范化后的哈希；参数本身不落盘 |
| `idempotency_key` | 幂等键；同一键只执行一次，重试沿用 |
| `state` | `proposed` / `sent` / `succeeded` / `failed` / `irreversible` |
| `sent_at` / `completed_at` | 发出与结束时间 |
| `irreversible_reason` | 已经可能执行、无法撤销时的原因；非空表示**不许标成已取消** |

```json
{
  "kind": "external_action", "id": "xa_01J8Z3M0Q1", "owner": "idn_01J8Z3K4Z9",
  "creator": { "instance_id": "ins_01J8Z4A1", "actor": "engine:cognition", "model_id": "qwen3.8-max", "client_id": "dsh" },
  "source": { "type": "derived", "ref": "cl_01J8Z3K4QD" },
  "created_at": "2026-12-13T21:09:00+08:00", "effective_at": "2026-12-13T21:09:00+08:00",
  "rev": 44, "schema_version": 1,
  "visibility": { "scope": "private", "principals": ["idn_01J8Z3K4Z9"] },
  "modify": { "policy": "patchable" }, "retraction": { "policy": "none" },
  "action": "send_message",
  "args_hash": "sha256:9f9f…",
  "idempotency_key": "xa-key-0001",
  "state": "sent",
  "sent_at": "2026-12-13T21:09:05+08:00",
  "completed_at": null,
  "irreversible_reason": null
}
```

---

## 4. 写入权矩阵

| 记录 | 唯一写入模块 | 其他模块怎么改 |
| --- | --- | --- |
| `identity` | M1 身份核心 | 只能提交命令，由 M1 追加新版本 |
| `instance` | M1 | 注册/退役都走 M1 |
| `raw_event` | M2 事件账本 | 不可改；状态迁移走 revision 补丁，由 M2 写 |
| `episode`、`claim` | M3 记忆引擎 | M4 提交纠错/裁决命令，M3 落记录 |
| `revision` | M3 存储服务 | 所有模块的补丁都由存储服务代写 |
| `stance` | M4 认知引擎 | 不直接改，走新版本 |
| `persona_delta` | M5 人格成长 | 不直接改，被否决就追加 `applied:false` |
| `relationship` | M6 关系系统 | 共享范围变化由 M6 追加 |
| `authorization` | M8 治理 | M6 只申请，不写授权 |
| `retraction` | M8 | 只由治理发起 |
| `audit` | M8 | 其他模块提交审计事件 |
| `task` | M7 协议层（租约/交接） | 业务模块提交进度 |
| `external_action` | M8 治理（发起与状态） | 业务模块只能提交 `proposed`；M7 提交 `sent`/`succeeded`/`failed` 回执 |
| `sync_message` | M7 | 无 |

**结论**：任何记录只有一个模块能写；跨模块一律通过命令接口（见 §4 表「命令」列）。这样不存在"两个模块同时拥有最终写入权"。

---

## 5. 可变性与撤回规则

| 记录 | `modify.policy` | 允许的迁移 | `retraction.policy` |
| --- | --- | --- | --- |
| identity | append_only | 追加版本；`status` 可改 | none |
| instance | patchable | 心跳、状态、栅栏 | none |
| raw_event | immutable | 正文不可改；可读性由 `retraction` 派生，不写回本记录；`occurred`→`failed` 属例外且必须审计 | seal |
| episode | append_only | 只有撤回 | soft |
| claim | append_only | `status` 走补丁；`valid.to` 走补丁 | soft |
| relationship | append_only | 共享范围收紧可追加 | none |
| persona_delta | append_only | 只有 `applied` 不可改，只能追加新 delta | soft |
| stance | append_only | `valid.to` 走补丁 | soft |
| task | patchable | 状态机、租约 | none |
| external_action | patchable | `proposed`→`sent`→`succeeded`/`failed`/`irreversible`；终态不回退 | none |
| authorization | patchable | 只能 `active`→`revoked`，不可逆 | none |
| retraction | patchable | 状态机，不可回退 | none |
| revision | immutable | 无 | none |
| audit | immutable | 无 | none |
| sync_message | immutable | 无 | none |

**只能追加的**：identity 版本、raw_event、episode、claim 的正文与证据、persona_delta、stance、revision、audit。
**允许改字段的**：instance、task、authorization、retraction，且都只能沿状态机单向走；每次改必须同时追加
`op=state` 的 revision 补丁（[`revision-model.md`](revision-model.md) §2.3），迁移合法性见
[`state-transitions.md`](state-transitions.md)。

---

## 6. 作用域与可见性

| scope | 谁可读 | 用在哪些记录 |
| --- | --- | --- |
| `private` | owner 本人及其已授权实例 | 默认；raw_event、episode、claim、persona_delta、stance、task |
| `shared` | `principals` 列出的身份，且必须有 `active` 的 authorization 覆盖 | relationship、被明确共享的 episode/claim |
| `system` | 本身份的治理组件 | instance、authorization、retraction、audit、sync_message |

**共享必须逐条授权**：`visibility.scope = shared` 只是声明，读取端还要查 `authorization` 里
`grantee`、`scope`、`epoch`、`state = active` 四项同时满足。缺一项拒读，不降级、不模糊匹配。

**私人记忆隔离**：不同身份的 `private` 记录之间没有任何读取路径；哪怕两个身份同名、同模型、同客户端，
也拿不到对方的记录。这条在 [`security-and-governance.md`](security-and-governance.md) §1 有验收用例。

---

## 7. 版本与迁移

- 每条记录带 `schema_version`，读取端遇到更高版本：已知字段正常解析，未知字段进 `extra`。
- 迁移是显式脚本：`migrations/NNNN-<name>.mjs`，每次迁移写一条 `audit`，迁移本身作为一次 revision，
  可以用 `fold(asOfRev)` 回滚。
- **当前实现状态**：迁移执行器尚未实现（`AC-P2-07`，见 [`risk-register.md`](risk-register.md) R-07）；
  本阶段的 Schema 全部为 `schema_version: 1`。

---

## 8. 与既有实验层的映射

| 本模型 | continuity-lab 现有 | 差异 |
| --- | --- | --- |
| `raw_event` | `layer2.mjs` 的 event | 新增 `causal_parent`、`status_source`、`visibility` |
| `episode`/`claim` | 实验层没有 | 来自 `identity-continuity` 包，字段基本一致 |
| `authorization` | `auth.json` + 日志双写 | 改成单一 append-only 日志为权威（见安全文档 §5 L1） |
| `retraction` | `withdraw()` 状态机 | 状态名对齐为 `pending/revoking/withdrawn/failed` |
| `revision` | `rev.log` | 同一概念，补 `prev_hash`/`hash` 链式校验 |
| `task` | 租约 + fencing | 加 `origin_event` 与跨实例交接 |
| `sync_message` | 无 | 新设计，实验层只有 `remote-fence.mjs` 原型 |

---

## 9. 一致性检查清单

改这份文件时必须同步检查：

1. `schemas/records.schema.json` 的 14 个分支与本文件 §3 的字段一一对应。
2. 写入权矩阵（§4）与 [`architecture.md`](architecture.md) 的模块表一致。
3. `modify.policy` / `retraction.policy`（§5）与 [`security-and-governance.md`](security-and-governance.md) 的撤回矩阵一致。
4. 所有示例能被 `schemas/validate.mjs` 校验通过。
5. 新增字段必须有默认值或 `null` 语义，不能出现"有时有有时没有"。
