# 第七阶段：统一身份连续性架构

**2026-12-20 第二十轮**　[验收后的工程进度与普通新聊天](report-round20.md) · [复核方法](g3/demo/round20/README.md) · [测试记录](g3/test-output-round20.txt)

发布流程已实现指定段落自动更新。原配置 0/2，临时只读指向跨两个版本命中 2/2，已还原指令。未开启常驻同步和日常写回。

**2026-12-20 第十九轮**　[统一写入与撤回后的回答](report-round19.md) · [脱敏观测](g3/demo/round19/evidence.json) · [复核方法](g3/demo/round19/README.md)

8 次合成问答未改页，3 次逐项批准后由同一控制端发布。撤回后个人 Dot 复述两项旧值，未写回。保持日常自动写回停用。

**2026-12-20 第十八轮**　[跨入口读写与误写事故](report-round18.md) · [脱敏观测](g3/demo/round18/evidence.json) · [核对方法](g3/demo/round18/README.md)

私有合成页完成逐次审批、拒绝、更正和撤回。一次普通查询将两项旧值写回，后续纠错和原问复测成功。保留原始失败，不放行日常自动写回。

**2026-12-20 第十七轮**　[共享记录的独立复核](report-round17.md) · [离线复跑](g3/demo/round17/README.md)

按字段保留来源，防止旧整行重新激活撤回项，核对同页回执和原始变更。只覆盖内存模拟。

**2026-12-19 第十六轮**　[项目进度写回与独立核对](report-round16.md) · [合成复跑](g3/demo/round16/run.mjs)

网页项目完成两次单段写入。非交互 CLI 未获写入审批，个人 Dot 混淆版号与批次，双向验收未通过。

**2026-12-19 第十五轮**　[新会话项目接续](report-round15.md) · [离线复算](g3/demo/round15/README.md) · [合成观察](g3/demo/round15/evidence.json)

约定只放项目内，新 Chat 与新 Codex CLI 各两次首次提问都答对，包含换窗后的交期更正。未配置的 CLI 也有命中。个人 Dot 在原话题里跟上了更新，独立新话题仍未验证。

**2026-12-18 第十四轮**　[私有页三端实测](report-round14.md) · [离线复算](g3/demo/round14/README.md) · [逐问脱敏明细](g3/demo/round14/evidence.json)

明确过项目页后，Chat、Codex 和个人 Dot 各有一次在原窗口用普通问题取回换版后的进度和回执。随后新开的 Chat 和 Codex 都回答未知。个人 Dot 沿用原入口，未测全新窗口。

**2026-12-18 第十三轮**　[受控实测与限制](report-round13.md) · [离线复跑](g3/demo/round13/README.md) · [脱敏观察](g3/demo/round13/evidence.json)

隔离工作窗口收到过经审核的提交前钩子提供的项目状态。回到 Chat 仍用一次可见交接。没有给日常项目安装钩子，也未证明新窗口都能自动读取。

**2026-12-16 第十二轮**　[离线实验报告](report-round12.md) · [离线复跑](g3/demo/round12/README.md)

钩子桥接、hash 信任账本和回环宿主在离线实验层打通；未安装钩子、未做原生 UI 信任审查，也未调用客户端或模型。

**2026-12-16 第十一轮**　[六个会话实测](report-round11.md) · [离线复跑](g3/demo/round11/README.md) · [脱敏证据](g3/demo/round11/evidence.json)

新 ChatGPT 会话仅凭普通问题取回一次由 Codex 生成、经 Chat 接收的工作回执及最新交期。Codex App Server 的原问和背景已分开，独立桌面窗口没有自行取回。详见实测对照和适用范围。

**2026-12-16 第十轮**　[四个原生窗口的实测](report-round10.md) · [离线复跑](g3/demo/round10/README.md) · [脱敏证据](g3/demo/round10/evidence.json)

新 ChatGPT 会话收到一次明确交接，关闭测试页再打开后，同一句问题能取回 Codex 的最新进度与回执。Codex 首次查询失败，重试取到记录但解释错了原因。自动跨会话召回仍未验证。

**2026-12-15 第九轮**　[原生会话实测](report-round9.md) · [离线复跑](g3/demo/round9/README.md) · [脱敏证据](g3/demo/round9/evidence.json)

两条新建测试会话完成双向交接。Codex 按指定来源读回 ChatGPT 的初版，后续用本地桥传回回执、更正和独立进度。只用合成任务，未开启常驻同步。

**2026-12-15 第八轮**　[实测报告](report-round8.md) · [离线复跑](g3/demo/round8/README.md) · [合成问答证据](g3/demo/round8/evidence.json)

