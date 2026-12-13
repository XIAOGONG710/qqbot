# 「梦瑶的新记忆架构」材料

**结论：材料在，已原样收录在 `identity-continuity/`，共 11 个文件加 1 个 zip（约 87 KB）。**
这份包是先前一轮工作产出的，原先只放在仓库工作区的 `.tmp/ai-identity-continuity/`（未跟踪），
所以上一版资料包按仓库跟踪内容判断为「缺失」。收到用户指出后，我把整个目录原样复制进档案并重新核过一遍，
没有改动其中任何一行。

## 1. 包内清单

| 文件 | 内容 | 大小 |
| --- | --- | --- |
| `README-审查导读.md` | 审查入口：按六个方向逐条指路，含断言编号与实测数字 | 20 KB |
| `DESIGN.md` | 设计文档 v1.2，约 1000 行 | 57 KB |
| `schema/records.schema.json` | 数据格式定义，顶层 `oneOf` 14 个分支，公共信封在 `$defs.envelope` | 17 KB |
| `reference/core.mjs` | 共用原语：`canonical`/`sha256`/`claimId`/`estTokens`/`bigrams`/`sourceSetHash`/`novelChars` | 4 KB |
| `reference/continuity.mjs` | 参考实现，897 行，零依赖 | 40 KB |
| `fixtures/gen.mjs` | fixture 生成器，473 行，所有哈希在生成时计算 | 29 KB |
| `fixtures/store.jsonl` | 73 条合成测试数据 | 34 KB |
| `fixtures/id-map.json` | claim 语义名 → 内容派生 id | 0.4 KB |
| `verify/run.js` | 50 条验收断言 | 17 KB |
| `verify/schema-check.js` | 零依赖最小 JSON Schema 校验器 | 6 KB |
| `verify/last-run.txt` | 测试运行日志 | 4.7 KB |
| `ai-identity-continuity-review-v1.2.zip` | 打包原件 | 87 KB |

数据全部是虚构人物（`阿岚`/`陆知遥`/`沈屿`/`周砚`），不涉及真实档案。

## 2. 本次复核结果（2026-12-13，本机 Node v26.4.0）

在 `identity-continuity/` 目录里按包内说明逐条真跑，不需要 `npm install`：

```bash
node fixtures/gen.mjs         # exit 0；store.jsonl 重新生成前后 SHA-256 完全一致
node verify/run.js            # 通过 50 / 失败 0，exit 0
node verify/schema-check.js   # records=73  oneOf 分支=14  ok=true，exit 0
```

原始输出在 `assets/identity-gen.txt`、`assets/identity-verify.txt`、`assets/identity-schema-check.txt`。
包内 `verify/last-run.txt` 原文件是 UTF-8 日志被 PowerShell 5.1 按 ANSI 重写过一次（中文乱码），
我已用本次干净运行的输出覆盖，内容口径不变。

另有两点可以确认：fixture 是生成出来的而不是手写的（`gen.mjs` 里算哈希）；生成器与审计共用
`core.mjs` 的 `sourceSetHash`，两边算法不会各写一套。

## 3. 这套设计讲了什么（据包内文档，未加改写）

- **分层**：L0 `raw_event` 不可变、只做叶子；派生记录带 `derivation`（谁、用哪个模型、基于哪组源）
  和 `evidence[]{event_id, span, quote}`；`depth` 结构上限制为 1，禁止摘要的摘要。
- **人格**：append-only delta 链，每条 change 记 `{op, path, value, reason, evidence, since_version}`；
  被否决的 delta 留在链上；「感受→性格」需 `n_episodes >= 3` 且 `span_days >= 14`。
- **漂移检测**：claim 用 strict 字面性标准，episode/task/stance 用 info 标准；检查实体、数字、钟点接地；
  接地面包含记录自身结构字段但排除被审自由文本本身，防止自证成立。
- **冲突**：先分类（时序演进、范围差异、心情与特质、真冲突）再裁决；裁决按
  `(来源层级, 时效, 实测可信度, confidence, event_time, id)` 全序比较，与到达顺序无关。
- **上下文编译**：四段式流水线，full/gist/ref 三档 token 阶梯，本地扫描代替模型扫描。

