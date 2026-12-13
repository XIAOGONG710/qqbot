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
