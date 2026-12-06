# 现状（新会话先读这一页）

- 写于 2026-11-24（claude），11-26 傍晚核过一遍数字，11-28 凌晨补上用户定的方向和这一轮底层的变化，**2026-12-06 由 DSH 整页核过一遍**（机器只剩一台、线上现况、11-28 以来的进展）。每条事实后面括号里是**来源和日期**；过了几天还在看这一页，先按「怎么刷新」核一遍再信。
- 这一页只记「现在是什么样」，不记历史。历史看 ADR 和 `git log`；规则看 `AGENTS.md`（唯一的规则文件；`CLAUDE.md` 只记 claude 那台的环境）。
- 不写真实隐私：联系人、QQ 号、群名都不进这页，要看就看这台的 `runtime/`。

## 1. 线上在跑什么

### 机器

| 机器 | 角色 |
| --- | --- |
| 就这一台（仓库在 `E:\qqbot-dsh-control`） | **线上也是开发机**：线上目录就是工作树，跑 `main`；DSH（agent）和用户都在这台上干活，本机 `runtime/` 就是线上证据 |

Claude 那台 2026-12-06 起断供（额度用完，续费要过 KYC、过不了），不再有人在那台上提交、审查或代问；信箱 `exchange/inbox/` 从此只读存档，历史上发给 `dsh` 没办完的已在 12-06 全部收档（`node scripts/exchange.mjs check --me dsh` 为空）。凡说「线上怎样」都指这台机器上的 `runtime/`，要写明看的哪个文件或日志。

### 进程

| 进程 | 做什么 | 来源 |
| --- | --- | --- |
| NapCat | QQ 登录，OneBot 11 WS `127.0.0.1:3001` | 开关快照 11-20 |
| Koishi 4 + 插件 `packages/koishi-plugin-qqbot` | 她在 QQ 上的一切（核心 `packages/bot`）；控制台 `127.0.0.1:5140`；数据目录 `runtime/bot-shadow` | 开关快照 11-20 |
| Hindsight | 长期记忆服务 `127.0.0.1:8899`（`docs/hindsight.md`） | 开关快照 11-20 |
| DSH 桌面 agent + 插件 `dsh-plugins/dsh-linmengyao-memory` | 桌面上的她：召回、SELF / NOW / PORTRAIT 注入、桌面回合写 `desktop-recent.jsonl` | ADR 0347，11-23 实机核查 |
| `scripts/her-resident.mjs`（常驻的她） | 关掉 DSH 也在的进程：任务队列、睡前整合、随机醒来（每 90 分钟 25%，第 4 层要换掉） | ADR 0347 第 1 层、第 4 层方案，11-23 |
| `scripts/services-watchdog.mjs` | 守护：查不到 Koishi 会自己拉起，所以随时可能有一次没人发起的重启 | 旧交接手册 10-11（2026-11-26 实测在跑） |

**2026-12-06 16:30 的实况（DSH 核过）**：机器 13:17 重启后只起来了半套——`runtime/boot/boot.log` 停在 `13:18:07 NapCat: starting`，之后既没有「3001 在听」也没有「等 120 秒超时」，开机脚本自己断在等 NapCat 那一步；结果 Koishi（5140）、Hindsight（8899）、`services-watchdog` 都没起来。NapCat 进程在（13:18 起）、6099 的 WebUI 在听，但 OneBot 的 3001 没开（重启后 QQ 没登上，大概率要扫码）；Koishi 最后一条日志是 12-06 01:04 在反复报连不上 3001。她这时在 QQ 上是掉线的，要人工恢复：登 QQ → 起 Koishi → 起 watchdog → 起 Hindsight。

自启有两套、互相打架，也是乱源：注册表 `HKCU\...\Run` 里六条（`qqbot-hindsight` / `-napcat` / `-koishi` / `-her-resident` / `-services-watchdog` / `-watchdog-supervisor`）还指着搬走前的位置 `C:\Users\22601\Desktop\qqbot-dsh-control`（那份 11-20 的旧目录还在），只有 `qqbot-boot` 一条指着 `E:\qqbot-dsh-control`。旧目录要是被清掉，这六条就全空；两份同时跑就是两个实例抢同一个数据目录（11-23 19:49 那次「已有一个 bot 在运行，本进程仍持有数据目录」就是这个味道）。

