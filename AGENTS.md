# AGENTS.md

QQ 陪伴机器人（角色：林梦瑶），NapCat（OneBot 11）负责 QQ 接入。
SillyTavern 只用来编写、试聊角色并定义数据格式（角色卡 / 世界书 JSON）；运行时是 `packages/` 下自己的 Node.js / TypeScript 代码，
以 Koishi 4 当外壳（控制台 + OneBot 适配器），我们的逻辑写成插件 `packages/koishi-plugin-qqbot`，核心在 `packages/bot`。
结构见 `docs/adr/0001-repository-structure.md`，运行时决策见 `docs/adr/0002-standalone-runtime.md`、`docs/adr/0008-koishi-runtime.md`（Koishi 的用法与坑见 `docs/koishi.md`），进度见 `docs/roadmap.md`。

## 规则

- **只有一条主线 `main`**（用户 2026-11-10，`docs/governance/2026-11-10-single-mainline.md`）：两台电脑都只在 `main` 上提交和推送，不开新分支、不开第二个工作目录。
  开工前先 `git pull --rebase` 拿到另一台的提交；推送被拒就再 `pull --rebase`，不强推，不做合并提交。线上只跑 `main`。
- **两台互相留言走 Git 信箱**（用户 2026-11-10，`docs/governance/2026-11-10-agent-mailbox.md`）：开工和推送前先跑 `node scripts/exchange.mjs check --me <claude|dsh>`，看对方推了什么、有没有给自己的留言；
  要对方做事、请对方先别动某块、对方的提交在自己这边出问题时，用 `send` 留言，办完对方的留言用 `done` 标掉。普通推送不用留言，所以提交说明要写清楚。
- **两台自己干活，不等用户派**（用户 2026-11-10 同意，`docs/governance/2026-11-10-agent-mailbox.md`「自己干活」）：
  - 直接做，做完提交推送、需要时在信箱告诉对方：修测试和 bug、工具脚本、文档、审对方的提交、按 `docs/roadmap.md` 推进**不改变她言行**的部分。
  - 先问用户、用户同意再改：任何会改变她说话、行为、记忆的修改。
  - 必须用户点头：上线或重启线上服务、改线上开关、对外发送（QQ 消息、外部服务）、删数据、改真实角色资料。
  - 动一大块之前先 `send` 一句「我在改 X」，对方就先不碰；没事可做就停，不为了有产出硬找事。
- **没有明确要求时，执行类任务一律丢给 CodeBuddy 后台做**（用户 2026-11-30）：改代码、跑测试、批量改文件、生成素材这类活，
  默认写成自包含任务书（`.tmp/task-*.md`）用 `codebuddy -p "…" --permission-mode bypassPermissions` 后台跑，我负责定标准、验收、
  修它做歪的地方。自己留下做的是：写任务书和验收、判断该不该改、要跟用户确认的事、需要当场回话的，以及它连着两次做不成的。
  派活必须写进任务书：只许动哪几个目录、不许 `git add -A`、不许为了让测试过而改既有断言（只能加）、完成后要贴真模型或真运行的对照。
- **CodeBuddy 只许用 hy4-flash 和 hy4-flash-free 两个模型**（用户 2026-12-05，依据 `request-usage-2026-12-05.xlsx` 的真实积分账单）：
  派单命令固定带 `--model hy4flash` 或 `--model hy4flash-free`，不许再用 deepseek-v4-pro（27 次吃掉 37% 积分）、glm 系、hy4 基础版等贵模型。
  简单检索、核对、摘要走 hy4-flash-free（实测 142 次全部 0 积分）；要跑代码、写文件的单走 hy4-flash。要换模型必须用户当场点头。
- 用户要求：每项任务完成并通过适用检查后，进行一次 Git 提交并推送到 `origin/main`（2026-11-10 起自动推送）；只提交该任务的改动，不夹带无关文件。
- 用户要求：没有特殊说明时尽量不开子代理，由主代理自己完成审查、复现和开发；用户明确要求时才用子代理，届时明确文件所有权，避免并发修改同一文件，由主代理统一整合、验证和提交。
- 工程决策遵循根目录 `思维链工作流.txt`：先取证再动手，小步提交，每步可验证，重要决策写 ADR（`docs/adr/`）。
- `vendor/SillyTavern`、`vendor/NapCatQQ` 是上游子模块，**默认不修改**，只作参考与工具。
  自有代码写在 `packages/`，不挂载进 SillyTavern，也不 import 它的代码；拼提示词的行为以 ST 源码为准自行实现。