已在独立进程中验证同一身份换窗口、工作进度回传和跨身份按记录共享。短问答首轮 9/10，失败题两次复测单列。原生聊天客户端、私人会话和生产环境均未接入。

- 日期：2026-12-13（第五轮 G3 实验于 2026-12-14 在独立分支 `stage7-g3` 完成；第六轮审查加固在同日分支 `stage7-g3-review-fixes` 完成，`main` 保持 `38a13296`）
- 范围：**研究、设计、审查与实验层验证**。未改生产代码、`life/understanding.ts`、角色资料、长期记忆、
  原始聊天档案、生产配置
- 性质：设计文档 + 可执行 Schema 契约 + 实验层实现。G1–G2 在 `schemas/`、`protocol-tests/v4/`，
  G3 独立进程实验在 [`g3/`](g3/)（分支 `stage7-g3` 与 `stage7-g3-review-fixes`，不合并 `main`，待清宁独立审查）。生产系统仍只有 `experiments/continuity-lab/` 一路实验证据

## 1. 这个阶段在解决什么

前面六个阶段做的是"一份记忆库怎么存、怎么删、怎么恢复"。这一阶段回答的是另一个问题：

> 当同一份身份同时跑在 ChatGPT、Codex、DSH 和别的客户端上，谁拥有哪份数据、谁能写、
> 怎么保证它们解释的是同一段经历、又不会把彼此的偏见当成事实？

答案不是八个模块各自存一份，而是八份职责 + 一套记录协议 + 一条写入权链。

## 2. 文件

| 文件 | 内容 |
| --- | --- |
| [`architecture.md`](architecture.md) | 分层、写入权、数据流、部署形态、十个架构问题的回答、接口总表 |
| [`module-specifications.md`](module-specifications.md) | 八大系统的职责、接口、不变量、失败处理 |
| [`data-model.md`](data-model.md) | 公共信封、15 类记录（第三轮加 `external_action`）、可变性/可见性矩阵、与实验层映射 |
| [`revision-model.md`](revision-model.md) | revision 权威来源、三类可变性、fold/快照、重建校验（第二轮新增） |
| [`state-transitions.md`](state-transitions.md) | raw_event/claim/episode/authorization/retraction/task/external_action/sync_ack 的合法迁移与审计（第三轮与 Schema 对齐） |
| [`schemas/`](schemas/) | JSON Schema、零依赖校验器、21 条负例、ajv 交叉检查、跨文档一致性检查、可执行样例 |
| [`protocol-tests/`](protocol-tests/) | 同步游标参考实现（18 项测试）、状态迁移白名单（4 项测试） |
| [`protocols.md`](protocols.md) | 实例注册、三层同步游标、密钥分发与轮换、断线恢复、任务交接、跨模型行为验收 |
| [`security-and-governance.md`](security-and-governance.md) | 权限、撤回、并发、五项已知限制与修复方案 |
| [`migration-plan.md`](migration-plan.md) | 旧系统盘点、复用/重构/废弃分类、P0–P4 迁移、回退 |
| [`implementation-roadmap.md`](implementation-roadmap.md) | R0–R7 建设顺序、依赖、验收门、性能方案 |
| [`test-plan.md`](test-plan.md) | 15 项验收矩阵（输入/预期/失败条件/是否真实执行/环境） |
| [`risk-register.md`](risk-register.md) | 31 条风险、6 个待决定事项、4 个设计争议 |
| [`g3/`](g3/) | G3 独立进程实验（authority / replica / worker、链式持久化、密钥、假外部工具、7 个测试文件 29 项），见 [`g3/README.md`](g3/README.md) |
| [`report-round2.md`](report-round2.md) · [`report-round3.md`](report-round3.md) · [`report-round4.md`](report-round4.md) · [`report-round5.md`](report-round5.md) · [`report-round6.md`](report-round6.md) | 第二至六轮修订报告；第五轮含 G3、C08/C09/C10 验证与故障注入记录，第六轮为 G3 独立审查与加固 |

## 3. 核心结论

1. **八模块划分可用，但需要一条写入权链**：每个 kind 只有一个写入模块，否则跨模块覆盖不可审计。
2. **同步只搬原始事件**：摘要与人格本地重算，避免偏见在实例间扩散。
3. **身份与实例分离**：身份记录里禁含模型/客户端字段，换模型不改身份。
4. **撤回是状态机而非删除**：这是第四至第六阶段实验最硬的结论，已由崩溃注入验证。
5. **现有生产系统约 60% 可复用**：世界账本、写入门、owner 隔离、遗忘流程；
   需要重构的是长期记忆主存储与派生状态；应废弃的是补写历史、指令式休眠、时间衰减。
