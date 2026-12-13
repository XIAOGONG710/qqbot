# 项目总览：AI 身份连续性

基线提交 `6c87675b`。本文件只陈述仓库里能核对的现状，不写愿景。

## 1. 项目目标

让同一个「她」在不同设备、不同进程、不同模型之间保持同一个人：记忆能被确认、能撤回、能跨实例一致，崩溃和并发不会让身份状态撕裂。全部先在实验层验证，**当前不接入生产运行时**。

## 2. 当前总体架构

```
实验层（experiments/continuity-lab/）        生产层（packages/bot/，未接入）
┌──────────────────────────────┐            ┌──────────────────────────┐
│ layer2.mjs  事件/确认/撤回/授权/租约/外部动作 │            │ memory/*  现有记忆、审计、隐私 │
│ store2.mjs  分片追加日志 + 文件锁 + 快照     │  ✗ 无引用  │ emotion/ life/ social ...    │
│ remote-fence.mjs  跨机 fencing 原型        │            │                              │
└──────────────┬───────────────┘            └──────────────────────────┘
               │ 只依赖 node:fs / node:crypto
        test/*.test.mjs  93 项（合成数据，不读真实角色）
        bench/*.mjs      性能基准
```

设计原则（第三阶段审计后定稿）：实验目录可整体删除；不 import 生产模块；不读写 `characters/`；所有正文加密落盘，撤回销毁密钥。

## 3. 八大核心系统

| # | 系统 | 职责 | 实现位置 |
| --- | --- | --- | --- |
| 1 | 分片事件存储 | 追加式分片日志、512 条/片、快照与校验 | `experiments/continuity-lab/lib/store2.mjs` |
| 2 | 状态重放 | 由事件重建条目状态、revision、授权摘要 | `lib/layer2.mjs` `#buildState` |
| 3 | 共同确认 | 事件提议、确认、争议、证据引用 | `lib/layer2.mjs` `propose/confirm/dispute` |
| 4 | 撤回与隐私 | intent→销毁密钥/密文→done 状态机，幂等清理 | `lib/layer2.mjs` `withdraw/#destroy/#recoverPending` |
| 5 | 版本权威与恢复 | `rev.log` 权威、meta 校验、损坏重建 | `lib/layer2.mjs` `#metaRev/#logRev/#repairMeta` |
| 6 | 授权持久化 | 单调 epoch、撤销优先、迟到授权丢弃 | `lib/layer2.mjs` `auth/acceptGrant/revokeActor` |
| 7 | 租约与 fencing | 任务租约、过期回收、旧持有者提交被拒 | `lib/layer2.mjs` `claimTask/submitResult`、`lib/remote-fence.mjs` |
| 8 | 外部动作事务 | begin 持久化、commit 查授权、irreversible 记录 | `lib/layer2.mjs` `beginExternal/commitExternal` |

横切基础设施：文件锁 `withLock`（pid 存活 + 30s 超龄回收）、确定性竞争屏障 `SC_TX_PAUSE`、崩溃注入 `SC_CRASH_AT`。

## 4. 依赖关系

- 1 ← 2 ← 3/4/5/6/7/8：所有上层都通过 `ShardedStore` 读写，不直接碰文件。
- 6 是 3/4/7/8 的前置：写事务在锁内、紧邻写之前查授权。
- 5 只依赖 1 的文件布局；7 的 `remote-fence` 独立于 1/2（纯哈希链原型）。
- 测试与基准只依赖 `lib/`，不依赖生产代码。

## 5. 当前完成度

| 能力 | 状态 |
| --- | --- |
| 单机多进程一致性 | 已验证（20 进程并发、确定性屏障） |
| 崩溃恢复（进程被 SIGKILL） | 已验证（7 个崩溃点） |
| 撤回不可复活 | 已验证（重启、副本、换模型、备份过滤） |
| 授权持久化 | 已验证（四场景 + 20 进程并发） |
| 外部动作幂等与 irreversible | 已验证 |
| 跨机（多机器）一致性 | 未验证（只有同机多进程与纯算法原型） |
| 掉电持久性 | 未验证（无 fsync） |
| 增量快照/增量索引 | 未实现 |

## 6. 已完成的研究阶段

| 阶段 | 主题 | 报告 | 提交 |
| --- | --- | --- | --- |
| 1 | 身份连续性架构研究 | `docs/design/2026-12-13-continuity-research.md` | `8a0e8312` |
| 2 | 共同确认层 | `docs/design/2026-12-13-shared-confirmation.md` | `bf77c799` |
| 3 | 生产接入前审计 | `docs/design/2026-12-13-continuity-audit-staging3.md` | `177a1c5a` |
| 4 | 缺陷修复与性能优化 | `docs/design/2026-12-13-continuity-stage4-report.md`、`…-protocol.md` | `bfc2b580` |
| 5 | 事务安全与权限持久化 | `docs/design/2026-12-13-continuity-stage5-report.md` | `16f53342` |
| 6 | 最终一致性与安全审计 | `docs/design/2026-12-13-continuity-stage6-report.md` | `6c87675b` |

## 7. 尚未解决的问题

1. 掉电（非进程崩溃）持久性未验证，无 fsync；可能出现 revision 空号，不会倒退。
2. 跨机一致性未落地：需要共享存储或事件同步通道，仓库里只有同机原型与 `remote-fence.mjs` 算法原型。
3. 首载全量重放：10 万条 1.9–2.0s；快照全量写 0.5s；内存随条目线性（100k 约 232MB）。
4. 30s 超龄锁回收可能误抢长事务（现实写事务 <1s）。
5. `auth.json` 与日志双写非原子，极端崩溃下审计链可能缺一条。
6. 长期不写的实例不会主动收尾未完成撤回（靠启动/下一次写触发）。
7. 外部动作 irreversible 只能记录，无法撤销已发生副作用。

## 8. 生产接入状态

- 未接入。`packages/bot/` 无任何对 `experiments/continuity-lab/` 的引用。
- D4（`understanding.ts` 撤回改墓碑、去掉 100 条截断、文件加 revision）只有方案，未动生产代码。
- 生产接入需杜旭涛批准，本阶段边界明确禁止。

## 9. 重要文件路径

| 文件 | 内容 |
| --- | --- |
| `experiments/continuity-lab/README.md` | 实验目录说明 |
| `experiments/continuity-lab/lib/layer2.mjs` | 主实现（754 行） |
| `experiments/continuity-lab/lib/store2.mjs` | 分片存储与锁（234 行） |
| `experiments/continuity-lab/lib/remote-fence.mjs` | 跨机 fencing 原型 |
| `experiments/continuity-lab/lib/layer.mjs`、`store.mjs` | 第二阶段旧实现（保留对照） |
| `experiments/continuity-lab/test/*.test.mjs` | 93 项测试 |
| `experiments/continuity-lab/test/helpers/worker.mjs` | 子进程 worker（崩溃/竞争注入） |
| `experiments/continuity-lab/bench/stage6-perf.mjs` | 性能基准 |
| `docs/design/2026-12-13-continuity-stage6-report.md` | 第六阶段完整报告 |
| `docs/review-package/identity-continuity/` | 新记忆架构独立包（设计 v1.2、Schema、参考实现、73 条数据、50 条断言） |
| `packages/bot/src/memory/` | 现有生产记忆模块（未接入，供对照） |

## 10. 对应提交

- 实验与报告基线：`6c87675b`
- 资料包：本目录所在提交（`git log -1 --format=%h -- docs/review-package/`）
- 完整链路：`8a0e8312 → bf77c799 → 177a1c5a → bfc2b580 → 16f53342 → 6c87675b`
