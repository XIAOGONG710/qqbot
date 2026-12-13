# 审查资料包（Review Package）

给清宁的独立审查入口。目标：只读 GitHub 仓库就能判断 AI 身份连续性项目做到了什么、没做到什么、哪些结论有证据。

- 基线提交：`6c87675b`（第六阶段代码与报告，2026-12-13）
- 资料包自身提交：本目录所在提交，见 `git log -1 --format=%h -- docs/review-package/`
- 不包含：真实角色资料、QQ 号码、线上配置、原始聊天档案、任何真实私人记忆

## 怎么用

1. 先读 [`00-project-index.md`](00-project-index.md)：项目目标、架构、八大系统、完成度、文件路径与提交。
2. 再看 [`01-review-checklist.md`](01-review-checklist.md)：哪些已真验证、哪些只有合成测试、哪些没验证、风险与阻塞。
3. 想复现实验：[`03-continuity-lab.md`](03-continuity-lab.md)，命令与结果都在里面。
4. 想读历史：[`04-stage-history.md`](04-stage-history.md)，六阶段原始报告路径（原文未改写）。
5. 记忆架构（原样收录的独立包）：[`02-memory-architecture.md`](02-memory-architecture.md)、[`identity-continuity/`](identity-continuity/)；外部研究材料现状：[`05-astra-qwen.md`](05-astra-qwen.md)。

## 目录

```
docs/review-package/
├── README.md                   本文件
├── 00-project-index.md         项目总览
├── 01-review-checklist.md      审查清单（已验证/未验证/风险/阻塞）
├── 02-memory-architecture.md   「梦瑶的新记忆架构」材料（逐项核对 + 复核结果）
├── 03-continuity-lab.md        连续性实验室：源码、测试、复现与结果
├── 04-stage-history.md         六阶段报告索引
├── 05-astra-qwen.md            Astra / 千问 研究材料现状（缺失项已标明）
├── identity-continuity/        新记忆架构的完整独立包（设计、Schema、实现、数据、50 条断言）
└── assets/
    ├── continuity-lab-test-results.txt   93 项测试原始输出
    ├── stage6-perf-results.json          1万/3万/10万 性能原始输出
    ├── identity-gen.txt                  fixture 重新生成输出
    ├── identity-verify.txt               50 条断言原始输出
    └── identity-schema-check.txt         Schema 校验原始输出
```

## 材料版本

| 文件 | 版本 |
| --- | --- |
| `README.md`、`00`–`05` | 资料包自身提交（基线 `6c87675b` 状态） |
| `assets/continuity-lab-test-results.txt` | 2026-12-13 本机运行，`node --test` 全量 |
| `assets/stage6-perf-results.json` | 2026-12-13 本机运行，`stage6-perf.mjs` |
| `identity-continuity/` | 独立包 v1.2，原样收录（含 zip），本轮复核结果见 `assets/identity-*.txt` |
| 实验层源码 | `6c87675b` |
| 六阶段报告 | 各自提交，见 `04-stage-history.md` |

## 完成度

| 部分 | 状态 |
| --- | --- |
| 项目总览、审查清单 | 已完成 |
| 连续性实验室（源码、测试、bench、复现说明） | 已完成 |
| 六阶段历史报告索引 | 已完成（原文未改） |
| 新记忆架构的设计/格式/Schema/参考实现 | **已收录**，`identity-continuity/`，本轮复核可跑通 |
| 73 条合成测试数据、50 条验收断言 | **已收录**，重新生成哈希一致，50/0 全过 |
| Astra 原始报告、千问完整报告与分卷原文 | **不在本站仓库**，见 `05-astra-qwen.md` |
| 真实多机验证、掉电持久性验证 | **未做**，见 `01-review-checklist.md` |

## 复现

```bash
node --test experiments/continuity-lab/test/*.test.mjs
# tests 93 / pass 93 / fail 0 / duration ≈ 28s

node experiments/continuity-lab/bench/stage6-perf.mjs 10000,30000,100000
# 结果见 assets/stage6-perf-results.json
```

原始输出已存档在 `assets/`，命令与结果在这份资料包内自洽，不需要额外的模型额度或外部服务。

## 边界

- 只整理已有成果，没有重新执行研究。
- 没有修改生产代码、角色资料、长期记忆、原始聊天档案、生产配置。
- 缺失的材料只做标记，没有补写。
- `identity-continuity/` 是原样收录的外部产出（先只在 `.tmp/` 里、未纳入 Git），一行未改；
  复核只跑了它自带的生成与校验命令，没有替它修 bug 或补断言。
