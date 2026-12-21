# qqbot

林梦瑶的仓库：QQ 陪聊机器人 + DSH 桌面插件。

- QQ 接入由 [NapCat](https://github.com/NapNeko/NapCatQQ)（OneBot 11）负责；Koishi 4 提供控制台和 OneBot 适配器，机器人逻辑写成插件 `packages/koishi-plugin-qqbot`，核心在 `packages/bot`。
- [SillyTavern](https://github.com/SillyTavern/SillyTavern) 只作提示词与角色 / 世界书数据格式的参考工具，不挂载进运行时，自有代码全部在 `packages/`。
- 架构与运行时决策见 [ADR 0001](docs/adr/0001-repository-structure.md)、[ADR 0002](docs/adr/0002-standalone-runtime.md)、[ADR 0008](docs/adr/0008-koishi-runtime.md)；唯一规则文件是 [AGENTS.md](AGENTS.md)。

## 目录一览

| 路径 | 说明 |
| --- | --- |
| `packages/` | 自有 Node.js / TypeScript 代码：机器人核心、工具与伴侣端 |
| `dsh-plugins/` | 接入 DSH 桌面的六个插件 |
| `docs/` | 架构决策、规则治理、设计与运行资料，见 [docs/README.md](docs/README.md) |
| `scripts/` | 启动脚本与本地运维、校验、研究脚本 |
| `experiments/` | 阶段性实验（如 `continuity-lab/`） |
| `apps/` | 独立小应用（如 `phone-companion/`） |
| `exchange/` | Git 信箱只读存档（2026-12-06 起不再往来） |
| `release/` | 发布清单 |
| `vendor/` | 上游子模块 `SillyTavern`、`NapCatQQ`，默认不拉、不修改 |
| `AGENTS.md` | 唯一规则文件 |
| `CLAUDE.md` | 只记 Claude 那台机器的环境，规则以 `AGENTS.md` 为准 |
| `思维链工作流.txt` | 工程决策流程 |

## packages/

**机器人核心与工具**

| 包 | 作用 |
| --- | --- |
| `bot/` | 机器人核心：对接 NapCat、拼装提示词、调用模型、会话与状态存储 |
| `koishi-app/` | Koishi 外壳与配置入口 |
| `koishi-plugin-qqbot/` | 把 `bot/` 的逻辑接入 Koishi 的插件 |
| `world/` | 世界状态与模块运行 |
| `character-tools/` | 角色资料工具：legacy TOML → 角色卡 / 世界书 JSON |

**聊天软件与手机伴侣**

| 包 | 作用 |
| --- | --- |
| `chat-app/` | 聊天前端 |
| `chat-bridge/` | 聊天桥接服务 |
| `mobile-companion/` | 手机伴侣服务端 |
| `mobile-companion-android/` | 手机伴侣 Android 端 |
| `mobile-companion-app/` | 零依赖 PWA 伴侣端 |
| `apps/phone-companion/` | 独立手机伴侣应用目录 |

## dsh-plugins/

| 插件 | 作用 |
| --- | --- |
| `dsh-qqbot-services` | DSH 桌面侧「林梦瑶 · QQ 桥接」设置页与服务管理控制台，连接本机 NapCat / Koishi / Hindsight |
| `dsh-super-agent` | Router / Worker 两层自主 Agent 系统，带触发准入、按工单隔离工作树与交付闭环 |
| `dsh-daily-schedule` | 每晚按角色设定生成次日全天日程，联动生图工作室并把日期、时间与当前活动注入对话 |
| `dsh-linmengyao-memory` | DSH 记忆桥：按轮召回 Hindsight 记忆并提供 `memory_save` 工具 |
| `dsh-image-studio` | 生图工作室：本地参考库与智能组合参考图，模型可自行判断何时发图 |
| `dsh-linmengyao-preset` | Agent preset 林梦瑶：由她本人担任 DSH 主控，人格取自她的设定 |

## 文档与公开范围

文档按用途分类，总导航见 [docs/README.md](docs/README.md)；哪份还算数见 [docs/adr/MAP.md](docs/adr/MAP.md)。

本仓库公开（XIAOGONG710/qqbot）。真实角色资料、QQ 号、线上配置快照与真实试聊记录不提交：`runtime/`、`characters/linmengyao/`、`exchange/live/`、`exchange/blind/` 等只留在本机（见 `.gitignore`）；测试只用合成角色。

## 获取代码与上游子模块

```powershell
git clone <本仓库地址>
```

`vendor/SillyTavern`、`vendor/NapCatQQ` 只作参考，运行和测试都不用它们，默认不拉（`.gitmodules` 里 `update = none`，`git clone --recurse-submodules` 也会跳过）。需要对照上游源码时按需拉，带 `--depth 1` 只取锁定的那一个提交（否则会拉全部历史，NapCatQQ 约 380 MB）：

```powershell
git submodule update --init --checkout --depth 1 vendor/NapCatQQ
git submodule update --init --checkout --depth 1 vendor/SillyTavern
```

## 运行

先启动 NapCat（见 [docs/napcat.md](docs/napcat.md)），再启动 bot（配置见 [packages/bot/README.md](packages/bot/README.md)）；Koishi 外壳用 `start-koishi.ps1`：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-napcat.ps1   # 一个终端
powershell -ExecutionPolicy Bypass -File .\scripts\start-bot.ps1      # 另一个终端
powershell -ExecutionPolicy Bypass -File .\scripts\start-koishi.ps1   # Koishi 控制台
```

`scripts/*.ps1` 用 `powershell -ExecutionPolicy Bypass -File <脚本>` 运行：Windows 默认执行策略禁止直接运行脚本，这样只对这一次运行放行，不改系统设置。

## 用 SillyTavern 编写 / 试聊角色

SillyTavern 只用于编写、试聊角色和定义角色卡 / 世界书 JSON 格式，不参与线上运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-sillytavern.ps1
```

浏览器打开 http://127.0.0.1:8000/ 。配置和数据在 `runtime/sillytavern/`，子模块里不产生改动。

## 手机伴侣

DSH 开启并在 Koishi 中打开 `mobileCompanion.enabled` 后，可在 QQ 发送 `/dsh pair` 获取一次性配对码，设备遗失时用 `/dsh unpair` 撤销旧会话。零依赖 PWA 位于 [`packages/mobile-companion-app`](packages/mobile-companion-app)：用静态服务器托管后，在手机浏览器添加到主屏幕，再填写 Koishi 的 WebSocket 或 HTTPS 地址。它支持文字、录音、音频 / 图片引用与服务端表情，不提供任意 shell 或系统高权限。

## 环境要求

- Git
- Node.js `>= 24`（`packages/` 直接运行 TypeScript；SillyTavern 本身要求 `>= 20`）

## 质量检查

根目录提供统一的只读检查入口，参数会转发到 bot 工作区：

```powershell
npm test
npm run typecheck
npm run audit:gate
npm run state-check -- runtime/bot
npm run dsh:link -- --help
```

`golive-check` 只用于上线前审查，不会自动重启、部署或提交改动。

提交到 `main` 和拉取请求都会在 Windows + Node 24 上运行类型检查与全量测试；Koishi 状态页显示当前运行提交、分支、工作树是否干净和启动时间。