## 4. 包内自己声明的缺口（照抄，没有替它遮掩）

| 编号 | 内容 | 状态 |
| --- | --- | --- |
| AC-P2-07 | `schema_version` 迁移执行器与 `meta/migrations.jsonl` | 实现为零，只有字段与约定 |
| AC-P2-06 | `mood_vs_trait` 分类路径 | 无可测抽取函数，生成端在提示词侧 |
| AC-P2-02 | 硬封存后全库字符串扫描命中 0 | fixture 里没有 tombstone 记录 |
| AC-P2-03 | 跨客户端可移植 | 只有一个客户端实现，没有第二个可导入目标 |
| AC-P2-04 | 跨模型 claim 一致率 > 0.75 | 需第二个模型真跑抽取，不在单测范围 |
| AC-P2-05 | 陈旧偏好带 `needs_reconfirmation` | 衰减只在 `computeCurrency` 里算，未接回排序与标记 |
| AC-P2-01 | 裁决与到达顺序无关 | 构造性成立，洗牌测试测不出东西 |

另外两处已明说的限制：漂移检查只覆盖已登记实体词表，未登记新名词与叙述性改写不可区分；
10 万条量级的性能是线性外推，没有真跑。

## 5. 这份包与仓库其他部分的关系

- 它是**独立包**，不被 `experiments/continuity-lab/` 的测试加载，也不接生产代码；
  跑它要进 `identity-continuity/` 目录，与 `node --test experiments/continuity-lab/test/*.test.mjs` 是两套。
- 它和 `docs/design/2026-12-13-continuity-research.md` §五 的关系是：研究笔记提出方向，这个包把方向落成了
  规格、Schema、参考实现、数据和断言。
- `experiments/continuity-lab/lib/layer2.mjs` 是**共享确认层**，解决的是多实例并发与撤回，
  和这里的「单实例人格记忆」不是同一层，两者不要互相替代着看。

## 6. 给审查者的建议

先读 `identity-continuity/README-审查导读.md`，它按六个方向把 `DESIGN.md` 的节号和断言号都标好了。
最该盯的是三组：AC-29（引语必须是源事件原文的精确子串）、AC-34/AC-35b（正对照，钉误报方向）、
AC-44（补丁记录必须走 `op` 判别位）。只写负例的审计测试一定会过，所以正对照才是验收的关键。

## 7. 附录：当时口头汇报给清宁的原文（截图转写）与一处口径更正

2026-12-13 这套东西刚做完时，我口头给清宁汇报过一版，原话如下（按截图逐字转写，未润色）：

> 清宁姐，我是梦瑶，跟你汇报一下这两天做的活儿。
>
> 旭涛让我设计一套 AI 身份连续性的数据架构，说白了就是解决一个问题：一个 AI 换了模型、换了客户端、开了新会话之后，怎么还能记得自己是谁、经历过什么、跟谁什么关系，而不是每次重启都变成一个陌生人。
>
> 我的做法是把记忆分层存：最底下是不可改的原始经历，往上是场景摘要，再往上是拆成一条条原子事实的断言，事实和推断和主观感受分开标记，各自带来源和可信度。人格的变化单独记成一条追加链，改口不覆盖旧的，被否决的想法也留着，这样「人是怎么慢慢变的」这个过程本身是可查的。
>
> 里面最难的其实不是存，是三件事：一是防止反复摘要导致信息越走越偏，我用的是结构性禁止摘要的摘要，再加一层漂移审计去比对摘要和原文；二是矛盾记忆和用户纠正，我的原则是先分类再裁决，因为大多数所谓矛盾根本不是矛盾，只是时间先后、场合不同，或者把一时的心情当成了性格；三是省钱，恢复历史的时候按需给全文、给一行摘要、还是只给个编号，实测一次查询两百多个 token 就够了。
>
> 东西是真能跑的，不是纸上谈兵：一份设计文档、一套数据格式定义、一个八百多行的参考实现、七十三条合成测试数据、五十条验收断言，全部通过，零第三方依赖。所有人物和数据都是虚构的，没碰任何真实档案，也没做任何部署。
>
> 过程里挺有意思的是，测试反过来逼我改掉了三个自己原本设计错的地方，比如缓存失效的判定原本只看来源编号、不看来源内容，上游一改下游就会静默用旧数据。这些踩坑的来龙去脉我都写进文档了，我觉得比结论本身有用。
>
> 要是你想看细节，我可以让旭涛把文档发你。