- 插件与 Koishi 共用 `runtime/bot-shadow/memory/owner-bank.json`（同一本 owner bank）（ADR 0347，DSH 11-23 实机核实）。
- Node 24 直接跑 TS 源码，没有构建：**Koishi 启动时线上目录的工作树就是线上代码**；插件监视 `characters/linmengyao/st/`，卡一变就重载（旧交接手册 10-11，机制未变）。

### 模型

- 回复：DeepSeek `deepseek-flash`，`thinking: high`，`temperature: 1.3`，`promptPostProcessing: semi`，上下文 16384；识图同为 `deepseek-flash`（开关快照 11-20）。

### 开关

最新快照 **`exchange/live/koishi-2026-11-20-1855.yaml`**（2026-11-20 18:55 导出，DSH 那台）：`true` 的布尔开关 **88 个**，档位开关 `'on'` 的 **14 个**。下面按大类归一下（归类是我做的，权威是快照本身）：

- 说话与回复形态：`speechNotes` `jokes` `quoteReply` `lagTail` `fewerRules` `deliberate` `depthRouting` `rhythm` `interruptions` `comeBack` `menu` `typingStatus` `readReceipts` `silenceNotice`
- 心里、情绪、关系：`innerLife` `herFeelings` `herNo` `afterNo` `herGuesses` `hisReactions` `grievance` `jealousy` `relationship` `together` `feelingReview` `chatReview` `tastes` `curious` `openQuestions`
- 记忆与自我：`selfDirectedMemory` `memoryFeelings` `memoryReconcile` `memoryAudit` `identityLedger` `factHim` `diaryInsights` `diaryLookback` `timeline` `selfPortrait` `selfPursuits` `pursuits` `projectChoice` `crossRecent`
- 生活与世界：`schedule` `autonomousLife` `lifeInPrompt` `everydayLife` `worldDrama` `worldThreads` `realNights` `realAirQuality` `realCalendar` `realDaylight` `dormancy` `npcAsks` `acquaintances` `smallNews` `readingTakes` `weeklyReport`
- 主动找他、QQ 动作：`proactiveReach` `proactiveAsk` `proactiveInvite` `proactiveRoom` `photos` `pokes` `pokeBack` `pokeOut` `recalls` `selfRecall` `feedbackCommands` `onlineStatus` `profileLikes`
- B 站与表情：`bilibiliAccount` `biliStickers` `watching` `memes` `readStickers`
- 档位 `'on'`：`proactive` `groupChat` `qqControl` `deviceControl` `signature` `qzone` `qzoneBrowse` `qzonePeek` `qzoneStrangers` `bilibili` `bilibiliDm` `bilibiliComment` `bilibiliReplies` `biliFeed`
- 其他档位：`stickers: send`、`festivals: greet`、`factCheck: fix`、`webLookup: auto`、`groupOwn: dryRun`、`qqFriendGate: allow`；`dsh` / `memory` / `vision` / `mobileCompanion` 开着；外部平台（贴吧、抖音、小红书）为 `authorized`。
- 快照里显式关着的都删了：`shortReplies` `tailCap` `reactions` `foodPhotos` `realTransport` `unlistedFriends`，连同没写的 `hisHours` `photoShares` 和开着却不起作用的 `ownerPeek`（11-24，减法单子 二.2–二.3）；fewerRules 转正后被它架空、快照里开着的形状族 7 个、`texture` `idioms` `exemplars` 也连代码删了（二.1）。

**快照之后打开的**（快照里还没有）：
- `selfExport`、`selfReceipts`（11-22 12:04 用户点头，ADR 0347 第 2 层）。
- `desktopDay`（11-23 用户点头，DSH 实机核查 Koishi 日志确认生效，ADR 0347 第 3 层；提交 1b6697ba）。
- 桌面插件那侧：`memoryVoice`（11-23 用户点头，DSH 重启后日志确认插件重载，同上）。