6. **未验证的边界必须写着**：无真机跨机、无掉电注入、无跨客户端真实接入。
7. **revision、同步序号、ack 是三个数**：混用会把「未同步 kind 的洞」误判成丢包；断档只看 `sync_seq`，续传看 `ack.applied_rev`。
8. **所有者与第三方是两套读取判定**：本人不需要授权记录，第三方必须同时满足 visibility 与 grant；epoch 统一为「严格小于即陈旧」。

## 4. 怎么验

```bash
node docs/design/stage7/schemas/validate.mjs        # 正例 17/17，负例 21/21 被拒
node docs/design/stage7/schemas/ajv-check.mjs       # 用 ajv 8.20.0 交叉复核；找不到时输出 SKIP
node docs/design/stage7/schemas/consistency-check.mjs  # 跨文档一致性检查
node --test docs/design/stage7/schemas/checker-mutations.test.mjs  # 检查器变异自测 9 项
node --test docs/design/stage7/protocol-tests/sync-cursor.test.mjs # 同步游标 18 项
node --test docs/design/stage7/protocol-tests/transitions.test.mjs # 状态迁移白名单 4 项
```

v4 协议测试按文件跑（Windows 上 `node --test` 传目录会报 `MODULE_NOT_FOUND`）：
`docs/design/stage7/protocol-tests/v4/` 下 `cursor.test.mjs`、`ledger.test.mjs`、`wire.test.mjs` 共 38 项。
G3 独立进程测试逐文件运行命令见 [`g3/README.md`](g3/README.md)（7 个文件 29 项）。

校验器是零依赖实现，ajv 是本机 `.tmp/` 里已有的包，`ajv-check.mjs` 找不到时明确输出 `SKIP`，
不会假装通过。负例在 [`schemas/negatives/`](schemas/negatives/)，每个文件对应一条「必须被拒」的记录。

## 5. 完成情况

| 交付物 | 状态 |
| --- | --- |
| README / architecture / module-specifications / data-model | 完成（第三、四轮随 Schema 修订） |
| revision-model / state-transitions | 第二轮新增，第三轮与 Schema 对齐，完成 |
| schemas（Schema + 校验器 + 21 负例 + ajv 交叉检查 + 变异自测 + 一致性检查 + 样例） | 完成；正例 17/17、负例 21/21 被拒、ajv 8.20.0 结论一致、检查器变异 9 项通过、一致性检查 OK |
| protocol-tests/v4 协议测试（ledger / wire / cursor） | 完成，38 项通过 |
| protocols / security-and-governance | 第三、四轮修订完成（哈希覆盖安全字段、epoch 三分支、revision/同步序号/ack 三分） |
| migration-plan / implementation-roadmap | 完成，第二轮未改动 |
| test-plan / risk-register / decisions | 第四轮更新；第五轮补 R-26…R-31；第六轮补 R-32…R-42 并更新 R-31 |
| G2 单进程验收（C01–C07） | 完成（v4 38 项） |
| G3 独立进程验收（C08/C09/C10） | **实验层完成**（分支 `stage7-g3`，29 项通过；第六轮审查加固在 `stage7-g3-review-fixes`，42 项通过，见 `report-round6.md`，未合并 `main`） |
| G3 第七、八轮 | 第七轮合成演示见 [第七轮报告](report-round7.md)。第八轮增加身份绑定、按任务取证、跨副本共享及真实模型对照，见 [第八轮报告](report-round8.md) |
| G3 第九轮 | 两个原生测试会话，四次受控交接、撤回后的当前视图和离线重启复验，见 [第九轮报告](report-round9.md) |
| G3 第十轮 | 双话题冷启动、盲问和交接前后对照。修复已确认批次重启后不能重发的问题，见 [第十轮报告](report-round10.md) |
| G3 第十一轮 | 普通提问、同窗口指代、纠正和新窗口复核。受控接续通过，未经接入的两个客户端表现不同，见 [第十一轮报告](report-round11.md) |
| G4 生产环境验证 | 未开始 |
| 生产接入 | 阻塞，需用户批准（见 risk-register Q-1…Q-6） |

## 6. 与实验层的关系

`experiments/continuity-lab/`（93 项测试）提供的证据被引用在
[`security-and-governance.md`](security-and-governance.md) §8；
设计里凡是实验层验证过的都标了「已验证」，其余标「未验证」。
两边的记录名不完全相同，映射见 [`data-model.md`](data-model.md) §8。
