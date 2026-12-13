# Revision 模型（第二轮统一）

- 状态：**设计**；只有 `fold` 与幂等规则在实验层有对应实现，其余未实现
- 修订原因：第一轮 `data-model.md` 同时写了「原记录不可变、状态变化追加 revision 补丁」和
  「retraction / authorization / task 有 `state` 字段可直接改」，两者冲突：按前者，retraction 的
  `state` 一旦写入就不该动；按后者，`pending → destroyed` 必然原地改。审阅时被指出，本轮统一。

## 1. 权威来源

**一条记录的当前状态 = 快照 + 该快照之后的 revision 补丁，按 rev 升序 fold 得到。**
磁盘上的记录正文只是这个结果的物化缓存，**不是**权威。任何时候都可以从日志重建，
重建结果必须与缓存逐字节一致（实验层第六阶段已用「读后重建」对比验证过这个性质，
见 `experiments/continuity-lab/test/stage5-store.test.mjs` 的 rebuild 断言）。

由此得到三条不可协商的规则：

| 规则 | 说明 |
| --- | --- |
| R1 | `rev` 只由 M3 存储服务在写事务内分配，模块不得自带 `rev`；分配与提交在同一把锁内完成 |
| R2 | `rev` 在同一 owner 内**连续**、单调、不复用；洞只可能出现在「事务回滚后号码作废」的极短窗口，且必须写 `audit` 说明 |
| R3 | 任何字段变化都追加一条 `revision` 记录；记录正文的物化副本可以在压缩时更新，但日志不删 |

> R2 与同步层的 `local_rev` 洞是两件事：同步洞来自「kind 未同步」，不是同一 owner 的 revision 编号洞。
> 同一 owner 的 revision 编号不允许有洞；同步游标允许洞，见 [`protocols.md`](protocols.md) §3。

## 2. 三类可变性

第一轮只分「immutable / patchable」，不足以表达状态机。第二轮按**谁能改、怎么改**分三类：

### 2.1 不可变记录（immutable）

`raw_event`、`episode`、`claim` 的正文与证据、`persona_anchors`、`audit`、`revision`。

- 写入后正文不变；`claim` 的状态（`active / superseded / disputed / retracted`）**不是**正文的一部分，
  它是 fold 出来的派生状态：读取时按 `revision` 里 `op=state` 的补丁计算，或按快照的 `state` 字段读。
- 需要改，就追加补丁，不碰原文。

### 2.2 补丁式记录（patchable）

`persona_delta`（追加链）、`stance`（立场随时间变）、`identity` 的 `persona_anchors` 扩展。

- 语义是「在原文上叠加」，`op=update` 的 `patch` 里只允许 `数组+` 追加或点路径替换指定字段；
- 禁止删除既有元素；撤回用 `retraction`，不用 patch 清空。

### 2.3 状态机记录（stateful）

`retraction`、`authorization`、`task`、`external_action`、`sync_ack`、`device`。

- 有 `state` 字段，且状态会多次变化；
- **每次变化都必须同时**：(a) 更新物化副本的 `state`；(b) 追加一条 `revision`，`op=state`，
  `patch={from,to,at,by}`；(c) 视情况追加 `audit`。
- 物化副本只允许改 `state` 与状态机明确列出的字段（如 `retraction.done_rev`、`task.lease.fence`），
  其他字段改了就是 bug，重建校验会发现（重建只应用日志，不看缓存）。

### 2.4 为什么不是「全部不可变」

`raw_event` 全文不可变是对的；但撤回事务的 `destroying → destroyed` 如果也走「追加一条新 retraction」，
会出现同一目标多条撤回记录、事务 id 不稳定、幂等键要重新设计。状态机记录原地改 `state`、
日志留痕，是更小的复杂度。代价是「缓存可被重建校验」，见 §4。

## 3. fold 与快照

```
fold(owner, asOfRev):
  snap = latest snapshot where snap.rev <= asOfRev
  patches = revisions where snap.rev < rev <= asOfRev, order by rev
  state = snap.state
  for p in patches:
    if p.op == 'create': state[p.target] = p.body
    if p.op == 'update': applyPatch(state[p.target], p.patch)
    if p.op == 'state': state[p.target].state = p.patch.to; state[p.target].state_history += p
  return state
```

- 快照只压缩日志，不改变语义：`fold(asOfRev)` 与逐条重放结果必须一致，这是快照的验收条件。
- 快照里的 `state` 是物化值；`state_history` 只保留最近 K 条（默认 32），更早的靠日志重放。
- 快照生成在写锁外做（读一致性由 `asOfRev` 锁定），生成期间的新写入进入下一快照。

## 4. 重建校验

每次加载后（或每 N 次写入后）抽一条记录做重建：

```
materialized = readRecord(id)
rebuilt = fold(owner, rev=materialized.rev)[id]
assert deepEqual(stripVolatile(materialized), rebuilt)
```

`stripVolatile` 去掉 `updated_at`、`cache_hit` 等不参与语义的字段。不一致时：

1. 拒绝继续写入（进入只读模式）；
2. 把不一致的 id 与两份内容哈希写 `audit`；
3. 用重建结果覆盖物化副本，再重新校验一次；仍不一致则以日志为准，人工介入。

实验层第六阶段已实现并跑过这个对比；生产未接入。

## 5. revision 与同步、缓存的关系

| 机制 | 用什么数 | 不用什么数 |
| --- | --- | --- |
| 读取新鲜度 | `rev`（本 owner） | 时间戳 |
| 缓存键 | `(owner, rev)`；缓存内容带 `rev`，回读时比对 | 进程内版本号 |
| 同步断档 | `sync_seq` | `rev` / `rev_range` |
| 断点续传 | `ack.applied_rev` | `rev_watermark`（发送方水位，可能超前） |
| 撤回生效 | 状态机状态 + `intent_rev` | 只删密钥、不改状态 |

## 6. 与第一轮的差异（逐条）

| 第一轮写法 | 第二轮 | 原因 |
| --- | --- | --- |
| 「状态变化只追加 revision，原记录不动」 | 状态机记录允许原地改 `state`，但必须同时追加 `op=state` 补丁 | 撤回/授权/任务本来就是状态机，纯追加会让事务 id 不稳定 |
| 未定义 revision 谁分配 | R1：M3 在写事务锁内分配 | 防止多实例各自编号产生分叉 |
| 未定义物化副本与日志谁为准 | 日志为准，物化副本可重建 | 支撑崩溃恢复与审计 |
| 未定义重建校验 | §4 的 fold 对比 | 让「日志为准」可验证，而不是口号 |

## 7. 已知缺口

1. 快照与日志双写不是原子的：快照写一半崩溃，日志仍在，重建会走日志，结果正确；但快照文件可能损坏，
   需要校验和与「损坏则忽略重生成」（设计有，未实现）。
2. 大 owner 的 `fold` 仍是全量重放；十万级记录需要增量索引，第七阶段只给了路线（[`implementation-roadmap.md`](implementation-roadmap.md) R7），没有实现。
3. 状态机补丁的 `patch` 字段集没有 schema 级约束，只靠写入端校验；第三轮应把每个状态机的合法字段写进 schema。
