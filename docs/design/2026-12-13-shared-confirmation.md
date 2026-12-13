# 共享确认层：多实例下的记忆一致性（第二阶段）

日期：2026-12-13。范围：合成实验，`experiments/continuity-lab/`。不接入运行时，不读真实角色资料，可整目录删除回退。

## 0. 结论先说（已证实 / 未验证 / 失败 / 阻塞）

**已证实（合成数据、单机文件日志、真跑通过）**

- 同一事件被三个实例分别提炼，三条解释并存，互不覆盖（测试 1、2）。
- 未经用户确认的推断进不了共同事实视图（测试 3）。
- 用户确认才生效，重复确认幂等，改口产生版本 2 且旧版留历史（测试 4、11）。
- 撤回后新实例重读、换 actor 重读，都拿不到（测试 5）；撤回原始事件会沿证据链让派生候选一起失效（测试 5b）。
- 只有 intent 没有 commit 的写入不可见，且能被识别为 abandoned（测试 7）。
- 同 actor 20 次并发提交只落一条（测试 6）；撤回之后并发确认 5 次全部被拒（测试 10）。
- 不同 owner 的 private 记忆互相读不到（测试 9）。
- 模型实例调 `confirm` 直接抛 `PermissionError`，改不成共同事实（测试 8）。

**未验证**

- 真实多进程 / 多机并发（本实验是单进程多实例 + 文件锁；跨机没测）。
- 真实模型参与提炼时的冲突质量（实验里 claim 是人写的合成文本）。
- 接入 Hindsight / owner-bank 之后的实际读写行为。
- 性能与日志增长（现在每次读都全量重放）。

**失败 / 实验中发现并修复**

- 第一版 `withdraw` 只认记忆 id，不认事件 id，导致「撤回原始事件」直接抛错——这是证据链传播的前提，已修（`lib/layer.mjs` 的 `withdraw`）。
- 第一版 `read` 把 `disputed` 条目按原状态过滤掉，冲突看不见——改成 `disputed` 按 `candidate` 可见性放行，仅在输出上标状态。

**阻塞**

- 真正的多环境（她的项目和这边不是一台机器）需要事件层同步，本仓库没有这条通道；本轮只在单机验证了确认层本身。

## 1. 状态模型

```mermaid
stateDiagram-v2
    [*] --> observed: appendEvent（原始经历）
    observed --> extracted: extract（实例独立提炼）
    observed --> candidate: propose + evidence
    extracted --> candidate: 补证据（需重新 propose）
    candidate --> confirmed: confirm（仅 user）
    candidate --> disputed: 同 key 不同值
    confirmed --> disputed: 模型提出不同值（原确认保留）
    confirmed --> confirmed: confirm 新值（旧版 superseded）
    candidate --> superseded: 被确认版本取代
    confirmed --> superseded: 新版本确认
    observed --> withdrawn: withdraw（仅 user / owner）
    candidate --> withdrawn: withdraw
    confirmed --> withdrawn: withdraw
    disputed --> confirmed: 用户裁决其中一值
    disputed --> withdrawn: withdraw
    withdrawn --> [*]
```

规则：

1. `extracted` 是模型自己的认知，**不是**共同事实；读得到，但不进 `shared()`。
2. `candidate` 必须有至少一个未撤回的原始事件做证据，否则 `propose` 抛 `StateError`。
3. `confirmed` 只能由 `actor === 'user'` 写入；模型调 `confirm` 抛权限错，不做静默降级。
4. 同 key 新确认 supersede 旧确认，旧版保留为 `superseded`，版本号继续递增。
5. 同 key 出现不同值：不投票、不选一个——两边都标 `disputed`，原确认仍可读，等用户裁决。
6. `withdrawn` 是终态，撤回写 tombstone（target + 理由 + 时间 + 操作者），不物理删。
7. 证据链撤回：任一派生记忆的证据事件被撤回，该记忆读时失效（`tainted`）。

## 2. 数据结构（JSON 示例）

事件（append-only）：

```json
{
  "type": "event",
  "id": "6f1c…",
  "source": "chat",
  "text": "她说周末想去看海，但可能下雨",
  "owner": "user",
  "audience": "shared",
  "at": "2026-12-13T10:00:00.000Z",
  "txn": "txn_…"
}
```

候选（有证据）：

```json
{
  "type": "memory",
  "op": "propose",
  "id": "a93e…",
  "key": "weekend.plan",
  "value": "去看海",
  "status": "candidate",
  "actor": "mengyao",
  "evidence": ["6f1c…"],
  "audience": "shared",
  "owner": "mengyao",
  "at": "2026-12-13T10:01:00.000Z"
}
```

确认（带版本与来源）：

```json
{
  "type": "memory",
  "op": "confirm",
  "id": "c71b…",
  "key": "weekend.plan",
  "value": "去看海",
  "status": "confirmed",
  "actor": "user",
  "evidence": ["6f1c…"],
  "audience": "shared",
  "owner": "user",
  "supersedes": "a93e…",
  "reason": "她亲口确认",
  "at": "2026-12-13T10:02:00.000Z"
}
```

撤回（tombstone）：

```json
{
  "type": "withdraw",
  "id": "w2…",
  "target": "c71b…",
  "actor": "user",
  "reason": "她说不算数了",
  "at": "2026-12-13T10:05:00.000Z"
}
```

## 3. 冲突处理规则

