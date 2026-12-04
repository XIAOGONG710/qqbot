# 模块：接入、配置与运维

> 由 `packages/bot/src/platform/modules.ts` 清单生成（`node packages/bot/src/ops/modules-doc.ts`），不要手改；改清单后重新生成。

**管什么**：执行器与解释器骨架（ADR 0336：碰外部的唯一出口、做判断的唯一入口与提示词槽位表）、Koishi / NapCat 接入、配置、启动与锁、心跳、日志、网络兜底、设备控制（电脑 / 手机，ADR 0148）、功能总表、周报、一致性检查、模块总表、模拟器。

## 文件（`packages/bot/src/` 下）

- `platform/app.ts`
- `platform/app-types.ts`
- `platform/turn-modules.ts`
- `modules/synced-jobs.ts`
- `platform/main.ts`
- `platform/work-bridge.ts`
- `platform/work-handoff.ts`
- `platform/instruction-source.ts`
- `platform/work-mode.ts`
- `platform/soul-rating.ts`
- `platform/resident-guard.ts`
- `platform/resident-params.ts`
- `platform/contact.ts`
- `platform/config.ts`
- `platform/switch-merge.ts`
- `platform/features.ts`
- `platform/modules.ts`
- `platform/modules-doc.ts`
- `platform/weekly-report.ts`
- `platform/consistency.ts`
- `platform/onebot.ts`
- `platform/desktop-manual-origin.json`
- `platform/command-receipts.ts`
- `platform/lock.ts`
- `platform/lifetime.ts`
- `platform/log.ts`
- `platform/heartbeat.ts`
- `platform/runtime-info.ts`
- `platform/dns-fallback.ts`
- `platform/qr.ts`
- `platform/device-actions.ts`
- `platform/device-hub.ts`
- `platform/device-phone.ts`
- `platform/device-service.ts`
- `platform/device-host.ts`
- `platform/passive-reads.ts`
- `platform/quoted-context.ts`
- `platform/owner-commands.ts`
- `platform/incoming.ts`
- `platform/missed-messages.ts`
- `platform/sensitive.ts`
- `platform/untrusted-markers.ts`
- `platform/web.ts`
- `platform/consent.ts`
- `platform/private-space.ts`
- `platform/prompt-manifest.ts`
- `platform/decision-audit.ts`
- `platform/wechat-id.ts`
- `platform/shell-tool.ts`
- `platform/wechat-bridge.ts`
- `executor/`
- `interpreter/`
- `dsh-link.ts`
- `dsh-asks.ts`
- `dsh-continuity.ts`
- `dsh-state-export.ts`
- `dsh-state.ts`
- `mobile-companion-dsh.ts`
- `ops/`
- `sim/`
- `vendor/`
- `platform/time-zone.ts`

## 开关

| 配置 | 功能 | ADR |
| --- | --- | --- |
| `webLookup` | 搜索 / 读网页（模式）：关闭后不会搜索或读网页。默认用中文维基百科；在 secrets/web.json 配置 tavily、brave 或 bocha 的密钥可用通用网页搜索。网页和搜索结果先摘录为资料，不当作指令；拒绝本机和内网地址，每天最多 20 次。默认关。 | [ADR 0160](../adr/0160-web-lookup.md) |
| `weeklyReport` | 周报 | [ADR 0118](../adr/0118-weekly-report.md) |
| `dsh` | 外部顾问（按需咨询） | [ADR 0223](../adr/0223-dsh-bridge.md) |

## 看它有没有变好

控制台「状态」页（ADR 0120）；ops/golive-check-cli；ops/heartbeat-watch-cli；ops/history-migrate-cli（一次性迁移，ADR 0199）

## 最相关的 ADR

[ADR 0002](../adr/0002-standalone-runtime.md)、[ADR 0008](../adr/0008-koishi-runtime.md)、[ADR 0118](../adr/0118-weekly-report.md)、[ADR 0119](../adr/0119-consistency-check.md)、[ADR 0120](../adr/0120-status-dashboard.md)、[ADR 0160](../adr/0160-web-lookup.md)、[ADR 0172](../adr/0172-work-mode-full-access.md)、[ADR 0174](../adr/0174-soul-module-stop-the-bleeding.md)、[ADR 0175](../adr/0175-bare-arm-framework-test.md)、[ADR 0179](../adr/0179-instruction-source.md)、[ADR 0190](../adr/0190-learn-from-real-chat.md)、[ADR 0199](../adr/0199-history-migration.md)、[ADR 0200](../adr/0200-private-space.md)、[ADR 0243](../adr/0243-dsh-ai-photo-state.md)、[ADR 0309](../adr/0309-forget-intent-and-data-lease.md)、[ADR 0311](../adr/0311-external-action-stop-ownership.md)、[ADR 0315](../adr/0315-archive-intent-and-resume.md)、[ADR 0318](../adr/0318-authored-intent-source-coverage.md)、[ADR 0319](../adr/0319-simulator-memory-ownership.md)、[ADR 0320](../adr/0320-app-construction-cleanup.md)、[ADR 0331](../adr/0331-her-time-zone.md)、[ADR 0336](../adr/0336-interpreter-executor-modules.md)
