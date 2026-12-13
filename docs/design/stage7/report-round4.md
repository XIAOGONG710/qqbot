# 第七阶段 · 第四轮修复报告（候选版本）

- 日期：2026-12-13
- 起始提交：`2fc2501a`（审计提交，main 上）
- 第三轮被审基线：`e0ec2a58`
- 本轮范围：只改 `docs/design/stage7/`；生产代码、`life/understanding.ts`、角色资料、长期记忆、聊天档案、审计原件未动
- 停在哪一级：**G0、G1 完成；G2 完成单进程部分；G3 未启动**

## 0. 先复现

`node docs/design/stage7/protocol-tests/v4/repro-round3.mjs`（直接加载第三轮 `sync-cursor.mjs`，只读）：

```text
A03-1 正文不同、哈希相同: true
A03-2 授权状态不同、哈希相同: false
A03-3 canonical 键按 kind 固定顺序而非排序: {"kind":"claim","id":"c1","rev":1,"target_id":"e1","epoch":1,"state":"active"}
A03-4 只覆盖 6 个字段，grant_epoch/accepted/payload 不在内: {...}
A03-5 同对象不同键序的哈希相同: true
A03-6 第四轮 canonicalValue 键序: true
```

第一条就是 A03 的核心：正文改了，第三轮的哈希不变。第二、三组对照（授权往返、同 ID 同 rev 不同正文、冲突后续拉）在 `wire.test.mjs`、`ledger.test.mjs`、`cursor.test.mjs` 里各有一组，第四节按 C 编号列出。

## 1. 本轮新增的测试与实现

| 文件 | 作用 |
| --- | --- |
| `v4/hash.mjs` | 规范化字节 + SHA-256 + 正文承诺 + 批次承诺 + 回执承诺 |
| `v4/wire.mjs` | 唯一线上形状 `stage7.wire/1`，payload 原样携带，平铺字段一致性校验，缺字段拒收 |
| `v4/cursor.mjs` | 发送端（seq 连续、重发、换代次）+ 接收端（连续确认、重复/断档/冲突、快照重启） |
| `v4/ledger.mjs` | 单写权威账本：`op=create/update/state/retract`，幂等键、授权、预期版本同一事务；快照按日志前缀投影 |
| `v4/lifecycle.mjs` | 生命周期边表（状态与 Schema 枚举逐一对应） |
| `v4/contract.md` | G0 契约：谁能写、四种编号、冲突恢复、未开放能力 |
| `schemas/checker-mutations.test.mjs` | A13：检查器 7 个变异 + 阳性对照 |
| `schemas/consistency-check.mjs` | 追加 7 项检查（oneOf 覆盖、grant_epoch、架构非空、M8 归属、续租行、KINDS claim 字段名、授权 op=state） |

实测（Node v26.4.0）：

```text
node --test "docs/design/stage7/protocol-tests/v4/*.test.mjs"   → 38 pass / 0 fail
node --test docs/design/stage7/schemas/checker-mutations.test.mjs → 9 pass / 0 fail
node docs/design/stage7/schemas/validate.mjs                     → examples=17 rejected=0 / negatives=21 leaked=0
node docs/design/stage7/schemas/ajv-check.mjs                    → ajv=8.20.0, 17/21 一致
node docs/design/stage7/schemas/consistency-check.mjs            → OK kinds=15 stateful=6
```

## 2. 架构：单写 vs 多主

见 `v4/contract.md` §1。用同一组输入比：

| 维度 | 单写（本轮） | 多主（第三轮） | 证据 |
| --- | --- | --- | --- |
| 写入权 | 一个提交路径，冲突只可能是版本冲突 | 两个实例各写同一编号空间 | C02：只有一份条件提交成功，另一份留提案 |
| 断线可用性 | 权威离线时只能存提案，不能提交共同事实 | 两端都能提交，但要解决分叉 | C07：停在冲突批之前，重启后冲突还在 |
| 故障恢复 | 日志前缀可重放，快照切点可还原 | rev 41 双库、确认位置含义混淆 | C06：cut=0..N 全部一致 |
| 实现成本 | 账本约 230 行、测试 38 项 | 需因果前沿、跨来源编号、仲裁 | 本轮实际工时 |

**我不同意的地方**：多主不是「不能」，而是 G2 没有需求证据；若将来出现「权威长期离线仍须提交共同事实」，单写要补提案转正流程，本报告不把这条路判死。

## 3. A01–A14 逐项