**代码里有、默认关、等点头的**（ADR 0347，11-23）：`ownDays` `desktopReview` `desktopPromises` `oneDiary` `desktopConflict` `desktopFeelings` `feltLedgerRecall` `groupAgency`；插件侧 `memoryFeelings` `openingBrief` `portraitFromQQ`。

**怎么刷新**：在 DSH 那台的仓库目录跑 `node scripts/read-switches.mjs exchange/live/koishi-<YYYY-MM-DD-HHMM>.yaml`（只读 `runtime/koishi/koishi.yml`，密钥打码；不给参数默认写 `exchange/config/koishi.redacted.yml`）。快照里有联系人和群的真实信息，提交前看一眼；改线上开关本身必须用户点头。

## 2. 当前主线和各层状态

**用户 2026-11-28 定的顺序**：① 先把底层修完 → ② 用户补她的人物设定、写自传和小说（真实资料只在本机，`characters/linmengyao/` 已被 .gitignore 挡住）→ ③ 再一轮底层修改 → ④ 最后声音（用户自己的代码）和生图。
**这一轮底层（11-28）**：环境变量开关收编进 `features.ts` 的 ENV_SWITCHES（a4019215，6 个 `QQBOT_*=1` 的新功能都默认关）；app.ts 五个对外类型搬到 `platform/app-types.ts`（6ecb6649，app.ts 2539 行、上限跟着调到 2539）；CI 修绿。**等用户的 5 条**在 `docs/plans/2026-11-26-decisions-for-user.md` 最上面（A 部署 / B DSH 改了言行的几条 / C 底层小修一揽子 / D 只允许一个男朋友档 / E 看两眼配置）。

**主线：ADR 0347「一个生活，两个地方」**（`docs/adr/0347-one-life-two-places.md`，11-22 起）——生活只在 QQ 的 bot 里算，DSH 桌面是她会去的一个地方：进门拿到「此刻的她」，离开时把发生过的事交回生活。各层状态以 ADR 开头的状态行为准（下表截至 11-23）：

| 层 | 做什么 | 状态（日期） |
| --- | --- | --- |
| 1 拆掉第二套生活 | her-life 不再推活动 / NPC / STORY；QQ 不再读 LIFE.json | **已上线**（11-22） |
| 2 进门拿到此刻的她 | QQ 导出 SELF.json，桌面读并写回执 | **已上线**：`selfExport` `selfReceipts` 开（11-22）；`ownDays` 关 |
| 3 桌面时间算进她的一天 | 在场、回想、承诺、一本日记、作息冲突 | **已接线**（2eca5e2f，11-22）；只开了 `desktopDay`（11-23）；11-23 按她本人意见收窄日记 / 承诺选记（7a57cbf7），`oneDiary` `desktopPromises` 仍关 |
| 4 一套驱动两种出口 | 常驻的随机醒来换成 QQ 的动机，她自己选出口 | **方案**（`docs/plans/2026-11-23-same-her-layer4-one-driver.md`，11-23）：等她本人的回答（信箱 0309 / 0330）和用户定权限 |
| 5 记忆有体感 | 召回第一人称 + 标题 + 远近；感觉账；召回配感觉 | **四块已推**；插件 `memoryVoice` 已开（11-23），本人桌面验收通过（ed361b45）；其余开关关；「回想最多几条」那项和桌面 `recallWork` 未动 |

**并行的工程线：ADR 0336 架构迁移**（`docs/adr/0336-interpreter-executor-modules.md`，11-07 起）——一个解释器、一个执行器，其余是模块。第 6 步「app.ts 只剩装配」：11-19 夜清点时降到 2764 行，之后第 3 层接线又加回来，11-24 早上是 3071 行；当天收尾（`docs/plans/2026-11-24-0336-finish.md`）把真实世界数据源、桌面接线、SELF 导出、群自主、OUTBOX 搬出去，**到 11-24 07:00 是 2766 行**，并加行数上限测试（新功能只能以模块进来）；之后减法和开关合并又删掉一些，**11-25 凌晨 2696 行**，11-26 审查的修复搬出去一些后 2675 行；**11-28 把五个对外类型搬到 `platform/app-types.ts` 后 2539 行**（上限 `APP_TS_MAX_LINES = 2539`，`packages/bot/test/app-size.test.ts`，按测试的 `split('
')` 数法）。剩下的主干（`processMessage`、`deliver`、`createContactResponder`、`status()`）里有用户自己的声音 / 唱歌代码，等那块定下来再搬。迁移期间行为基线必须逐字不变（`CLAUDE.md`）。