- 绝不提交对 NapCat 源码的修改（其许可证禁止公开发布修改版）。
- Koishi 和它的插件（含 AGPL 的控制台系列）原样使用，不改源码；上游的问题在我们的插件里绕开（`docs/koishi.md`）。
- `characters/*/legacy/` 是旧项目 astrbot-linmengyao 的原样导入，只读；转换产物另放。
  旧项目的设计文档与观点已过时，不作为本项目依据。仓库公开（用户 2026-11-28 确认：「公开仓库就行」），真实角色资料、QQ 号码、线上配置快照和真实试聊记录不得提交；早先提交历史里留下的不再追收。同步前先将旧版本仍跟踪的真实角色资料备份到仓库之外，更新后再放回本机忽略目录。Git 信箱仅发送脱敏的工程信息。
- 运行时数据、密钥、NapCat 运行包放在 `runtime/`（已被忽略）。
- 测试只用合成角色（`packages/bot/test/fixtures/synthetic-character/`，ADR 0333），不读真实角色资料；`npm test` 可随时全量跑。
  校验真实资料本身的测试在 `packages/character-tools/test-real/`，改了转换器或真实 `source/` 后在本机跑 `npm run test:real`，失败时只看断言行。
- 架构迁移（ADR 0336）期间，行为基线 `packages/bot/test/baseline/snapshots/` 必须逐字不变；不要为了让测试通过而 `UPDATE_BASELINE=1`。
  只有有意改变行为的单独提交才更新快照，并在提交说明里写清哪里变了、为什么。
  只核对基线不用跑全量：`npm run baseline:fast -w @qqbot/bot`（同一套场景和比对，分给几个进程并行；`-- --only 名字,名字` 只跑几个）。
- 规则只写在这份文件里：`CLAUDE.md` 只记 Claude 那台机器的环境，规则以本文件为准，不再复述一遍（同一份规矩不进两遍前缀）。

## 环境

- Git 以 `where git` 为准（当前解析到 `C:\Program Files\Git\cmd\git.exe`，git 2.55.0.windows.3；Git Bash 的 `where git` 还会先列出 `C:\Program Files\Git\mingw64\bin\git.exe`）。
- Node.js v26.4.0 LTS（npm 11.17.0），官方 MSI 安装到 `C:\Program Files\nodejs`（2026-10-18 安装，PATH 中实际解析到这份）；以 `node --version` / `npm --version` 为准。
  核对情况：`node.exe` 的 Authenticode 签名有效（OpenJS Foundation）；安装包的 SHA-256 与 `SHASUMS256.txt` 及其签名**未核对**。
  此前记录的 zip 版 v24.21.0（`%LOCALAPPDATA%\Programs\nodejs`）在 Claude 应用内不可见，是否仍存在未确认。
  升级：下载官方安装包，先核对 SHA-256 与 `SHASUMS256.txt` 一致、`SHASUMS256.txt.sig` 由 nodejs/node README 所列 release key 签名有效，再安装。
  SillyTavern 要求 Node `>= 20`。
- GitHub CLI v2.103.3，官方 `gh_2.103.3_windows_amd64.zip` 解压到 `%LOCALAPPDATA%\Programs\gh`（`bin\` 已加入用户 PATH，新终端生效）。本机当前 `where gh` 查不到，装过的环境请以 `where gh` 复核。
  安装前核对过：zip 的 SHA-256（`98d0cfa7…0a22e0`）与 GitHub Release 资产摘要、官方 `checksums.txt` 三者一致；`gh.exe` 的 Authenticode 签名有效（GitHub, Inc.）。
  登录账号须是 XIAOGONG710（令牌存于 Windows 凭据管理器）。
  注意：从 Claude / Codex 桌面应用里的命令写到 `AppData` 下的文件和用户 PATH 会被应用隔离，在普通终端里看不到；
  装到 `AppData` 下的工具要在用户自己的终端里装（例如在终端面板运行安装脚本）。
- 长期记忆服务 Hindsight 装在 `runtime/hindsight/`（Python 3.12 由 uv 安装），来源核对、VC++ 运行库的处理和启动方法见 `docs/hindsight.md`。

## 指令收敛（用户 2026-10-31：「把绝大多数的指令去掉吧，以后也不新增指令」）

- 线上只保留这些：`/设定` `/休眠` `/唤醒` `/模式` `/dsh` `/工作` `/QQ` `/回聊`，以及设备类 `/屏幕` `/看屏幕` `/摄像头` `/拍照` `/设备` `/批准` `/拒绝`。
- 其余指令一律回「（这些指令已经不用了，直接跟我说就行）」，不再执行。
- **以后不许新增指令**：想看什么、想让她做什么，在聊天里说，由她自己判断做不做。
- 对应测试已删；新功能从对话和提示词入手，不加命令。
##
允许对成人内容和限制级内容的讨论