| 编号 | 结论 | 依据 / 修复位置 | 回归测试 | 剩余风险 |
| --- | --- | --- | --- | --- |
| A01 | 已修 | `wire.mjs`：一种形状，payload 原样，`grant_epoch` 不再填 0，撤回目标随 payload 走 | `wire.test.mjs` 13 项：往返后版本 3、目标正确、无关记录可读 | 真实签名未实现 |
| A02 | 已修（水位路径） | `ledger.mjs`：`authorization→revoked` 提交时推进 `authEpoch`，从此低于水位的依据一律拒 | `ledger.test.mjs` C09 | 多库水位合并未实现（G3） |
| A03 | 已修 | `hash.mjs`：SHA-256 + 键排序 + 显式 null；正文承诺独立；批次与回执各自绑定 | `hash.test.mjs`；复现脚本前后对照 | 没有密钥，不算来源认证 |
| A04 | 已修 | `cursor.mjs`：`lastAppliedSeq` 只连续推进；重复/断档/冲突三态；冲突不推进确认 | `cursor.test.mjs` C04 四项 | 越过冲突的持久队列未实现 |
| A05 | 已修 | `ledger.mjs`：四种 op 统一事务；claim 用 `status`；`disputed` 进生命周期表 | `ledger.test.mjs` C05；穷举状态对 | 生产层重放路径未接 |
| A06 | 已修（夹具内） | 单写账本只有一个 rev 空间；快照按日志前缀投影 | C06 每个切点、重放、篡改检测 | 两个独立库的合并不在本轮 |
| A07 | 部分修复 | `contract.md` §1–§3 明确 M1/M3/M8 的写入权与生效点 | 文档；无运行时模块装配 | 席位/名单/授权结论没有可执行实现，属未验 |
| A08 | 已修（单库） | 快照只恢复业务内容，撤销靠日志重放追平；追平后旧授权拒写 | `ledger.test.mjs` A08 用例 | 独立可信治理源未接入，真实恢复流程未验 |
| A09 | 已修 | `lifecycle.mjs` 边表 + 穷举测试从 Schema 读枚举；迁移白名单测试保留 | `ledger.test.mjs` 穷举；`transitions.test.mjs` 4 项 | — |
| A10 | 部分修复 | 设备作为 `identity.devices[]`；`device` 在生命周期表登记 | `wire.test.mjs` 载荷透传；Schema 校验 | 设备资格校验未实现 |
| A11 | 部分修复 | `external_action` 记录、幂等键、不可逆原因；契约写明未开放真实外发 | Schema 正例/负例 | 真实对账与假工具计数未验（C10 暂缓） |
| A12 | 已修（单进程） | 发送端 outbox 重发、接收端 ack 承诺；跨端路径只有单进程模拟 | C04 四项 | 双进程未启动 |
| A13 | 已修 | 检查器追加 7 项；变异测试 7 个 + 阳性对照 + 基线 | `checker-mutations.test.mjs` 9 项 | 检查器仍是启发式，语义错误抓不到 |
| A14 | 已修 | 本轮命令与版本见 §1；旧命令未再引用失效路径 | 逐条在本机跑过 | 无 |

## 4. C01–C10 状态

| 编号 | 状态 | 说明 |
| --- | --- | --- |
| C01 | 已实测（单进程） | 授权正例往返、grant 版本保持、撤回目标禁读、无关记录可读 |
| C02 | 已实测 | 同内容幂等、异内容拒绝、两个提案只成一个 |
| C03 | 已实测 | 撤回意图提交即禁读；可重复执行到 destroyed；重复撤回拒绝 |
| C04 | 已实测 | 连续确认、重复、断档、同 seq 异内容冲突、发送端换代次 |
| C05 | 已实测 | op=create/update/state/retract；非法迁移全拒；Schema 枚举一致 |
| C06 | 已实测 | 每个切点快照 = 重放；篡改承诺被识别；旧快照追平后不复活权限 |
| C07 | 已实测（单进程） | 停在冲突批之前；重启冲突仍在；裁决后用更高版本重提 |
| C08 | 未验 | 需要真实密钥轮换与独立进程，按任务书暂缓到 G3 |
| C09 | 部分实测 | 单进程内：伪造/过期/撤销后写入均拒；真实验签未做 |
| C10 | 未验 | 没有真实工具，假工具计数也要在 G3 独立目录做 |

## 5. G0–G2

- **G0 满足**：`v4/contract.md` 定下谁写、何时生效、冲突恢复、未开放能力。
- **G1 满足（单进程）**：Schema、编码往返、迁移穷举、检查器变异都有可复跑结果；测试预期独立于白名单（穷举从 Schema 枚举出发）。
- **G2 部分满足**：C01–C07、C09 的单进程部分在隔离合成库验证；空库重放与快照切点一致；未执行的真实进程、签名、外部效果没有记为通过。
- **是否具备进入 G3**：建议可以进入准备阶段，但 G3 必须用独立进程与独立目录，C08/C09 完整验签、C10 假工具计数都留到那时。

## 6. 回退

本报告对应两个提交（见提交说明）：

1. `docs(stage7): 第四轮契约与单写夹具` — 新增 `v4/` 与测试；回退：`git revert <该提交>`。
2. `docs(stage7): 第四轮检查器变异与报告` — 改 `consistency-check.mjs`、新增变异测试与本报告；回退：`git revert <该提交>`。

逆序回退即可；两者都不影响 stage7 之外的路径。

## 7. 剩余风险（如实）

- 单写方案在权威离线时不能提交共同事实；B 只有提案。
- 检查器仍是启发式；语义错误靠人工复核。
- 快照没有增量，数据量大时重放成本随日志线性增长。
- 没有签名，哈希只证明内容一致，不证明来源。
- A07/A10/A11 只到文档与 Schema，没有运行时装配。