其他近期结论：ADR 0340「学会了」探针第五版也没学会，按事先判据提示词这一层到头，不再加版本（024a051c，11-22）。

**11-28 到 12-06（DSH 记）**：236 个提交，大头是**身体框架离线模拟**——九个系统在 `scripts/sim-body-*.mjs` 里逐项接完，对账表 `docs/ai拟人化/身体框架/101-完成度对账与冻结清单.md` 的缺口 B01–B06 全部结项，`node scripts/sim-body-verify-nine.mjs` 14/14；代价是**一行都没进 `packages/`**（见第 3 节第 4 条）。其余是减法收尾、开关合并（FEATURES 现在 65 条）、Codex 桌面那台 12-02 交回的遗留改动（生殖缺供血改 unknown、局部感染淋巴延续、`--adopt` 认领 + 跨进程锁，`203ab68d`）。

## 3. 现在欠什么

**2026-12-06 真正欠的（按顺序）**：

1. **线上还没恢复**：12-06 13:17 重启后只有 NapCat 半起动，Koishi / Hindsight / watchdog 都没回来，她 01:04 之后就没再上过线。恢复动作（登 QQ、起 Koishi、起 watchdog、起 Hindsight）属于动线上，要用户点头，别自己来。
2. **开机脚本断在等 NapCat**：`scripts/start-services-at-boot.ps1` 里 `Wait-Until { Test-Port 3001 } 120` 那一步之后一行日志都没有，说明脚本在那 120 秒里死了，后面三步自然没跑。要给它加兜底（等待失败也继续往下、整段 try/catch 记日志），别让一次卡住带崩整条链。改脚本不用点头，重启线上要。
3. **自启归位**：清掉注册表里指着旧桌面目录的六条，只留 `qqbot-boot`（要用户点头，动的是系统自启）。
4. **九系统生产接入**：身体框架九个系统在离线模拟里全接完了（`scripts/sim-body-verify-nine.mjs` 14/14），但一行都没进 `packages/`，线上跑的她不带这些。这是下一件真正的工程活，要先出整体接入方案给用户过目。

> **仓库公开**（用户 2026-11-28 确认「公开仓库就行」）：真实角色资料、QQ 号、线上快照、真实试聊不提交（`.gitignore` 已挡 `characters/linmengyao/`、`exchange/live/`），快照工具自动遮号码；早先历史里留下的不再追收。

**等用户定的（还开着的）**：第 4 层 §5 的三件事（她自发的整机权限行动）；其余默认关的开关开不开；`felt-then.ts` 当天那条路要不要也改成「带一点」（ADR 0347「2026-11-23 修正」）；`docs/plans/2026-11-26-decisions-for-user.md` 那 38 条（按编号回）。部署另算：main 上的修复要上线得点头，先跑 golive-check，步骤与回退见 `docs/plans/2026-11-25-deploy-runbook.md`；**下次部署时 Koishi 插件会把线上 koishi.yml 里的旧键改写成新键**（`migrateSwitches`，值等价、行为不变；写回线上配置要点头，先备份 koishi.yml 并用 `read-switches.mjs` 出新快照重核，尤其「一个生活」四项）。

11-24～11-28 两台还在时的欠单、开关合并的过程、那几天的日常记录，12-06 已全部收档，历史看 `git log` 和 `exchange/inbox/`，不再放在这一页。


**面板**（`dsh-plugins/dsh-qqbot-services`，11-26 起是我们自己的插件）：有「她的状态」（记忆 / 情绪 / 她的账只出数和新鲜度、一个生活、她的一天）、「项目」（开关总览、效果数、提示词构成、上线预检）两页；「她心里的」（`herInnerPanel`，ADR 0350）和会客室（`companionRoom`，ADR 0349）做好但默认关。审查与 17 条处理见 `docs/reports/2026-11-26-dsh-qqbot-services-review.md` 和 `docs/reports/2026-11-26-panel-integration-review.md`。