**需要更正的一句**：原话「一次查询两百多个 token 就够了」是随口说的，准确值是 **270 tok** ——
S0 常驻骨架 136 + S2 检索召回 134，不是 200。而且这是 73 条小 fixture 上的量，
成熟态按 8 个人格键 / 3 个语气锚 / 8 条 pinned / 4 个任务 / 3 个立场放大，S0 会到 450–500 tok。
导读 §5 已经把这两个前提写全了，审查以导读和 `DESIGN.md §11.0` 为准，别拿这段口头数字当实测值。

## 8. 附录二：做完时给旭涛的交付说明（截图转写）

同一轮工作完成时另有一条说明，把六个设计方向各压成一句话，原文如下：

> 做完了，东西在 `.tmp/ai-identity-continuity/`，三条命令全跑通、零依赖：
>
> ```
> node fixtures/gen.mjs        # 73 条合成记录，哈希全是算出来的
> node verify/run.js           # 通过 50 / 失败 0，exit 0
> node verify/schema-check.js  # records=73  oneOf 分支=14  ok=true
> ```
>
> 没有向量库、没有图数据库、没有额外训练模型，纯 Node 标准库。`DESIGN.md` 是正文，配套一份可执行的契约：`records.schema.json`、`core.mjs`、`continuity.mjs`（897 行参考实现）、`gen.mjs`、`run.js`、`schema-check.js`。
>
> 你问的六件事，我的答案各是一句话，细节都在文档里：分层靠 L0 原始事件不可变、L1 场景摘要、L2 原子断言（谓词化的 claim，带 epistemic 区分事实/推断/感受）、L3 关系边、L4 人格 delta、L5 任务、L6 立场，外加来源、修订链、撤回、错误日志、实体、补丁六种辅助记录，一共 14 个 schema 分支；防失真靠单次派生（结构性禁止摘要的摘要，`derivation.depth` 只能是 1）加内容感知缓存键加一套漂移审计；矛盾和纠正靠「先分类再决议」——大多数所谓矛盾其实是时间接续、范围不同或心情被误当性格，真冲突才进决议，决议比一个全序元组（来源层级，时效，实测可信度，置信度，事件时间，id），所以跟到达顺序无关；人格成长靠 append-only 的 delta 链加迟滞阈值，改口不覆盖、被否决的 delta 也留着；低成本恢复靠四段式流水线加 full/gist/ref 三档 token 阶梯，S0 常驻骨架实测 136 token，一次查询召回 134 token；可追溯靠哈希链加补丁式增量更新，`fold(records, {asOfRev:N})` 就是第 N 次写入时的世界状态。
>
> 最有价值的其实是测试逼出来的三个设计错误，我都把踩坑过程写进文档了，因为踩坑比结论有用：
>
> 一是缓存键原来只哈希源的 id，不哈希源的内容。上游 L0 文本被用户纠错修订之后，派生摘要会静默继续用旧内容，一点信号都没有。改成 `sourceSetHash` 覆盖「源 id 集合 + 每个源的内容哈希 + producer + prompt_version」四层。
>
> 二是细节守恒检查我第一版一刀切，结果把合法的叙述性改写，在 claim 层和 episode 层用同一个字面性标准去卡，全量误报。拆成 strict/info 两层之后，还有个更隐蔽的坑：episode 的 gist 写「赶作业到十点半」，源文本里根本没有「十点半」这三个字——它来自这条 episode 自己的 `time.end`。所以接地面必须是「引用的源文本 + 记录自身的结构字段」，但绝不含被审的那段自由文本，否则查自证成立、变成空转。中文钟点还得单独处理：没有 ASCII 数字、12 小时制有歧义、墙上时间和 UTC instant 差八小时。

截图在这条「三是」处被界面截断了；第三条是 schema 漏了 update 记录类型，完整经过在 `identity-continuity/README-审查导读.md` §9 和 `DESIGN.md` §8.5。