| 情形 | 处理 | 谁能裁决 |
| --- | --- | --- |
| 两个实例对同一事件给出不同解释 | 都留 `extracted`，不合并 | 无人自动裁决，只作为参考 |
| 两个候选同 key 不同值 | 都标 `disputed` | 用户 |
| 已有确认，模型提出不同值 | 新值标 `disputed`，原确认保留 | 用户 |
| 用户改口 | 新确认 supersede 旧版，版本 +1 | 用户 |
| 证据被撤回 | 派生记忆整体失效，不再参与冲突判定 | 用户 |
| 摘要与原始证据不一致 | 摘要只能 `propose`，不能 `confirm`；证据可回查 | 用户 |

原则一句话：**冲突不消解，只标注；确认权只在用户；模型只能提议。**

## 4. 撤回与权限隔离验证矩阵

| 场景 | 结果 | 测试 |
| --- | --- | --- |
| 撤回后重启 | 读不到 | 5 |
| 撤回后换模型/换 actor | 读不到 | 5 |
| 旧摘要重新引入已撤回内容 | 证据链失效，派生一起被屏蔽 | 5b |
| 不同人物私人记忆串读 | 读不到（audience 过滤） | 9 |
| 并发绕过撤回（撤回后并发 confirm） | 5 次全部抛 `StateError` | 10 |
| 模型越权确认 | 抛 `PermissionError` | 8 |

## 5. 事务一致性

写入是两阶段：先写 `intent`，再写 `commit`，读时只认 commit。中断在两步之间 → 记录不可见，读出来是 `abandoned`，可以人工重放或直接丢弃，不会出现「改了一半」的记忆。

并发用两把锁：进程内同步调用天然串行，跨实例用 lock 文件（`openSync(..., 'wx')` + 重试），写完删锁。幂等靠内容派生的 id（actor + key + value + evidence），重复提交返回已有 id。

没做的：WAL 之外的崩溃恢复策略、日志压缩、跨机复制。这些是已知缺口，不是「以后再说」的托词。

## 6. 合成测试

命令：`cd experiments/continuity-lab && node --test test/*.test.mjs`

结果（2026-12-13，本机）：**tests 12 / pass 12 / fail 0 / skip 0**。

覆盖：三实例同事件、三解释并存、未确认不入共同事实、确认与改口版本、撤回后重启/换模型、撤回沿证据传播、并发不重复、半提交不可见、错误摘要不能覆盖、私人不串读、撤回后并发确认全拒、重复确认幂等。

**关于此前的覆盖缺口，明确说清楚：**

- 行为基线 `packages/bot/test/baseline/snapshots/` 的 39 个场景用的是**假模型**（pipeline 里的固定生成），验证的是管线行为，不是真实模型行为；本轮没有改变这一点。
- 审查报告第 1–7 项写成的 32 条断言目前仍是 `test.skip`，没有真跑。其中「撤回/换人后仍读旧派生」「重启标记残留」「纠正原文失效」这三条正是本轮研究的核心问题——本实验给的是**合成环境下的可运行答案**，不等于本仓库运行时已经修好。真要修，得改 `packages/bot` 的读路径，那属于会改变她言行的修改，要用户点头。

## 7. 与现有模块的对应

我按本仓库实际分层对应；如果姐说的「八大核心模块」是另一套划分，给我清单我重排。

| 模块 | 位置 | 确认层落点 |
| --- | --- | --- |
| 角色资料 | `characters/` | 不进确认层，作为只读设定 |
| 世界账本 | `packages/world` | 事件层（已有单写者 + 半提交问题） |
| 记忆 | `packages/bot/src/memory/owner-bank.ts` | 记忆层：bank 内条目加 status/evidence/audience |
| 生活与理解 | `packages/bot/src/life/{traces,understanding}.ts` | 已有 tentative/withdrawn，补 evidence 与 confirm |
| 社交与桌面 | `packages/bot/src/...`（desktop/outbox） | 读路径统一走 audience 过滤 |
| 桥接 | `packages/chat-bridge` | 事件来源；幂等键 |
| DSH 插件 | `dsh-plugins/`（memory/schedule/preset） | 展示层，只读确认后的视图 |
| 工具 | `packages/character-tools` | 不涉及 |

## 8. 对现有方案的修改建议

1. **把「用户确认」做成一等状态**，不是靠提示词里写「她说过」来隐式判断。`understanding.ts` 现在有 tentative/corrected/withdrawn，缺 `confirmed` 和 `evidence`。
2. **所有派生记忆带证据引用**（事件 id 或消息 id），没有引用的摘要不得入库。这条能直接堵住「旧摘要重新引入已撤回内容」。
3. **撤回写 tombstone，不物理删**；读路径统一检查 tombstone，且沿证据链传播。
4. **读路径统一收口**：现在归属靠「当前持有者」推断，是事故根因；改成显式 `audience`，调用方不许自己过滤。
5. **冲突保留不合并**：同 key 多值就标 disputed，展示层原样给出，不做「取最新」。
6. **记忆层按 key 串行 + 内容派生 id**，防并发重复与半提交。

## 9. 没做和做不了的

- 跨机同步、真实多进程压测、真实模型参与的冲突质量：未验证。
- 接入运行时：没接，按边界不动运行代码、不动角色资料。
- 生产环境验证：没有。以上全部是合成实验，不能当线上结论用。