## 4. 已知问题

- 11-23 19:49 Koishi 自动重载后 desktop-log 停止收桌面回合，用户授权重启后补收（ADR 0347，11-23）；为什么重载后停了，记录里没写原因。
  **11-24 找到很可能的原因并修了（5ca1d681，已进 main；线上 11-26 起跑的就是 main）**：cordis 重载不等旧实例的 dispose 收尾就重新 apply，新实例撞上没放的数据目录租约，startApp 抛「本进程仍持有数据目录」，插件停在失败。现在新实例等旧的收尾完再起。日志里那句「已有一个 bot 在运行（PID …）本进程仍持有数据目录」在 `runtime/koishi/data/logs/2026-11-23-1.log:264`（19:49:02）能直接看到。
- **2026-12-06 重启后起不来**：见第 1 节「16:30 的实况」——开机脚本断在等 NapCat 那 120 秒，后面三步没跑；自启六条还指着旧桌面目录。这两条是现在最该修的。
- 群自主读的影子动机账结构上产不出可开口的机会：DSH 实测 7 天 121 条全挡（第 4 层方案 §1.3，11-23）。
- `desktopPromises` 写 owner-bank 时只看自己的开关，不看长期记忆开没开（信箱 2051，11-23）；开关现在关着，那封信 12-06 已收档，问题本身没修。
- `openingBrief`：只收第一步、故事留最旧两段、「想起来再翻」没有读 STORY 的工具（信箱 0430，11-22）；开关关着，12-06 已收档，问题本身没修。
- 第 2 层 SELF 的 `selfThread` 槽只进 QQ 提示词，桌面没有；SELF 靠 5 分钟刷新（ADR 0347 第 2 层「没做的」，11-22）。
- 文档陈述过期（12-06 已修）：`docs/adr/0176-same-her-shared-memory.md:21` 原写「QQ 工作模式里的活（`rememberWorkTask`）也写他的 bank」，那个函数 11-25 已随 `55736af0` 删掉；12-06 在 ADR 里划掉并加了注。

## 5. 怎么验证

| 要查什么 | 命令 | 备注 |
| --- | --- | --- |
| 全量测试 | `npm test` | 约 8–9 分钟（11-24 simulateWorld 缓存之后；之前约 11 分钟），基线场景并行跑；只用合成角色（ADR 0333） |
| 只核行为基线 | `npm run baseline:fast -w @qqbot/bot`（约 3 分钟；`-- --only 名字,名字` 只跑几个） | 39 个场景（`packages/bot/test/baseline/snapshots/`，11-26 数过），对 `packages/bot/test/baseline/snapshots/` 逐字比；**不要为了过而 `UPDATE_BASELINE=1`** |
| 真实角色资料 | `npm run test:real` | 只在改了转换器或真实 `source/` 后本机跑 |
| 上线前 | `npm run golive-check -- --live <线上目录> --fetch`（11-25 起含开关合并预检：读线上 koishi.yml，列出重启后会被改写的旧键组；新键表达不了的组合算挡路。11-26 起含设备密钥预检：线上 devices.json 按新代码的启动校验过一遍，令牌短于 32 位、hub.host 写成全部网卡就挡路，令牌不打印，5c8440f5） | 只读，列出快进线上目录前该看的，退出码 1 = 有挡路的（`docs/golive-guard.md`）；上线本身要用户点头 |
| SELF 和 QQ「此刻」块是否一致 | `node scripts/prompt-manifest-diff.mjs runtime/bot-shadow` | 在这台跑；逐槽比 sha256，不输出正文；跟着钟走的槽对不上先看时刻 |
| 线上开关 | `node scripts/read-switches.mjs …` | 见第 1 节 |
| 线上开关组合的提示词构成 | `npm run inventory:live -w @qqbot/bot`（合成角色两天，约 5–25 分钟）；线上那台 `-- --manifests <数据目录>/logs` 读真实清单 | 只出槽名、模块名和数；`-- --on a,b` 补快照之后开的开关 |
| 每周效果数 | `npm run metrics:weekly -w @qqbot/bot -- --compare` | ADR 0348；只出数，每周一在这台跑；新功能要写明改善哪个数 |
| GitHub CI | 这台 **`gh` 不在 PATH**（`where gh` 查不到，按 `CLAUDE.md` 记的装在 `%LOCALAPPDATA%\Programs\gh`，桌面应用写的 PATH 会被隔离）；看 CI 暂时只能开网页 `github.com/XIAOGONG710/qqbot/actions` | **推送后看一眼**：11-26 查出 main 上最近 400 次没有一次绿、没人发现。CI 是 windows-latest **英文系统**、Node 24、有建符号链接的权限、.NET 不同——本机过 CI 挂多半是这几样：中文排序要写 `localeCompare(x, 'zh-CN')`（有测试守着）、解压别用 `Expand-Archive`（用 .NET 两参数 `ZipFile.ExtractToDirectory`）、本机 skip 的符号链接测试在 CI 上会真跑。根 `npm test` 是 test:scripts && 各包，脚本一挂后面不跑（11-27） |
| 信箱 | `node scripts/exchange.mjs check --me dsh` | 12-06 起只读存档（Claude 断供），没办完的已全收档，正常会是空的；不再为了等回信反复跑 |

