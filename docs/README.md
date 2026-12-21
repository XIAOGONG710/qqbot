# docs 导航

`docs/` 按用途分类存放，这里只给入口和分组链接，不复制正文。根目录说明见 [README.md](../README.md)。

**哪份还算数**：现状与开关以 [adr/MAP.md](adr/MAP.md) 为准；规则只有 [../AGENTS.md](../AGENTS.md) 一份（`CLAUDE.md` 只记 Claude 那台机器的环境）。

## 先读

| 文档 | 说明 |
| --- | --- |
| [STATUS.md](STATUS.md) | 现状总览，最后核对 2026-12-06，可能已过期；看之前先按页内「怎么刷新」核一遍 |
| [roadmap.md](roadmap.md) | 历史验收记录 |
| [adr/MAP.md](adr/MAP.md) | ADR 总表与当前开关状态（生成，别手改） |
| [adr/INDEX.md](adr/INDEX.md) | ADR 编号登记簿，防撞号 |

## 规则与治理

- [../AGENTS.md](../AGENTS.md) — 唯一规则文件
- [governance/](governance/) — 主线、信箱、仓库布局等治理决定

## 架构与设计

- [adr/](adr/) — 架构决策记录，索引见 [MAP.md](adr/MAP.md)、[INDEX.md](adr/INDEX.md)
- [design/](design/) — 设计文档与阶段性设计报告
- [modules/](modules/) — 各功能模块说明，见 [README.md](modules/README.md)

## 计划与研究

- [plans/](plans/) — 计划与执行方案
- [research/](research/) — 调研与理论研究，见 [README.md](research/README.md)
- [reports/](reports/) — 进展与审查报告
- [reviews/](reviews/) — 复盘与评审
- [handoff/](handoff/) — 交接记录
- [ai拟人化/](ai拟人化/) — 拟人化总纲与模块契约，见 [设计索引.md](ai拟人化/设计索引.md)

## 运行与运维

- [koishi.md](koishi.md) — Koishi 用法与坑
- [napcat.md](napcat.md) — NapCat 安装与接入
- [hindsight.md](hindsight.md) — 长期记忆服务
- [heartbeat.md](heartbeat.md) — 心跳
- [boot-start.md](boot-start.md) — 开机启动
- [golive-guard.md](golive-guard.md) — 上线前审查
- [net-alert.md](net-alert.md) — 网络告警
- [sensitive-logs.md](sensitive-logs.md) — 敏感日志
- [devices.md](devices.md) — 设备控制
- [chat-app.md](chat-app.md) — 聊天前端
- [wechat.md](wechat.md) — 微信相关
- [audio-hearing.md](audio-hearing.md) — 音频与听觉
- [memory-editing.md](memory-editing.md) — 记忆编辑
- [dsh-agent-identity-guide.md](dsh-agent-identity-guide.md) — DSH agent 身份说明
- [operations/](operations/) — 首次启动、重载、恢复、回滚、升级
- [ops/](ops/) — 运维脚本资料
- [release/](release/) — 发布说明

## 历史归档

- [archive/](archive/) — 旧交接与协议存档
- [../exchange/](../exchange/) — Git 信箱只读存档（2026-12-06 起）
- 语音相关：[voice-chattts.md](voice-chattts.md)、[voice-her5-recipe.md](voice-her5-recipe.md)、[voice-her11-recipe.md](voice-her11-recipe.md)、[voice-her12.md](voice-her12.md)、[voice-natural-speech-howto.md](voice-natural-speech-howto.md)、[voice-training-notes.md](voice-training-notes.md)
- [douyin-integration-plan.md](douyin-integration-plan.md)、[similar-projects-analysis.md](similar-projects-analysis.md)、[others.md](others.md)
- [audits/](audits/)、[diagnostics/](diagnostics/)、[superpowers/](superpowers/)

## 其余目录

- [guides/](guides/) — 操作指南
- [platform-onboarding/](platform-onboarding/) — 平台接入
- [security/](security/) — 安全审计基线
