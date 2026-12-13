# 六阶段历史报告

原始报告保留在原路径，未为了统一格式改写结论。下面只做索引与一句话摘要。

| 阶段 | 主题 | 原始文档 | 提交 |
| --- | --- | --- | --- |
| 一 | 身份连续性架构（研究笔记） | `docs/design/2026-12-13-continuity-research.md` | `8a0e8312` |
| 二 | 共同确认层（设计 + 实验） | `docs/design/2026-12-13-shared-confirmation.md` | `bf77c799` |
| 三 | 生产接入前审计 | `docs/design/2026-12-13-continuity-audit-staging3.md` | `177a1c5a` |
| 四 | 缺陷修复与性能优化 | `docs/design/2026-12-13-continuity-stage4-report.md`、`docs/design/2026-12-13-continuity-stage4-protocol.md` | `bfc2b580` |
| 五 | 事务安全与权限持久化 | `docs/design/2026-12-13-continuity-stage5-report.md` | `16f53342` |
| 六 | 最终一致性与安全审计 | `docs/design/2026-12-13-continuity-stage6-report.md` | `6c87675b` |

## 各阶段一句话

1. **第一阶段**：从现有项目实测出发，指出结构性缺陷（多实例、防漂移、私人记忆隔离），提出「一个身份 = 四件东西」的方向，并明确反对意见与未验证部分。
2. **第二阶段**：落地共享确认层的状态模型、JSON 示例、冲突规则、撤回矩阵；记录 32 条断言仍是 `test.skip`，未真跑。
3. **第三阶段**：审计实验实现与生产接入面，列出缺陷清单与对抗验证，明确「真正多环境需要事件层同步，本仓库没有这条通道」。
4. **第四阶段**：撤回分层清理、缓存版本控制、性能优化、任务租约与 fencing；报告含优化前后对比与无法保证物理清理的场景。
5. **第五阶段**：撤回事务状态机、授权持久化、并发幂等；报告含崩溃点结果、四场景验证、剩余缺陷。
6. **第六阶段**：授权检查进锁、meta 崩溃恢复（rev.log 权威）、外部动作事务、15 项安全审计、10k/30k/100k 性能回归；93 项测试全过。

## 版本对应

- 第五、六阶段各有「给清宁」的转述版：`docs/design/2026-12-13-continuity-stage5-report-for-qingning.md`、`docs/design/2026-12-13-continuity-stage6-report-for-qingning.md`（及 `.docx`），内容与正式报告一致，只是叙述口径不同。
- 第四阶段的方案与实施分开：`…-stage4-protocol.md`（D4–D7 方案）与 `…-stage4-report.md`（实施结果）。