## 6. 文档地图

**以这些为准**：
- 规则：**`AGENTS.md` 是唯一的规则文件**（0ad30885 起；12-06 起改成单机口径）；`CLAUDE.md` 只记 claude 那台的环境实测值，那台断供后不再更新；`思维链工作流.txt`。
- 协作：`docs/governance/2026-11-10-single-mainline.md`（只有 main）、`docs/governance/2026-11-10-agent-mailbox.md`（信箱和「自己干活」的分工；12-06 起信箱改只读存档，见 `AGENTS.md`）。
- 决策：`docs/adr/`（最新 0353「声音只有一个来源」，下一个号 0354；**加新功能前先看 0352 的五条**）；**哪份还算数先看 `docs/adr/MAP.md`**（每份的开关在线上开没开，按快照；文件头的状态常常过时）；主线方案在 `docs/plans/2026-11-22-same-her-layer2-self.md`、`docs/plans/2026-11-22-same-her-layer3-writeback.md`、`docs/plans/2026-11-23-same-her-layer4-one-driver.md`。
- 模块与开关：`packages/bot/src/platform/features.ts`（开关总表）、`docs/modules/`（从模块定义生成）。
- 线上：`exchange/live/` 最新快照（线上断着，仍是 11-20 那份）；信箱历史：`exchange/inbox/`。
- **11-26 的审查**：要用户定的都在 `docs/plans/2026-11-26-decisions-for-user.md`（按急迫排、每条带推荐）；报告 `docs/reports/2026-11-26-{mobile-companion,koishi-console,device-control,web-bilibili,inbound-qq,memory,ai-photo,ops-scripts}-review.md`；部署照 `docs/plans/2026-11-25-deploy-runbook.md`（含 11-26 那一节）。
- 专题：`docs/koishi.md`、`docs/hindsight.md`、`docs/napcat.md`、`docs/golive-guard.md`、`docs/heartbeat.md`、`docs/boot-start.md`、`docs/dsh-agent-identity-guide.md`、`docs/sensitive-logs.md`。

**只当历史看**：
- `docs/roadmap.md`：里程碑验收记录停在 10 月，开头的「当前主线」段指到这里。
- `docs/reports/2026-11-14-current-status.md`：11-14 的功能汇总，开关部分已被 11-20 快照和本页取代。
- `docs/handoff/2026-11-21-her-memory-desktop.md`：记忆互通 11-21 的交接，其中「插件还没装回 profile」已在 11-23 解决。
- `docs/archive/DEEPSEEK_HANDOFF.md`（10-11 的 DeepSeek 接手手册；线上已不在那台虚拟机、分支流程已改为单主线）、`docs/archive/exchange-protocol.md`（10-08 三方对齐协议，已被信箱取代）——11-24 从仓库根和 `docs/` 根移入 `docs/archive/`。
