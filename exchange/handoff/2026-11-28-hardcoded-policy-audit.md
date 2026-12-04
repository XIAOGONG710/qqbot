# 全仓硬编码盘点与改造交接

盘点基准 `cc2686ec`。用户委托 Claude 接手以下全部改造事项。按模块逐个处理，当前模块的主要缺陷与验收缺口通过后再开始下一个。只用合成资料，按 `AGENTS.md` 核对影响言行、记忆和真实角色资料的授权。线上服务、线上开关、真实 QQ 出站和真实数据不在这次交接的执行范围。

现有配置登记见 [features.ts](../../packages/bot/src/platform/features.ts)，Bot 的十个模块见[总表](../../docs/modules/README.md)。接续时先同步 main 并检查本地改动。盘点时另一台工作区已有尚未提交的记忆窗口调整，不能按已合入处理。

## 第一优先级 · 私聊语义判断

先接通 QQ 与 DSH 可共用的低风险语义判断，覆盖「认真求关心」「轻松接梗」「没接就收」。输出类别、依据和不确定性，后续再接 C、D、H。现有针对具体说法的正则保留作兼容入口，只有对照通过后才考虑收掉。分清模型对这句话的理解、程序允许做的事、最终说法。禁止将模型判定直接用作权限、事实落账或外部发送凭据。

验收使用同意图不同措辞、同词不同意图、引用和转述、否定、明确转话题、证据不足。QQ 和 DSH 应读到一致的判断依据，允许用各自口气回复。明确求哄的原有用例继续通过。额外核对误拦率及触发后最终回复，避免把口头禅、催睡和俏皮每种情况继续做成单句修补。

### 第一批完成记录（2026-11-28，Claude）

**开关**：环境变量 `QQBOT_SEMANTIC_JUDGMENT=1`，默认关；已登记在 `features.ts` 的 `ENV_SWITCHES`。QQ 和 DSH 读同一个开关。关着时 QQ 不挂这个模块，DSH 不发起调用，行为基线 39/39 逐字一致，没有更新快照。

**改了什么**（三层分开）：

1. 模型的理解：共用约定放在 `dsh-plugins/dsh-linmengyao-memory/semantic-judgment.mjs`（加上 `.d.mts`），QQ 沿用 `playful-persona.mjs` 的做法直接引用。这份文件统一管类别（`care` 认真求关心 / `banter` 轻松接梗 / `closing` 没接就收 / `none` / `unclear`）、给模型的提示词、对话整理（只留两人说的话，取最后 6 条，每行截到 120 字）和严格解析，也管放进提示词的那一行和日志那一行。严格解析的要求：整段回答只能是一个 JSON 对象，字段只能是 category / evidence / uncertainty，三样都要有；每处依据给出行号和原文片段，片段必须在那一行里一字不差地出现；三种意图至少要有一处依据落在他最后说的那几行；不确定性超过 0.5 不用。
2. 程序允许做的：只有两样。第一，往「此刻」块新加的 `judgment` 槽放一句「你对他这几句的理解」，带上依据和把握，并注明不一定对、以原话为准。第二，在出口检查已有的重写选择里，用判断代替关键词来认「求哄」（care）和「转话题」（closing），重写的内容不变（`review-exit.ts`）。判断不当权限，不写进事实或记忆，也不作为对外发送的凭据。
3. 最终怎么说由她决定。QQ 和 DSH 读同一行理解，各自用自己的口气回复。

QQ 侧：`modules/semantic-judgment.ts` 在 assess 时发出调用，和召回之后的几步并行，到 `decideAt.deliberate` 取回结果。只对男朋友档的私聊发起；危机、主动找他、只想一想、快照这几种轮次不问。调用走执行器的小调用（不开思考，温度 0，最多 160 token，2.5 秒超时）。app.ts 只加了一行接线，同时把只用一次的 `askSmall` 内联掉，行数不变。
DSH 侧：只在已确认的主人私聊里，本轮第一次见到他原话时发出调用，和召回并行；同一轮的工具步骤沿用这次结果，这一轮结束就清掉。调用用 `QQBOT_LLM_API_KEY` 请求 OpenAI 兼容接口，默认 `judgmentBaseUrl`/`judgmentModel` 是 deepseek / deepseek-flash。没有密钥就不做判断。

**回退**：调用超时、出错、回答读不懂、依据对不上原文或证据不足、模型给 `unclear`、不确定性超过 0.5，这几种情况都不写判断，出口检查照旧走原来那两条正则。正则已改名为 `keywordCareRequest` / `keywordTopicShift` 作兼容入口，本批不删。

**日志**：只记类别、不确定性、依据几处、他这几句多少字，不记原话，也不带 QQ 号（QQ 侧不用会加 `[QQ号]` 前缀的联系人日志）。

**验收证据**（只用合成对话；假模型按剧本返回判断，不调真模型）：

- `test/semantic-judgment.test.ts`：覆盖严格解析的 15 种不认的情况；回退原因六种（超时、抛错、读不懂、拿不准、不确定性太高、他没说话）；那一行和日志不带原话和账号；模块的资格条件；开关关着时 `buildTurnModules` 不挂这个模块；下面那张对照表；明确求哄的原有用例在有判断时照样通过。
- `test/soul-plugin.test.ts`「QQ 和 DSH 对同一段合成对话读到同一份判断」：两边给模型的消息逐字相同，放给她的那一行相同，日志相同，判断对象相同。还核对了：开关关着不问；工具步骤不重复问；这一轮结束清掉；没确认的窗口不问；答非所问时退回。
- `test/app.test.ts`「私聊语义判断」：经 app.ts 接线和执行器跑一轮。开着时提示词里有那一行；关着、同学档、答非所问时都没有；日志不记原话和 QQ 号。
- 原有的 `review-exit-module.test.ts`、`prompt.test.ts` 的求哄用例，以及「两天联动」用例照旧通过；`npm test -w @qqbot/bot`、`npm run test:scripts`、`npm run typecheck`、`npm run baseline:fast -w @qqbot/bot`（39/39）都通过。

**对照表**：这张表出自 `semantic-judgment.test.ts` 的 `t.diagnostic`，开着 `QQBOT_PLAYFUL_PERSONA`。「判断」一列是假模型按剧本给的，所以这张表核对的是程序拿到判断之后怎么用、拿不到时怎么退回，并不代表真模型的准确率。出口检查只认两种情况（care 求哄、closing 转话题）。误拦指认成了其中一种，但他实际不是；漏认指他实际是其中一种，却没认出来。

| 类型 | 说法 | 他实际的意思 | 只看关键词 | 语义判断 | 草稿 | 关键词：最后 | 判断：最后 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 同意图不同措辞 | 原话求哄 | care | care | care | 「行吧，笨。」 | 重写 | 重写 |
| 同意图不同措辞 | 换个说法求关心 | care | - | care | 「行吧，笨。」 | 照发 | 重写 |
| 同意图不同措辞 | 撑不住了想被哄 | care | - | care | 「行吧，笨。」 | 照发 | 重写 |
| 同词不同意图 | 撒娇式哄我 | banter | - | banter | 「行吧，笨。」 | 照发 | 照发 |
| 同词不同意图 | 说回来是转正事 | closing | closing | closing | 「笑到半夜别赖我。」 | 重写 | 重写 |
| 同词不同意图 | 说回来是接着笑 | banter | closing | banter | 「你笑点也太低了吧。」 | 重写 | 照发 |
| 引用和转述 | 转述室友的话（分两条发） | none | care | none | 「行吧，笨。」 | 重写 | 照发 |
| 引用和转述 | 一句里转述 | none | - | none | 「行吧，笨。」 | 照发 | 照发 |
| 否定 | 不用哄我 | none | - | none | 「行吧，笨。」 | 照发 | 照发 |
| 否定 | 不换话题 | banter | closing | banter | 「你笑点也太低了吧。」 | 重写 | 照发 |
| 明确转话题 | 换个话题 | closing | closing | closing | 「你笑点也太低了吧。」 | 重写 | 重写 |
| 明确转话题 | 对了，转正事 | closing | - | closing | 「你笑点也太低了吧。」 | 照发 | 重写 |
| 证据不足 | 只引了旧话（解析不认） | care | care | 退回关键词（care） | 「行吧，笨。」 | 重写 | 重写 |
| 证据不足 | 模型拿不准 | closing | - | 退回关键词（-） | 「你笑点也太低了吧。」 | 照发 | 照发 |
| 证据不足 | 模型答非所问 | none | closing | 退回关键词（closing） | 「你笑点也太低了吧。」 | 重写 | 重写 |

15 条里，只看关键词误拦 4 条、漏认 4 条；有判断时误拦 1 条、漏认 1 条，这两条都是退回关键词的那几条，误差原样来自关键词。退回关键词的一共 3 条。这一批没有新加任何针对口头禅、催睡或俏皮的单句正则。

**还要用户和她点头才能开**：

- 这一项会改变她怎么理解他，按规矩要先 `ask-her`，再由用户同意。本批没有跑 `ask-her`：它要调真模型、读真实角色资料，不在这次的范围内。
- 每轮私聊多一次模型调用：QQ 走执行器，按 chat 计入每日调用额度；DSH 直接请求接口，最慢 2.5 秒，和召回并行。
- 这张对照表用的是假模型。上线前要用真模型在合成说法上跑一次准确率，这也要用户同意才能调。
- 待后续批次（C、D、H）再做：「累了又求哄就别催睡」那一条还是靠正则判断他前一句累没累；求哄 / 转话题以外的已有正则（`isApologyText`、`isExplanationText`、意图阶梯）没动。

## 第二批 · 人设、角色卡、DSH preset（跨端人设来源）

### 完成记录（2026-11-28，Claude）

用户授权：「你只做硬编码改造」「继续往下做就行，不用问她，把所有的硬编码拆解开」，所以这一批没跑 `ask-her`。行为不变：资料里没写新字段时，各端读到的文字和改造前一字不差。决策写在 [ADR 0353](../../docs/adr/0353-voice-single-source.md)。

**原来写死在哪 → 现在在哪**（资料里一处：`persona.yml` 新增可选的 `voice` 段；转换器写进卡的 `extensions.qqbot.voice`；原来的常量留在原处当内置默认）：

| 原来写死的 | 新的资料字段 | 卡上的键 | 谁读 | 内置默认（卡上没有这个键时） |
| --- | --- | --- | --- | --- |
| `playful-persona.mjs` 的 `PLAYFUL_PERSONA`（逗人的分寸） | `voice.playful` | `playful` | QQ 私聊（`language/prompt.ts`）、QQ 群聊（`social/group-room.ts`，同学档的卡）、DSH 已确认的主人私聊（记忆插件 `index.js` 的 `playfulPersonaOf`，读 `personaCardFile`） | 原常量 |
| `prompt.ts` 的 `QQ_PLAYFUL_STYLE`（QQ 私聊里的口气） | `voice.qq_private` | `qqPrivate` | 只有 QQ 私聊 | 原常量（改为导出） |
| `persona-to-card.ts` 的 `OUTPUT_RULE` 后三句（讲题、对方难过时、身材雷区） | `voice.card_notes` | 不上卡的 voice，转换时接在输出规则后面写进 post_history_instructions | QQ 私聊、DSH 的 PERSONA.md | `DEFAULT_CARD_NOTES` |
| `persona-render.ts` 的 `CASUAL_CHAT_NOTE`（桌面闲聊约定） | `voice.desktop_chat` | `desktopChat` | 只有 DSH 的 PERSONA.md（`scripts/build-dsh-persona.mjs`） | 原常量（改为导出） |
| `presets.cjs` 四个模式写死的 persona prefix；`scripts/dsh/her-identity.txt` | `voice.desktop_identity` | `desktopIdentity` | DSH preset：新文件 `dsh-plugins/dsh-linmengyao-preset/her-prefix.cjs` 在组 preset 时现读卡，`presets.cjs` 里只剩 `require("./her-prefix.cjs").herPrefix()`；`scripts/dsh/apply-her-prefix.mjs`、`check-her-identity.mjs` 先认卡（加了 `--card`） | presets：`FALLBACK_PREFIX`（和 `cordis.patch.yml` 那一座的 prefix 一字不差）；apply / check：`her-identity.txt` |
| `build-dsh-persona.mjs` 的 `user: '宝宝'` | `voice.calls_him` | `callsHim` | 只有 DSH 的 PERSONA.md（`{{user}}`） | 「宝宝」 |

**回退规则**：卡上没有这个键（资料没写、旧卡、卡读不到）用内置默认；有这个键但是空串，说明这一档看不到，就不放，也不退回内置默认。`desktopIdentity`、`callsHim` 不能为空，空串也用内置默认。

**留在代码里、不归资料管的**：做不到的事和格式（`OUTPUT_RULE` 前四句、`FEWER_RULES_BASICS`）、system_prompt 那句框架、段落标题、QQ 只注入哪几段事实（`contact.ts` 的 `PERSONA_FACT_SECTIONS`）、出口检查的禁词。规则的先后不变：做不到的事和格式在前，表达偏好其次，档位分寸最后；QQ 私聊的口气仍排在卡末尾那段之后。

**按档位披露**：`voice` 每条都要写 `tiers`，校验、档位引用检查和隐私检查（这一档的禁用词）都覆盖这一段。QQ 私聊只读 `playful`、`qqPrivate`，群聊只读 `playful`，DSH 只读 `playful`、`desktopChat`、`callsHim`、`desktopIdentity`，谁都不读别人那几条。

**顺手修的**：`build-presets.mjs` 原来取 `insert[0]`，加了 `guard.js` 那一行以后就取错了（再跑会抛错）；改成按 `config.plugins` 找，并在生成前核对 `FALLBACK_PREFIX` 和 `cordis.patch.yml` 一致。`soul-plugin.test.ts` 的 `boot()` 原来不给 `personaCardFile`，会去读本机的真实卡；现在默认指到临时目录。

**验收证据**（只用合成角色，不调真模型）：

- 合成 `source/persona.yml` 写了 voice 段，值就是上面这些内置默认（桌面身份里名字换成「测试角色」）。`npm run convert:synthetic` 重新生成后，`st/` 的 13 张卡只多了 `extensions.qqbot.voice`，post_history_instructions 一字没变。
- 行为基线 `npm run baseline:fast -w @qqbot/bot` 39/39 逐字一致，没有更新快照。
- `packages/character-tools/test/voice.test.ts`：生成物和提交的 `st/` 逐字节相同；不写 voice 时卡里除了没有 voice 键，其他内容和写了内置默认时完全一样；按档位给的时候，看不到的档位是空串，card_notes 能按档位改写，看不到的就不带；不认识的键、没写 tiers、档位名写错都会报错；存回去不丢；禁用词写进 voice 时隐私检查能查出来。
- `packages/bot/test/persona-voice.test.ts`：合成卡的 voice 等于内置默认；7 个档位在开关开着时，有 voice 和没 voice 拼出的 QQ 提示词逐条相同；QQ 私聊用卡上的文字，空串不放，桌面那几条不读；PERSONA.md 只读 `desktopChat` 和 `callsHim`，不带 QQ 口气；`herPrefix` 的回退和 `QQBOT_PERSONA_CARD`；`presets.cjs` 四处都是现读；卡上 voice 类型不对会报错。
- `soul-plugin.test.ts`「跨端人设来源」：DSH 的 `[她的设定]` 读卡上的 `playful`，没有卡用内置默认，空串不放，QQ 口气和桌面闲聊约定不进这一块。
- `app.test.ts`「跨端人设来源」：经 app.ts 走一遍。分寸只给男朋友档和同学档，QQ 口气和桌面三条只给男朋友档。男朋友档私聊拿到分寸和 QQ 口气，陌生人档私聊两样都没有，群聊（同学档承认版卡）只有分寸；三处都读不到桌面三条，也读不到内置默认。
- `npm test -w @qqbot/bot`、`npm test -w @qqbot/character-tools`、`npm run test:scripts`、`npm test -w koishi-plugin-qqbot`、`npm run typecheck` 都通过。

**用户写人设 / 自传时要填的字段**（填在本机 `characters/linmengyao/source/persona.yml` 顶层，和 `social` 同级，这里只写字段名和含义，不写内容）：

```yaml
voice:
  playful:            # 逗人的分寸：气氛对了先逗一句、被回撩时害臊、没接就收住。QQ 私聊、QQ 群、DSH 私聊都读（QQBOT_PLAYFUL_PERSONA 开着时）
    text: …
    tiers: [...]      # 给哪些档；群里用同学档的卡，想让群里也有就要含 classmate
  qq_private:         # 只给 QQ 私聊的口气，排在卡末尾那段之后（同一开关）
  card_notes:         # 卡末尾输出规则后面的表达偏好（今天是讲题、对方难过时、身材雷区三句）；写了就替换那三句
  desktop_chat:       # 只给 DSH 桌面人设（PERSONA.md）末尾的闲聊约定，一般只给 boyfriend
  desktop_identity:   # DSH preset 的身份前缀（presets.cjs 四个模式和 apply-her-prefix.mjs 都用它），只给 boyfriend
  calls_him:          # DSH 桌面人设里她对他的称呼（{{user}} 换成它），只给 boyfriend
```

每条和人设别的字段一样，可以写 `variants`（按档位改写）和 `note`。哪条不写，那一端就照旧用内置默认；写了就换成资料里的，看不到的档位就不放。填完以后依次：`npm run convert -w @qqbot/character-tools`（生成本机的卡，隐私检查会查禁用词）、`npm run test:real`、`node scripts/build-dsh-persona.mjs`（重新生成 PERSONA.md）。要让 DSH 那台的 profile 也换成新身份，就跑 `node scripts/dsh/apply-her-prefix.mjs`，再按 ADR 0346 整个退出应用重开。

**要用户确认 / 决定的**：

- 填了 `desktop_identity` 以后，四个内置模式（presets.cjs）和 profile 里的 preset-cordis（apply-her-prefix）会用同一段身份。今天这两处是两段不同的文字：短的那段，和 A4（her-identity.txt）。这样就统一了，也就是 ADR 0346 说的「两处文案单一来源」。用哪一段的内容来填，由用户定。
- `scripts/dsh/her-identity.txt` 里有真实姓名，而仓库是公开的。填进资料以后，这个文件只是回退用；要不要删、怎么处理，由用户定。这一批没动它。
- 线上和 DSH 那台都没重启、没重载。presets.cjs 的改动要等 DSH 重新组 preset（新开会话或整应用重开）才生效，生效后文字不变。

**还写在代码里、归后面模块的称呼**：群里认她的名字 `social/group-chat.ts` 的 `HER_NAMES`（群聊 H）；记忆插件存对话用的「宝宝：」「林梦瑶：」和 `MEMORY_IGNORED_ENTITIES`（记忆 I/J）；`scripts/dsh/set-user-alias-hint.mjs` 那句别名提示；`cordis.patch.yml` 里 linmengyao 那一座的 prefix（要在 DSH 桌面上验过 `!!js` 现读以后再改）。控制台「林梦瑶」页面还没有 voice 这一页，存别的部分时这一段原样保留。另外，出口检查（`modules/review-exit.ts`）在认真求哄时会重写「行吧」「笨」这类口头禅。这条规则和今天 `qq_private` 里的「别用「行吧」「笨蛋」或「笨」」是配套的，仍然写死在代码里。用户改了 `qq_private` 以后，出口检查不会跟着变，这一项留给「语言与理解（C）」那一批处理。

### 第一批补验 · 真模型，合成私聊

基准 `e03f4388`。使用 `deepseek-flash`、温度 0、160 token、项目的 2.5 秒时限。QQ 走实际语义模块和聊天模型客户端，DSH 走实际插件的私聊钩子和默认模型请求代码；都用临时目录和合成账号，记忆接口给空结果。每端各 16 条独立模型请求，14 条有明确人工标签，另有「嗯」和省略号两条歧义输入。未启动正式服务、未发真实 QQ。

| 项目 | QQ | DSH |
| --- | --- | --- |
| 明确的求关心、转正事或结束 | 7 条均识别，漏判 0 | 7 条均识别，漏判 0 |
| 轻松接梗 | 3 条中 2 条正确；「不哄我就不睡了」被判成认真求关心 | 同样有 1 条误判 |
| 引用、转述和否定求哄 | 直接引用正确；同句转述和否定求哄退回关键词后均未命中；分两条转述退回关键词后误认成求哄 | 直接引用、否定求哄正确；两条转述拿不准，均不注入判断 |
| 「嗯」和省略号 | 两条均返回不确定性 0.55，退回关键词且未匹配 | 两条都不注入判断 |
| 合计 | 11 条可用模型判断，其中误判 1 条。回退 5 条。计入关键词回退后，求关心或转场误触发 2 条，漏判 0 | 12 条可用判断，其中误判 1 条。回退 4 条，均没有注入判断；明确的求关心或转场漏判 0 |

统计中，主动放弃判断与把话判断错是两件事。DSH 回退表现是不给提示词增加判断行；QQ 回退仍可能触发旧正则。此前假模型对照的误拦和漏认数字不能和这组真模型统计直接比较。另复跑 5 项含 QQ 入口、DSH 同源、回退对照及两天联动的合成测试，均通过。

结论是接线和回退路径通过验证，真实判断仍有两处主要缺口：玩笑形式的求哄会被两个入口共同误认，连续消息中的引文在 QQ 回退时会被当成本人的请求。开关保持默认关闭。按本轮仅复验的范围，没有改语义判断、回退或记忆阈值代码。

## 第三批 · 记忆、遗忘和技能（I、J）：记忆阈值

### 完成记录（2026-11-28，Claude）

用户授权：「你只做硬编码改造」「继续往下做就行，不用问她，把所有的硬编码拆解开」，所以这一批没跑 `ask-her`。这一批分两部分。第一部分把阈值统一放进配置：默认值就是原来写死的数，一个都没改。第二部分是一项模型判断，挑「想起来的这几条里哪几条和他此刻说的有关」，放在新开关后面，默认关。两个开关都关着时，行为基线 39/39 逐字一致，没有更新快照。

**一张表**：`dsh-plugins/dsh-linmengyao-memory/memory-thresholds.mjs`（加上 `.d.mts`），QQ 和 DSH 都从这里拿数。QQ 经 `packages/bot/src/memory/thresholds.ts` 读，DSH 由插件 `index.js` 直接 import。每一项写了默认值、允许范围、谁读、原来写在哪、是什么意思。readers 里同时有 qq 和 dsh 的项，就是两边共用的同一个概念，两边只有这一个数。

**要调**：环境变量 `QQBOT_MEMORY_THRESHOLDS` 指向一个 JSON 文件，只写要改的键，例如 `{"clearDays": 10}`。这个变量已登记在 `features.ts` 的 `ENV_SETTINGS`，它是一个路径，不是开关。QQ 和 DSH 读同一个变量、同一个文件，都经 `loadMemoryThresholds` 解析。解析是严格的：文件读不了、不是 JSON 对象、有不认识的键、值不是整数、超出范围、clearDays 大于 vagueDays，只要有一样不对，**整个文件都不用**，两边一起退回默认值，不会出现一边用新数、一边用旧数。进程启动时读一次，所以改了要重启 Koishi，并重开 DSH 插件。DSH 只在调过或文件没用上时记一行日志，内容是键名和数，不写路径和文件内容；全部默认时不记，和原来一样。

**原来写死在哪 → 表里的键**（默认值）：

| 键 | 默认 | QQ 原来在 | DSH 原来在 |
| --- | --- | --- | --- |
| `clearDays` / `vagueDays` | 7 / 30 天 | `fading.ts` CLEAR_DAYS / VAGUE_DAYS | `index.js` MEMORY_CLEAR_DAYS / MEMORY_VAGUE_DAYS |
| `crossWindowMs` | 6 小时 | `cross-recent.ts` CROSS_WINDOW_MS | `index.js` CROSS_WINDOW_MS |
| `crossLineChars` | 200 字 | `cross-recent.ts` CROSS_LINE_CHARS | `index.js` CROSS_LINE_CHARS |
| `crossTailBytes` | 64 KiB | `cross-recent.ts` TAIL_BYTES | `index.js` CROSS_TAIL_BYTES |
| `desktopKeepMs` | 14 天 | `desktop-log.ts` DESKTOP_LOG_KEEP_MS | `index.js` DESKTOP_KEEP_MS |
| `desktopTextChars` | 600 字 | `desktop-log.ts` DESKTOP_LOG_TEXT_CHARS | `index.js` recordDesktopTurn 的 600 |
| `inboxMaxAgeMs` | 30 天 | `dsh-inbox.ts` INBOX_MAX_AGE_MS | `index.js` INBOX_MAX_AGE_MS |
| `recallTimeoutMs` | 3 秒 | `config.ts` DEFAULTS.memory.recallTimeoutMs（`modules/memory.ts` 的兜底也读它） | `index.js` recallAll 的 3000 |
| `feelingCoarseAfterDays` | 90 天 | `emotion/feeling-ledger.ts` COARSE_AFTER_DAYS | `index.js` FEELING_COARSE_AFTER_DAYS |
| `rawMessages` | 80 条 | `fading.ts` RAW_MESSAGES | — |
| `maxRecalled` / `sharedRecalled` / `personRecalled` / `todayOthers` / `sameThingRecalled` | 12 / 6 / 6 / 3 / 2 条 | `long-term.ts` 同名常量 | — |
| `recallTokens` / `dayRecallTokens` | 1000 / 2000 | `long-term.ts` RECALL_TOKENS / DAY_RECALL_TOKENS | — |
| `maxQueryChars` | 300 字（只能往小调） | `long-term.ts` MAX_QUERY_CHARS | — |
| `recalledLineChars` | 200 字 | `long-term.ts` formatRecalled 的 200（新常量 RECALLED_LINE_CHARS） | — |
| `recallBreakerTimeouts` / `recallBreakerMs` | 2 次 / 60 秒 | `long-term.ts` RECALL_BREAKER_*（熔断 4d6a0ff6 照旧） | — |
| `memoryTimeoutMs` | 30 秒 | `config.ts` DEFAULTS.memory.timeoutMs | — |
| `desktopMaxTurns` | 3 轮 | `cross-recent.ts` DESKTOP_MAX_TURNS | — |
| `notebookMaxAttempts` / `notebookMaxAgeMs` | 80 次 / 30 天 | `life/notebook-learning.ts` MAX_ATTEMPTS / MAX_AGE | — |
| `desktopPick` / `desktopMaxChars` | 6 条 / 1400 字 | — | `index.js` DEFAULTS.pick / maxChars |
| `desktopRecallTokens` | 1200 | — | `index.js` recallBank 的 max_tokens |
| `bankListTimeoutMs` | 2.5 秒 | — | `index.js` allBanks 的 2500 |
| `qqRecentLines` | 10 句 | — | `index.js` qqRecentBlock 的 10 |

原来的常量名都还在，只是改为从表里取值，别处的引用一处没动。各端自己的配置仍然优先：QQ 的 `config.json` 里写了 `memory.timeoutMs` / `memory.recallTimeoutMs`，就以 config.json 为准（控制台表单的默认值跟着表走）；DSH profile 里写了 `pick` / `maxChars`，也以 profile 为准。所以 `recallTimeoutMs` 只有在 config.json 没写的时候，才保证两边是同一个数。

**留在代码里、不进这张表的**：这些是保护，不是调参。包括 Hindsight 回应的字节上限和条数上限（`hindsight.ts`）、撤回清单留多少个（`history.ts` 的 200）、收件箱去重留多少个 id、两台钟差的 60 秒容忍、`MAX_QUERY_CHARS` 的 300 上限本身，以及 `IMPORTANT_TOPICS` 正则和 `MEMORY_IGNORED_ENTITIES` 名单（这两项是规则，不是数）。另外有几项属于运维或别的模块，留给后面的批次：记忆对账的间隔（`RECONCILE_*`）、关系概况和实体名多久重读、`OPEN_EPISODE_STEP`、补回（backfill）、DSH 的 `invalidateSimilar` 那两处 3 秒和 `limit=500`、bank 列表缓存 60 秒、`SELF_SAID_CHARS`、在场租约、`memoryDistance` 的远近分档。

**记忆相关性判断**（新开关 `QQBOT_MEMORY_RELEVANCE=1`，默认关，已登记在 `ENV_SWITCHES`，QQ 和 DSH 读同一个开关）：

1. 模型的理解：共用约定放在 `dsh-plugins/dsh-linmengyao-memory/memory-relevance.mjs`（加上 `.d.mts`），管提示词、候选整理、严格解析、取舍和日志那一行。对话整理沿用第一批的 `judgmentConversation`，那一份约定没改。候选整理是去掉开头的「- 」和 `<<…>>` 标记，每条截到 160 字，最多给模型看 12 条，超出的照规则留着。模型只回 `{"keep":[编号],"uncertainty":0–1}`。严格解析的要求：只能有这两个字段；编号是不重复的整数，并且都在候选范围内；不确定性超过 0.5 不用。
2. 程序允许做的：只能从规则已经挑好、准许放给她的那几条里**去掉**几条，不加、不换、不改字。账号隔离（ownerBank / scope）、撤回、变淡、同一件事别太多，这些在召回时就已经算过，所以模型怎么挑，都挑不进她本来读不到的东西。判断不当权限，不写进事实或记忆，也不作为对外发送的凭据。模型说一条都没关系时，这一段就不放。
3. 最终怎么说由她决定。

QQ 侧：`modules/memory-relevance.ts` 排在记忆模块后面。在 `decideAt.recall` 召回完之后发出调用，和后面几步并行，到 `decideAt.deliberate` 取回结果，只改他的私人记忆那一段（`facts.recall.recalled`）。公共记忆、被提起的人的记忆、工作房、桌面这几段都不动。只对男朋友档的私聊发起；危机、主动找他、只想一想、快照这几种轮次不问。调用沿用执行器的小调用（`semanticAsk`），上限是 120 token、2.5 秒；`turn-modules.ts` 加了一行接线，app.ts 没改。
DSH 侧：只在已确认的主人私聊里，他刚开口的那一步（最后一条是他说的）才问；工具步骤照规则。调用用 `QQBOT_LLM_API_KEY` 请求 `judgmentBaseUrl` / `judgmentModel`，和语义判断用同一个接口，没有密钥就不判断。DSH 这一步排在召回后面，没有和别的步骤并行，所以开着时每轮最多慢 2.5 秒。

**回退**：超时、出错、回答读不懂、编号越界或重复、不确定性超过 0.5、他没说话、没有候选，这几种情况一律照规则全放，和关着时一样。

**日志**：只记候选几条、留了几条、不确定性和退回原因。不记记忆内容，不记原话，也不带 QQ 号。

**验收证据**（只用合成角色和合成记忆；Hindsight 和模型都是假的，不连真服务）：

- `test/memory-thresholds.test.ts`：把改造前写死的数逐个抄下来，核对默认值一模一样，没有多也没有少；QQ 各处的常量、`DEFAULTS.memory`、DSH 插件导出的值在没设变量时都是默认值；源码检查表里每一项都真的接上了，QQ 读的在 `packages/bot/src` 里用到，DSH 读的在 `index.js` 里用到，共用的两边都用到；严格解析覆盖 9 种不认的情况，日志不写路径和文件内容。**两边一致**：新开一个进程，设好 `QQBOT_MEMORY_THRESHOLDS` 指向临时文件，QQ 和 DSH 读到的整张表相同；对同几条合成旧事，QQ 的 `clarity` 和 DSH 的 `desktopMemoryClarity` 给出相同结果，调成 10 / 20 天以后两边一起变；DSH 写桌面回合截的字数等于 QQ 认的上限。文件里有不认识的键时，两边一起退回默认。
- `test/memory-relevance.test.ts`：覆盖严格解析的 19 种不认的情况；回退原因七种；候选超过上限时只问前 12 条；日志不带内容和账号；QQ 模块只改私人记忆那一段，别的几段一个字不动；资格条件；开关关着时 `buildTurnModules` 不挂这个模块，开着时排在记忆模块之后。
- `test/soul-plugin.test.ts`「记忆相关性判断：QQ 和 DSH……」：同一段合成对话、同几条记忆，两边给模型的消息逐字相同，留下的相同，日志相同。还核对了：开关关着不问、照规则全放；工具步骤不再问；没确认的窗口不问；答非所问和编号越界时照规则全放；模型一直不回时到点照规则全放，这一轮照常；别人 bank 里的不查，也挑不进来。
- `test/memory-relevance-app.test.ts`：经 app.ts 和执行器跑一轮。开着时只问一次，提示词里只剩挑中的两条，日志一行；关着时不问、全放；模型想挑进第 4 条时照规则全放；另一个账号（闺蜜档）只读她自己的 bank，读不到男朋友的，也不问相关性；**记忆超时时照常回复**，不带记忆，也不问相关性。
- 要求保留的几条，原有用例照旧通过：熔断（`memory-recall-breaker-review.test.ts`）；撤回传播、派生摘要失效、**重启后旧摘要不复活**（`memory-derived-app-review.test.ts`「重启迁移真实recalled元数据……」）；**换账号读不到**（`soul-plugin.test.ts`「同一个她」那一组、`app.test.ts`「隔天接续……换账号问同一句读不到」）；**经验只改变对应场景**（`notebook-learning.test.ts`「……偏好按场景……」，上限现在从表里读）；召回标记拆除（b8c6f7bd 的用例）。
- `npm test -w @qqbot/bot`、`npm run test:scripts`（232）、`npm test -w koishi-plugin-qqbot`（115）、`npm run typecheck`、`npm run baseline:fast -w @qqbot/bot`（39/39）都通过。`docs/modules/memory.md` 已重新生成。

**未结项**：

- **另一台未提交的调参还没对照**：盘点时另一台的工作区有一份尚未提交的记忆窗口调整，这台看不到。请 DSH 那台拿这张表的键逐个对照：要保留的，写成一份 `QQBOT_MEMORY_THRESHOLDS` 覆盖文件，不要再改源码里的数；或者在信箱里把键和值告诉 Claude。对照之前，表里的值仍然是已提交版本的值。
- DSH 的相关性调用沿用 `createJudgmentAsk`，输出上限是 160 token；QQ 是 120。回答只有一行 JSON，影响不大，但两边不完全一样。
- 这一批只做了「相关性」这一项判断。下面几项还靠固定规则，留作后续：「一提就想起」靠实体名字面包含（`fading.ts` 的 `recognizes`，DSH 同一条）；公共记忆和被提起的人的记忆没有相关性判断；「引用还是只当背景」没有分开；DSH 的 `IMPORTANT_TOPICS` 正则；读书笔记经验的保留规则（`notebook-learning.ts` 的 `learned()`：先按日期没找到、后按主题找到才记成经验）和请求识别的那几条正则。
- 相关性判断的准确率只用假模型核对过接线和回退，还没用真模型在合成对话上跑过。

**要用户决定才能开**：

- `QQBOT_MEMORY_RELEVANCE` 会改变她想起什么，按规矩应先 `ask-her`，再由用户同意。本批按用户授权没问，但开关要不要开由用户定。
- 开着时，每轮私聊多一次模型调用：QQ 按 chat 计入每日调用额度；DSH 直接请求接口，每轮最多多等 2.5 秒。
- 上线前要不要先用真模型跑一次准确率（要调真模型，需用户同意）。
- 要不要写 `QQBOT_MEMORY_THRESHOLDS` 覆盖文件、改哪几个数（例如接受另一台的窗口调整）。改了要重启 Koishi，DSH 要重开插件，属于「改线上开关 / 重启」，需要用户点头。线上和 DSH 那台这一批都没重启、没重载。

## 第四批 · 语言与理解（C）

### 完成记录（2026-11-28，Claude）

用户授权：「你只做硬编码改造」「继续往下做就行，不用问她，把所有的硬编码拆解开」，所以这一批没跑 `ask-her`。做了四件事：一是把出口检查里只管口气的那几样归进一张软风格规则表，严厉程度从一处调；二是给第一批的共用判断约定加了「推掉 / 拒绝」「纠正理解」两类；三是补第一批补验发现的两处缺口；四是主人当场纠正时那一轮的提示改由判断来认。开关都关着、也没设覆盖文件时，行为基线 39/39 逐字一致，没有更新快照。

**盘点**（入口文件里每一条写死的风格规则、说法正则和重写触发条件）。分类：(a) 安全、能力、事实、格式和故障兜底，留在代码里；(b) 软风格偏好，挪进配置，默认值就是今天的值；(c) 意图识别，开了 `QQBOT_SEMANTIC_JUDGMENT` 时由共用判断来认，正则留作兼容回退。

| 文件 | 条目 | 类 | 这一批怎么处理 |
| --- | --- | --- | --- |
| `language/prompt.ts` | `keywordTopicShift`（「说回来 / 换个话题 / 说回正事」），决定卡末尾放 QQ 口气还是「这一轮对方已经翻篇」 | c | 有判断按判断；开着但退回时按关键词，分几条发的转述不认（`recognizes`，经 `contact.ts` 传 `playfulClosing`）；没开照旧。正则保留，对没写转场词的说法仍漏认 |
| `language/prompt.ts` | 「【QQ 私聊这一轮】对方已经翻篇……」那段文字 | b（人设文字） | 未动。它属于人设，应和 `voice.qq_private` 一起进资料，留给人设那边（见未结项） |
| `language/prompt.ts` | `QQ_PLAYFUL_STYLE` | b | 第二批已经改为读 `voice.qq_private`，这里只是内置默认 |
| `language/prompt.ts` | 预算放不下时的两句兜底、ST 预设结构、日期行 | a | 留在代码 |
| `modules/review-exit.ts` | `keywordCareRequest`（「我认真想听你哄我一下」） | c | 同上，走 `recognizes`；兼容入口不删 |
| `modules/review-exit.ts` | 认真求哄时追加的 `行吧` `笨` `认真想听你哄我` `re:笑点…低` | b | 改成表里的 `careAvoid` |
| `modules/review-exit.ts` | 他前一句累了（`忙了一整天 / 累了 / 今天…很累`）的判断 | c | 未接判断（判断只读他最后那几句）。留着正则，见未结项 |
| `modules/review-exit.ts` | 累了又求哄时追加的催睡 / 晚安正则 | b | 改成表里的 `careTiredAvoid` |
| `modules/review-exit.ts` | 转话题时追加的 `re:笑点…低`；前一句说笑话、新这句不带「笑」时追加的 `re:笑话\|笑点\|笑(到\|成\|够)` | b（追加的说法）/ c（「笑话」「笑」两处字面判断） | 说法改成 `closingAvoid` / `closingJokeAvoid`；两处字面判断留着 |
| `modules/review-exit.ts`、`modules/candidates.ts`、`social/outbox-host.ts` | `ODD_BODY_WORDS`（医书词、小说神态）、`STILTED_WORDS`（书面腔）并进禁用词 | b | 三处都改成从表里拿（`styleBannedWords()`，`oddBodyWords` / `stiltedWords` 两个开关）。词表本身还在 `expression.ts` |
| `modules/review-exit.ts` | 卡上的禁用词、`fewerRules` 的取舍、「QQ 文字里的抱抱」打开文字亲密检查、没有上下文时危机回合发固定兜底 | a | 留在代码 |
| `language/speech-check.ts` | 助手腔 `SERVICE`、算账、怪他没说、比委屈、重复（开头 / 口头禅 / 原话）、叮嘱重复 `NAGS` | b | 每一类在表里有一个开关（`service` `ledger` `blame` `contrast` `repeat` `nag`），关掉的那一类在 `exit-check.ts` 的 `strip()` 里过滤（`ReviewOptions.skip`）。判据和门槛（`REPEAT_AT`、`RECENT_REPLIES`、口头禅表）留在代码，见未结项 |
| `language/speech-check.ts` | 书的进度数字 | a（事实） | 留在代码 |
| `language/exit-check.ts` | 做不到的事 `PROMISE` / `DM_SENT`、照抄语音图片 `MEDIA_LINE`、编对话 `SCRIPT`、B 站私信标记、内部标记 `<<…>>`、QQ 里没有的表情 | a | 留在代码 |
| `language/exit-check.ts` | 文字亲密推回当面 `TEXT_INTIMACY_DEFERRAL` | a | 留在代码（在 HARD 集合里，事关文字互动算不算数） |
| `language/exit-check.ts` | 危机回合的方法 / 敷衍 / 收尾 / 答应过去 / 八股，以及三段固定兜底 | a | 留在代码 |
| `language/exit-check.ts` | 小黄脸频率（`MAX_FACES`、`FACE_WINDOW*`）、句尾问号 `tidyQuestionMarks` | b | 未动，留给「观察、隐私与质量（K）」，见未结项 |
| `life/understanding.ts` | `CORRECTION`（「不是这个意思 / 我说的是 / 你理解错」）用在当场纠正的提示 `correctionReplyLine` | c | 有判断时按 `correction` 认，没有照旧按正则（`judgedCorrection` → `immediateCorrection` 第三个参数） |
| `life/understanding.ts` | 同一个 `CORRECTION` 用在 `app.ts` 记纠正 `recordCorrection` | a（落盘只按原话） | 不看判断。判断不能用来落账，这是第一批定的边界 |
| `life/understanding.ts` | `DECLARED_INTENT` / `DENIED_ANGER` / `REFERS_BACK` / 两天 / 引号：把待确认改成已澄清 | a（确认要有他的原话） | 不看判断。原话、猜测、确认、修正照旧分开存（`UNDERSTANDING.json` 的 original / hypotheses / revision.evidence / interpretation） |
| `shared-understanding.mjs` | `isAmbiguousAcknowledgement`（「行 / 好 / 嗯，你去忙吧」），两种固定的猜测 | a（猜测只当猜测） | 不看判断 |
| `life/understanding.ts` | 旧纠正提醒（二字词撞上至少两个、30 天、留 20 条） | 召回规则 | 未动，归记忆（I、J） |
| `life/understanding.ts` | `correctionReplyLine` 那句提示的文字（先复述、别默认自己错、别编原因） | a（诚实约束） | 留在代码 |
| `language/intent.ts` | 意图阶梯约 40 条正则：收尾 `ENDING`、提问、要她陪 / 哄 `ASKS_FOR_HER`、亲密邀约、网络梗、好消息、逗她、难过、磨她 `PRESSING_ON`、管她 `CONTROLLING`、他推掉邀约 `DECLINES_INVITE`、她的拒绝 `REFUSAL_WORDS`…… | c | 未接判断：`decideAt.intent` 在判断取回的 `decideAt.deliberate` 之前。「推掉 / 拒绝」「纠正」两类目前只作为「你对他这几句的理解」那一行给她，见未结项 |
| `language/intent.ts` | 危机标记、要「现在」的照片发不了、被说像 AI、问是不是真人 | a | 留在代码 |
| `emotion/affect.ts` `isApologyText`、`emotion/grievance.ts` `isExplanationText` | 道歉 / 解释有没有接住 | c | 未动，归「心境与恢复（D）」 |

**一张软风格规则表**：`packages/bot/src/language/style-rules.ts`（已登记进 `platform/modules.ts`，`docs/modules/language.md` 已重新生成）。只有 QQ 读，DSH 没有出口检查。

| 键 | 默认 | 原来写在哪 |
| --- | --- | --- |
| `strictness` | `standard` | 新加的总档。`relaxed` 表示软检查全关、四组说法清空，只剩硬规则 |
| `service` / `ledger` / `blame` / `contrast` / `repeat` / `nag` | 全 `true` | `speech-check.ts` 的六类说话毛病（还要配置 `speechCheck` 开着，`fewerRules` 照旧会把它关掉） |
| `oddBodyWords` / `stiltedWords` | `true` | `expression.ts` 两张词表，出口检查、挑候选、留话出站三处共用 |
| `careAvoid` | `行吧`、`笨`、`认真想听你哄我`、`re:笑点[^。！？]{0,5}低` | `review-exit.ts` |
| `careTiredAvoid` | `re:晚安\|早点睡\|…\|(?:闭眼\|躺下)(?:就)?睡` | `review-exit.ts` |
| `closingAvoid` | `re:笑点[^。！？]{0,5}低` | `review-exit.ts` |
| `closingJokeAvoid` | `re:笑话\|笑点\|笑(?:到\|成\|够)` | `review-exit.ts` |

**要调**：环境变量 `QQBOT_STYLE_RULES` 指向一个 JSON 文件，只写要改的键，例如 `{"strictness": "relaxed", "repeat": true}`。这个变量已登记在 `features.ts` 的 `ENV_SETTINGS`，它是路径，不是开关。解析是严格的：文件读不了、不是 JSON 对象、有不认识的键、strictness 不对、开关不是布尔、说法不是非空短字符串、`re:` 正则编不过或为空、一组超过 40 条，只要有一样不对，**整个文件都不用**，全部退回默认。进程启动时读一次，改了要重启 Koishi。改过或文件没用上时，出口检查第一次运行记一行日志，只写档位和键名，不写路径和说法；全部默认时不记。

那四组说法和角色卡的 `voice.qq_private` 是配套的。今天 qq_private 写着「别用「行吧」「笨蛋」或「笨」」，出口检查就拦「行吧」「笨」。用户改了 qq_private 的这一句，要在覆盖文件里把 `careAvoid` 一起改掉（第二批记下的那条未结项，现在有地方改了，但还不会自动跟着变）。

**共用判断约定的扩展**（`dsh-plugins/dsh-linmengyao-memory/semantic-judgment.mjs` 和 `.d.mts`，没有另起一份）：

- 新加两类：`refusal`（推掉 / 拒绝她刚提的事）、`correction`（纠正她对他的话的理解）。`JUDGMENT_INTENTS` 列出必须有一处依据落在他最后那几行的类别，这两类也在里面。严格解析的其他规则不变：只能有三个字段、原文片段一字不差、不确定性超过 0.5 不用。
- 放给她的那一行多了两种说法：「他像是在推掉或者不想要你刚才提的事」「他像是在纠正你刚才对他的话的理解」。仍然带依据和把握，注明不一定对、以原话为准。DSH 那边直接读这一行，没有改插件代码。
- **缺口一**（玩笑式求哄被判成认真求关心）：提示词里加了一条，「不哄我就不睡了」「不哄我我就闹」「哄我一下嘛~」这类撒娇、耍赖、拿条件开玩笑的话算 banter。只有他同时说了自己真的累、难受、委屈，或者明说是认真的，才算 care。同时写明了分几条发的转述也不算他的要求。这一处只改了提示词，判得对不对，要用真模型复跑才能确认（见要用户决定的）。
- **缺口二**（QQ 退回关键词时，把分两条发的引文当成他自己的请求）：新函数 `reportedSpeech(conversation)`。他最后连着发的那几行里，最后一行前面有一行以转述的引子结尾（「说了一句：」「回了句」、冒号、没关上的引号），就认为是转述。他自己对她说的引子不算（「我跟你说：」「问你个事：」「我说」）。QQ 的 `recognizes` 只在**开着语义判断、这一轮退回了**的时候用它（`TurnFacts.semanticJudgmentFallback` 由语义模块在退回时写）。没开时一个字都不变，所以正则本身没改，基线不受影响。DSH 没有关键词回退，不用它。

**程序允许判断做的**（比第一批多一样）：一是往 judgment 槽放那一行；二是出口检查和卡末尾那段，在已有的选择里用判断来认「求哄 / 转话题」；三是新加的：主人当场纠正时那一轮的修复提示（`self-memory.ts` → `app.ts` 的 `immediateCorrection` → `correctionReplyLine(text, judged)`），有判断按判断认，没有照旧按 `CORRECTION`。判断仍然不当权限，不写进事实或记忆，也不作为对外发送的凭据。记下纠正、待确认改成已澄清，都只按他的原话和规则走。

**回退**：判断不能用的情况（超时、出错、读不懂、依据对不上、拿不准）和第一批一样，一律按关键词。多出来的一条：开着时退回，分几条发的转述不认。

**验收证据**（只用合成对话和合成角色；模型都是按剧本回答的假模型，不调真模型）：

- `test/language-understanding.test.ts`（14 项）：表的默认值和改造前写死的逐字相同，没有多也没有少；`styleBannedWords()` 等于原来的 `[...ODD_BODY_WORDS, ...STILTED_WORDS]`；默认时不跳过任何一类、不记日志；`relaxed` 和逐键覆盖都生效；严格解析覆盖 16 种不认的情况，另有读不了 / 不是 JSON / 文件不在，日志不写路径和内容；另开一个进程设 `QQBOT_STYLE_RULES`，表跟着文件变，键写错时整个退回默认。出口检查跟着表走：关掉的软检查不再重写，做不到的事和卡上禁用词照样拦。默认时 `exitOptionsOf` 给出的禁用词和改造前逐项相同，也没有 `skip`。约定部分：两类的解析、依据必须落在他最后那几行、多一个字段不认、那一行的说法；提示词里写着缺口一那条规则和分条转述；QQ 和 DSH 拿到的是同一份提示词；`reportedSpeech` 覆盖 9 种说法。缺口二：开着时退回（拿不准、出错），分两条发的转述照发；没开时照旧重写；他自己说的求哄（包括「我跟你说：」开头的）退回时照样重写；转话题同理；有能用的判断时仍以判断为准。缺口一：判成接梗照发，判成认真求关心才重写。当场纠正：`correctionReplyLine` 的三种情况，以及 `self-memory` 递给 App 的值（true / false / undefined）。
- `test/app.test.ts`「语言与理解（第四批）……」：开着 `QQBOT_SEMANTIC_JUDGMENT`、`QQBOT_SHARED_UNDERSTANDING`，经 app.ts 跑**歧义加隔天澄清**。第一天「行，你去忙吧。」时模型拿不准，提示词里是「理解待确认」、没有判断那一行，DSH 读到的也是待确认。隔天澄清在她回之前就撤回，两边都退回待确认。之后**重放**撤回的那条和第一天那条，记录不复活、也不重复记，撤回的话她读不到。他再说一遍澄清，模型判成纠正理解，提示词里同时有「理解已澄清」和判断那一行；记录里是他的原话和固定的那句解释，没有模型的话，DSH 读到已澄清。接着两条：关键词认不出、判断认成纠正，这一轮放修复提示，但不记成纠正；关键词认出、判断说不是，这一轮不放修复提示，但纠正照旧按原话记下。
- `test/soul-plugin.test.ts`「语言与理解（第四批）……」：纠正理解和推掉两类，QQ 和 DSH 给模型的消息逐字相同，放给她的那一行相同。判断成纠正不会把 DSH 那份待确认的记录改掉。
- 原有用例照旧通过：第一批的对照表（数字没变）、明确求哄的原有用例、`review-exit-module`、`prompt`、`self-memory`、`understanding`、`shared-understanding`、「主人私聊的歧义原话与隔天澄清」、「两天联动」（撤回与重放）。
- `npm test -w @qqbot/bot`、`npm run test:scripts`（232 通过）、`npm test -w koishi-plugin-qqbot`（115）、`npm run typecheck`、`npm run baseline:fast -w @qqbot/bot`（39/39）都通过。

**未结项**：

- 意图阶梯（`intent.ts`）的约 40 条正则没有接判断。判断在 `decideAt.deliberate` 才取回，比 `decideAt.intent` 晚。要让「推掉 / 拒绝」「收尾」「要她陪」这些也由判断来认，得把判断提前到 intent 之前等。判断本来和召回并行，但提前以后，最慢的那一轮会多等，最多 2.5 秒。要不要这样做，需要先定。
- 「累了又求哄就别催睡」那一条，判断他前一句累没累仍然靠正则。第一批就留下了这一项，这一批也没动，因为判断只读他最后那几句的意思。
- 说话毛病的判据和门槛（`REPEAT_AT`、`RECENT_REPLIES`、口头禅表 `TICS`、开头的 `MARKER` 等），以及小黄脸频率、句尾问号，还写在代码里。这一批只做了每一类开或关，细调留给「观察、隐私与质量（K）」。
- 「【QQ 私聊这一轮】对方已经翻篇……」那段是人设文字，应该和 `voice.qq_private` 一起进 `persona.yml`。`careAvoid` 也还不会自动跟着 `qq_private` 变。
- `isApologyText`、`isExplanationText` 留给 D。

**要用户决定才能开 / 改**：

- `QQBOT_SEMANTIC_JUDGMENT` 多了两类判断，也多了一处用途（当场纠正时那一轮的提示）。这会改变她怎么理解他，按规矩应先 `ask-her`，再由用户同意。本批按授权没问。开关仍然默认关。
- 缺口一只改了提示词。上线前要用真模型，在第一批补验那套合成说法上复跑一次，另外加上推掉、纠正这两类的说法。这要调真模型，需要用户同意。
- 要不要写 `QQBOT_STYLE_RULES` 覆盖文件、调到哪一档。改了要重启 Koishi，属于「改线上开关 / 重启」，需要用户点头。线上这一批没有重启、没有重载。
- 意图阶梯要不要等判断（见上，涉及每轮延迟）。

## 第五批 · 心境与恢复（D）

### 完成记录（2026-11-28，Claude）

用户授权：「你只做硬编码改造」「继续往下做就行，不用问她，把所有的硬编码拆解开」，所以这一批没跑 `ask-her`。做了两件事：一是把一般情绪的衰减和灵敏度收进一张心境参数表，默认值就是原来写死的数；二是「他的道歉 / 解释有没有接住那件事」在新开关后面交给共用判断来认，原来的正则留作兼容回退。开关都关着、也没设覆盖文件时，行为基线 39/39 逐字一致，没有更新快照。

**盘点**（入口文件里写死的数、说法正则和判断）。分类：(a) 规则，留在代码；(b) 参数和软偏好，挪进表，默认值等于今天的值；(c) 固定规则做的判断，在新开关后面交给模型，原规则留作回退。

| 文件 | 条目 | 类 | 这一批怎么处理 |
| --- | --- | --- | --- |
| `emotion/feelings.ts` | 六种感受的默认半衰期 `HALF_LIFE_H`、起始分量 `AMPLITUDE`、三档门槛 `FAINT` / `CLEAR` / `STRONG`、上限 `KIND_CAP`、`HALF_LIVES_KEPT`、往回看 `HISTORY_WINDOW_MS`、「一直没回」的 4 小时 | b | 进表。常量名都在，改为从表里取值 |
| `emotion/feelings.ts` | 每件事自己的轻重和半衰期（他说想你 3 小时、认真道歉 4 小时、被晾着 5 小时、一直没回 6 小时；小测出分 14 / 8、相机 14、猫 3、作业 18 / 6 小时；梦、追求那几条） | b | 未动。这是「什么事算多重」的事实到感受的映射，比一般衰减细，留作后续 |
| `emotion/feelings.ts` | 她最近说过这种感受（3 小时内最后 6 条，`VOICED` 正则）、哭过（6 小时内 8 条）、`asksAfterHer` 他在关心她 | b / c | 未动，见未结项 |
| `emotion/feelings.ts` | `describeFeelings` 各种感受怎么露出来的方向文字 | 人设文字 | 未动，应进角色资料，和第二批 voice 同类 |
| `emotion/feelings.ts` | `audienceOf` / `feltForAudience`：私聊来由不进群 | a | 留在代码 |
| `emotion/recovery.ts` | 修复后半衰期 `RECOVERY_HALF_LIFE_H`（1 小时）、被晾着之后多久以内的道歉算这一次（12 小时，新常量 `RECOVERY_WINDOW_MS`） | b | 进表 |
| `emotion/recovery.ts` | 只带下难过 / 烦 / 担心，只对准 `him:ignored` / `him:silent` 那一条 | a | 留在代码 |
| `emotion/recovery.ts` | `repairFromHistory` 用 `isExplanationText` 认哪句算修复 | c | 开了 `QQBOT_REPAIR_JUDGMENT` 时判过的按判的；没判过照旧按正则 |
| `emotion/feelings.ts` | 回来第一句就道歉时（`trackRepairedReturn`），只有 `isExplanationText` 认的才留下那条等待的难过 | c | 判过的：只要她确实等了，这条难过就在（说了「抱抱」也不清零）；接住了才从他这句加快回落 |
| `emotion/feelings.ts` | `warmSignal` 是 repair 就加一条「他在认真道歉、哄你」的松口气 | c | 判过没接住的不加；没判过照旧 |
| `emotion/affect.ts` | 余温几轮 `AFFECT_REPLIES` | b | 进表 |
| `emotion/affect.ts` | `REPAIR` / `COMFORT` / `AFFECTION` 正则、`hasAffirmedSignal`、`isApologyText` | c | 保留作兼容回退，没改。余温（`warmAffect`）仍只按正则，见未结项 |
| `emotion/grievance.ts` | `GRIEVANCE_GAP_MS` / `GRIEVANCE_ROUNDS` / `GRIEVANCE_WINDOW_MS` / `BURST_GAP_MS` / `IGNORED_GAP_MS` / `IGNORED_MAX_MS` | b | 进表 |
| `emotion/grievance.ts` | `NOTICE` / `EXPLAIN` / `EXTRA_REPAIR` / `FEELING` / `APOLOGY_OR_COMFORT` 正则，`isRepairText`、`isExplanationText` | c | `isExplanationText` 在心境回落里被判断替代（开关后面），正则本身没动。小别扭的和好（`grievanceNow` 的 makeup）、被晾着该不该发火（`ignoredNow`）还按正则，见未结项 |
| `emotion/grievance.ts` | `describeGrievance` 的方向文字（「你气顺了：软下来，明显是原谅他了」等） | 人设文字 | 未动，见未结项 |
| `emotion/feeling-export.ts` + DSH `index.js` | 心境多久算过期：QQ `FEELINGS_STALE_MS`，DSH `DEFAULTS.feelingsStaleMs`，两边各写一个 3 小时 | b（共用） | 进表 `feelingsStaleMs`，两边读同一个数（DSH 面板 `her-inner.js` / `her-state.js` 本来就读 QQ 的常量） |
| `emotion/feeling-export.ts` | 内容不变时 10 分钟重写一次时间戳 | 运维 | 未动 |
| `emotion/feeling-ledger.ts` | 疼和她妈那块的慌换说法、开心松口气不降粗、因为他的只说「有点」 | a（她定下的） | 留在代码；变粗的天数第三批已进记忆阈值表 |
| `emotion/crisis.ts`、`crisis-state.ts`、`exit-check.ts` 的危机兜底 | 危机规则、固定兜底 | a | 留在代码，危机回合不算心境（`modules/feelings.ts`），判断模块也不问 |
| `emotion/express.ts` | 心情 → 气泡数和话多话少（`low >= 2` 等） | b | 未动，见未结项 |
| `modules/feelings.ts` | 只给男朋友档、危机不算、小别扭那一轮不写心境 | a | 留在代码 |

**一张表**：`dsh-plugins/dsh-linmengyao-memory/feeling-params.mjs`（加上 `.d.mts`），QQ 经 `packages/bot/src/emotion/feeling-params.ts` 读，DSH 插件 `index.js` 直接 import（导出 `DESKTOP_FEELINGS_STALE_MS`，`DEFAULTS.feelingsStaleMs` 用它）。每一项写了默认值、范围、是否整数、谁读、原来写在哪、是什么意思。

| 键 | 默认 | 谁读 | 原来在 |
| --- | --- | --- | --- |
| `feelingsStaleMs` | 3 小时 | QQ + DSH | `feeling-export.ts` FEELINGS_STALE_MS；`index.js` DEFAULTS.feelingsStaleMs |
| `joyHalfLifeH` / `reliefHalfLifeH` / `worryHalfLifeH` / `sadHalfLifeH` / `annoyedHalfLifeH` / `tiredHalfLifeH` | 5 / 3 / 8 / 8 / 4 / 5 小时 | QQ | `feelings.ts` HALF_LIFE_H |
| `halfLivesKept` | 4 | QQ | `feelings.ts` HALF_LIVES_KEPT |
| `historyWindowMs` | 30 小时 | QQ | `feelings.ts` HISTORY_WINDOW_MS |
| `silentAfterMs` | 4 小时 | QQ | `feelings.ts` historyAppraisals 的 4 * HOUR |
| `smallAmplitude` / `mediumAmplitude` / `bigAmplitude` | 0.8 / 1.5 / 2.6 | QQ | `feelings.ts` AMPLITUDE |
| `faintAt` / `clearAt` / `strongAt` | 0.6 / 1.2 / 2.2 | QQ | `feelings.ts` FAINT / CLEAR / STRONG |
| `kindCap` | 3.4 | QQ | `feelings.ts` KIND_CAP |
| `warmAffectReplies` | 3 轮 | QQ | `affect.ts` AFFECT_REPLIES |
| `recoveryHalfLifeH` | 1 小时 | QQ | `recovery.ts` RECOVERY_HALF_LIFE_H |
| `recoveryWindowMs` | 12 小时 | QQ | `recovery.ts` privateConversationRecovery 的 12 * 3_600_000 |
| `grievanceGapMs` / `grievanceRounds` / `grievanceWindowMs` | 72 小时 / 2 轮 / 3 小时 | QQ | `grievance.ts` 同名常量 |
| `burstGapMs` | 20 分钟 | QQ | `grievance.ts` BURST_GAP_MS |
| `ignoredGapMs` / `ignoredMaxMs` | 45 分钟 / 6 小时 | QQ | `grievance.ts` IGNORED_GAP_MS / IGNORED_MAX_MS |

**要调**：环境变量 `QQBOT_FEELING_PARAMS` 指向一个 JSON 文件，只写要改的键，例如 `{"sadHalfLifeH": 6}`。已登记在 `features.ts` 的 `ENV_SETTINGS`（是路径，不是开关）。QQ 和 DSH 读同一个变量、同一个文件，都经 `loadFeelingParams` 解析。解析是严格的：读不了、不是 JSON 对象、不认识的键、不是数、该是整数的不是整数、超出范围、三档门槛不是从小到大、`strongAt` 大于 `kindCap`、起始分量不是从小到大、`ignoredGapMs` 不小于 `ignoredMaxMs`，只要有一样不对，**整个文件都不用**，两边一起退回默认。进程启动时读一次，改了要重启 Koishi、重开 DSH 插件。调过或文件没用上时，QQ 第一次算心境、DSH 插件 apply 时各记一行，只写键名和数，不写路径和内容；全部默认时不记。DSH profile 里写了 `feelingsStaleMs` 时，桌面插件仍以 profile 为准。

**道歉 / 解释接没接住**（新开关 `QQBOT_REPAIR_JUDGMENT=1`，默认关，已登记在 `ENV_SWITCHES`；还要 `QQBOT_SEMANTIC_JUDGMENT`、`QQBOT_FEELING_RECOVERY`、`herFeelings`、设备所有者的私聊）：

1. 模型的理解：沿用第一批的共用约定 `semantic-judgment.mjs`，没有另起一份。加了两类：`repair`（前面有让她不舒服的事，他为这件事道歉或解释，而且说到了那件事上）、`brushoff`（嘴上道歉或给了理由，但没说到那件事上：随口一句就转开、搪塞、反过来怪她、只哄一句）。两类都在 `JUDGMENT_INTENTS` 里，依据必须落在他最后那几行。提示词里写明：前面没有那样一件事时，客气的「不好意思」「抱歉打扰」两类都不算；一边道歉一边求关心或开玩笑，看主要在做什么。放给她的那一行多了两种说法，后面加一句「气消没消、软不软、怎么回，由你自己定」。DSH 直接读这一行，插件代码没改。
2. 程序允许做的：只有一样——心境里那件事回落得快不快。`emotion/repair-judgment.ts` 把这一轮的判断落到他最后那几句上：`repair` 时依据落在的那几条算接住了，同一串里其余的不算；别的能用的类别（brushoff、none、care……）这一串都不算修复。`modules/repair-judgment.ts` 挂在心境模块前面，在 `decideAt.feelings` 先把语义判断取回来（语义判断模块多了 `settle`，取过一次 `deliberate` 就不再取），写进 `turn.facts.repairVerdicts`。心境模块按它认修复证据（`recovery.ts`、`feelings.ts` 回来那一句），只在 `feelingRecovery` 开着时看。判过的那几条在进程里记着（键是时刻加内容摘要，不存原话，最多 200 条），后几轮同一句话按同一个结论，不会这一轮判没接住、下一轮又被正则当成道歉。判断不当权限、不落事实；**只靠判断才算上的回落（正则不认、判断认）不写进感觉账**（`Recovery.judged`，`modules/feelings.ts` 交给 `onFeelings` 前去掉）。
3. 最终怎么说由她决定：她读到那一行理解和自己的心境，自己选措辞。

**回退**：没开、没判过、判断用不上（超时、出错、读不懂、依据对不上、拿不准、他没说话）、重启之后记着的没了，一律照旧按 `isExplanationText` / `warmSignal` 的正则，和关着时一样。

**代价**：开着时算心境那一步先等判断。判断本来在 assess 时发出、和召回等几步并行，最慢的一轮在这里多等，最多 2.5 秒（判断的时限）。`contact.ts` 在 feelings 那一步加了「是 promise 才等」，关着时同步返回，不多等一个微任务。

**日志**：「道歉判断：他这几句接住了那件事（N 条算修复）/ 不算修复，记着 M 条」，不记原话，不带 QQ 号（用模块自己的日志）。

**验收证据**（只用合成对话；模型都是按剧本回答的假模型，不调真模型、不连网）：

- `test/mood-recovery.test.ts`（16 项）：表的默认值和改造前写死的逐个相同，没有多也没有少；QQ 各处常量、DSH 插件导出的值在没设变量时都是默认值，全部默认时不记日志；源码检查每一项都真的接上了（QQ 读的在 `src` 里有 `FEELING_PARAMS.键`，DSH 读的在 `index.js` 里有）；严格解析覆盖 13 种不认的情况，另有读不了 / 不是 JSON，日志不写路径和内容。**两边一致**：另开一个进程设 `QQBOT_FEELING_PARAMS`，QQ 和 DSH 读到的整张表相同，桌面插件的过期时间和 QQ 的 `FEELINGS_STALE_MS` 同一个数，难过按新半衰期散；键写错时两边一起退回默认。判断约定：两类的解析（只引她的话不认）、那一行的说法和「由你自己定」。**道歉不会瞬间清零**：关着时逐字照旧（空的判定表和没开完全一样）；嘴上道歉判成没接住，当刻明显、一小时后仍明显、过一天自然散，不给「他在认真道歉」那点松口气；没说对不起的认真解释判成接住了，当刻仍明显、一小时后落到明显以下，回落带 `judged`，关键词也认的那种不带。**自然恢复**：没接住时照常按半衰期回落。跨轮：上一轮判没接住的「对不起」下一轮不被正则重新当成道歉；没记着（重启）时退回正则。**私聊隔离**：判过以后群里那一行只有语气，没有私聊原因、原话和导师那件事。接线：关着不挂，开着挂在心境前面，没开语义判断不挂；判断用不上时不写这一轮的判定。
- `test/app.test.ts`「心境与恢复（第五批……）」：经 app.ts 和执行器跑两段。嘴上「对不起嘛。」判成没接住：每轮问一次，当轮 FEELINGS.json 里难过还在，提示词里有那一行理解，一小时后难过仍在（关着时的 D 用例这里已经落下去了），不记回落行，日志不记原话和 QQ 号，**群提示词里没有私聊原因**。没说对不起的认真解释判成接住了：当轮难过还在，一小时后落到明显以下，这条只靠判断的回落没写进感觉账。
- `test/soul-plugin.test.ts`「心境与恢复（第五批）……」：接住了 / 没接住两类，QQ 和 DSH 给模型的消息逐字相同，放给她的那一行相同。
- `test/language-understanding.test.ts`：共用类别清单跟着加了两类（这是有意的约定扩展）；第一批的对照表、第四批的用例数字没变。
- 原有用例照旧通过：`emotion-recovery.test.ts`（D 模块原来两条验收）、`app.test.ts`「D 合成私聊道歉后逐渐恢复……」、`grievance.test.ts`、`emotion-feelings-review.test.ts`、`env-switches.test.ts`。
- `npm test -w @qqbot/bot`、`npm run test:scripts`、`npm test -w koishi-plugin-qqbot`、`npm run typecheck`、`npm run baseline:fast -w @qqbot/bot`（39/39）结果见提交说明。`docs/modules/emotion.md` 已重新生成。

**未结项**：

- 小别扭的和好（`grievanceNow` 的 makeup 那一行「你气顺了……明显是原谅他了」）和被晾着该不该发火（`ignoredNow`）还按正则，没接判断：它们在 `decideAt.intent` 算，比判断取回早。要接就得把判断再往前挪到 intent 之前（和第四批意图阶梯是同一个决定）。另外 makeup 那一行替她定了「原谅」，要让她自己选，那段文字应改成只给事实、不给结论，这属于人设文字，留给人设那边一起定。
- 余温（`warmAffect`，道歉 / 安慰 / 想念之后软两三轮）、他在关心她（`asksAfterHer`）、她说过 / 哭过的窗口，仍按正则和固定窗口。
- 每件事自己的轻重和半衰期、心情到气泡数和话多话少的门槛（`express.ts`）没进表。
- 判过的结论只记在进程里，重启后退回正则；这是有意的（判断不落盘），但重启前后同一句「对不起」的效果可能不一样。
- 感觉账里「明显以上的感受」那几行本身会受判断影响（没接住时难过保持明显更久，就会被记进感觉账）。记的是她的感受，不是关于他的事实，所以留着；只靠判断的回落行不记。
- 判得准不准只用假模型核对过接线和回退，还没用真模型在合成说法上跑过。

**要用户决定才能开 / 改**：

- `QQBOT_REPAIR_JUDGMENT` 会改变她心里那件事散得快不快，按规矩应先 `ask-her`，再由用户同意；本批按授权没问。开关默认关。
- 共用判断约定加了两类，开着 `QQBOT_SEMANTIC_JUDGMENT` 时提示词和那一行就会变（哪怕没开 `QQBOT_REPAIR_JUDGMENT`）。这一点和第四批一样，开之前要用真模型在合成说法上复跑一次（含道歉接住 / 没接住、客气的「不好意思」），需要用户同意才能调真模型。
- 开着时每轮算心境那一步最多多等 2.5 秒。
- 要不要写 `QQBOT_FEELING_PARAMS` 覆盖文件、调哪几个数。改了要重启 Koishi、重开 DSH 插件，属于「改线上开关 / 重启」，需要用户点头。线上和 DSH 那台这一批都没重启、没重载。

## 第六批 · 生活、兴趣、注意力（F、B）

### 第一步完成记录（2026-12-04，Claude）：生活参数表

**盘点**（入口 `life/actions.ts`、`world/life-selector.ts`，连带 `life/needs.ts`、`life/bedtime.ts`、`world/world.ts`）：

| 写死的数 | 原来在哪 | 这一步 |
| --- | --- | --- |
| 六类空闲行动（学习、休息、看闲书、休闲、项目、跟朋友聊）的默认 / 最短 / 最长时长 | 裁判 `actions.ts` FLEXIBLE；选择器 `life-selector.ts` LIMITS **又抄了一份上下限** | 进表，两边读同一组数 |
| 微信跟朋友聊一会儿排 15 分钟 | `life-selector.ts` chooseAt | 进表，和裁判的默认是同一个键 `npcChatMinutes` |
| 空当短于 10 分钟不排、饭点剩不到 15 分钟不吃、约会盖住饭点 30 分钟算一起吃了 | `life-selector.ts` MIN_FREE_MINUTES / MIN_MEAL_MINUTES / MEAL_OVERLAP_MINUTES | 进表 |
| 入睡前 210 分钟以内可以早睡（她说「睡了」也从这时起算数） | `actions.ts` EARLY_BED_MINUTES（`bedtime.ts` 也读） | 进表 |
| 先缓一缓的门槛：精力 ≤25 休息、压力 ≥75 项目缓、动机 ≤22 缓、无聊 ≥78 且精力 >40、压力 <70 换休闲 | `life-selector.ts` motivate | 进表 |
| 需要值的速率（清醒 / 睡觉 / 上课……每小时精力饥饿压力怎么变）、吃一顿减多少饿 | `needs.ts` AWAKE / RATES / MEAL_HUNGER_RELIEF | **不进表**：需要值是从锚点按速率推出来的，改速率等于拿新规则重算旧历史；`needs.ts` 写明了要换 `NEEDS_RULES_VERSION` 并迁移锚点 |
| 世界里有时长的事（喂猫 10、取快递 15、视频 30、赶作业 90、买相机前后 90） | `world.ts` OCCUPATION_MINUTES | **不进表**：世界模拟按它推取快递的时刻，改了会改掉过去的世界；归「世界与事实」 |
| 约好见面提前 15 分钟出门 | `promises.ts` MEET_LEAD_MINUTES | 归「主动、留话、承诺」 |
| 作息、课表、一天的打算、在读的书、兴趣 | 角色卡 / 世界资料 | 本来就是资料，不用动 |

**怎么调**：`QQBOT_LIFE_PARAMS` 指向 JSON 文件，只写要改的键（`life/life-params.ts`，28 个键，每个写了原来在哪、是什么、允许范围）。只有 QQ 读（DSH 没有生活选择器）。严格：读不了、不是对象、不认识的键（含 `__proto__`）、不是整数、超范围、某一类「最短 ≤ 默认 ≤ 最长」不成立，有一样就整个不用、全部默认，日志写原因（不写路径和内容）。调过时生活执行器建好那一刻记一行「生活参数：调过 …」；全部默认不记。启动时读一次，改了要重启 Koishi。改了只影响往后怎么排，已经落进事件账的不动。

**验收**：`test/life-params.test.ts`（22 项）：默认值和改造前逐个相同、不多不少；源码检查每一项真的接上、原处不再留写死的数（选择器不再另抄上下限）；13 种不认的情况 + 读不了 / 不是 JSON；默认时 motivate 每个门槛两侧逐字照旧；另开进程设变量：裁判按新的最长放行 280 分钟休闲、早睡按新数、精力 30 低于新门槛先休息，键写错时全部退回默认。`npm run baseline:fast -w @qqbot/bot` 39/39 逐字一致；`life-selector` / `actions` / `bedtime` / `env-switches` 照旧通过；全量结果见提交说明。

### 第二步完成记录（2026-12-04，Claude）：空闲时做什么她自己挑（`QQBOT_LIFE_CHOICE`，默认关）

原来空闲那一段做什么，是一天的打算给一件，再由 `motivate` 按门槛改（精力 ≤25 一律躺着、动机 ≤22 学习先缓、无聊 ≥78 换轻松事）。开着时：在几件做得成的事里由她自己挑。

1. 模型的理解：`life/life-choice.ts`。给她的只有时刻、能空到几点、她的状态数（精力 / 饿 / 压力 / 想做正事的劲 / 闷）和编号的可选项（标出本来的打算），回一行 JSON `{"choice", "why", "sure"}`。不读聊天、不带账号。
2. 程序允许做的：可选项固定是「本来的打算、规则会挑的那件、躺会儿（卡上的 rest）、找点轻松的事做、还没停更没读完的书」，都是裁判收得下的空闲行动。上课、饭点、约好的事、赶作业、项目接管不交给她（`chooseAt` 里这几条在前面就定了，`free` 只在 motivate 那一支出现）。做多久照旧按这一段能做到几点算。
3. 不破选择器的约定（不当场调模型、同一份账同一时刻推出来一样、重启不重复）：判断不在选择器里问。生活定时任务（`app.ts` 的 life 那一项，10 分钟一轮）在结算之后调 `lifeRunner.prepare(now)`：从游标往后找下一件，是能挑的、在 20 分钟以内、还没判过，就问一次（不开思考、温度 0、5 秒超时、120 token），结论按时刻写进数据目录 `world/life-choices.json`（只留最近 200 条，坏了挪开从头开始）。`fill` / `revise` 到那一刻时 `chooseAt` 读这条记录：**可选项和判的时候一模一样**（顺序、件数、每件都同）才用，不然当没判过。问的这几秒里那一刻已经被排上了就扔掉结论，不改排好的。
4. 最终怎么过由她：行动账照记录走，日志只写「N 件里挑了第 K 件（和规则会挑的一样 / 不一样）」。

**回退**：没开（不建记录文件、`chooseAt` 连可选项都不算，和原来逐字一样）、没判过、超时、出错、读不懂、编号越界、`sure` 不是 true、可选项变了、`prepare` 里走选择器抛错（比如约定来源读不了，`prepare` 自己兜住只记一行），一律照旧按 `motivate`。

**接线**：`app.ts` 只改了两行（执行器选项加 `...lifeChoiceFor(...)`、定时任务那一行后面加 `void lifeRunner?.prepare(...)`），行数没变（`app-size` 上限 2539）。开关登记在 `ENV_SWITCHES`（她的日子）。

**验收证据**（合成卡 2026-09-07 起两天、按 `app.ts` 一样接的执行器、10 分钟一轮、按剧本回答的假模型；不连模型和网络）：`test/life-choice.test.ts` 15 项。没开时什么都不做、不建文件、`Choice` 不带 `free`；她每次都挑判的那一刻规则会挑的那件时，行动账照记录走，上课 / 吃饭 / 见面 / 睡觉和没开时 id 逐个相同；她挑「找点轻松的事做」时轻松事真的多排了，硬事件一件不动，可选项只有空闲那几类，中途重启（同一份记录）两天行动账逐条相同；拿不准、出错、读不懂、编号不对四种回退都不记、行动账和没开时逐条相同、日志不带出错原文；问的过程中那一刻被排上了就扔掉；`prepare` 里抛错不往外抛；消息内容、读回复（尾巴里的 `}`、越界、小数、字符串编号、截断）、超时、记录比对（少一件、换顺序、改打算都不算）、记录文件（同一时刻不改、只留 200 条、坏了挪开）。`baseline:fast` 39/39 逐字一致。

**发现的一处现有行为（没改）**：规则自己会翻。线上 `fill` 跑在结算之前，刚做完的那件还在队列里没进账，需要值按「普通清醒」算；下一轮结算进账后 `revise` 按真速率重算，同一刻的结论可能变（例：精力 24.8 先排躺着，十分钟后变 25.2，改判看书，把躺着换掉）。门槛附近的事会这样来回换一次。她判过的那一刻有记录，不跟着翻。要不要让规则也先把队列里排着的算进需要值，会改默认行为，留给用户定。

**要用户决定才能开 / 改**：开 `QQBOT_LIFE_CHOICE` 会改她一天的安排（空闲时更常做什么），按规矩先 `ask-her` 再由用户同意；本批按授权没问。开着时每 10 分钟最多多一次小模型调用（只在下一件是能挑的空闲安排时）。真模型挑得合不合她的性子，只用假模型核对过接线和回退，还没用真模型在合成状态上跑过。

## 顺序调整（2026-12-04）

用户 12-04 说拟人化要从底层重做（`docs/ai拟人化/`，各能力做成模块、由主脑调用），现有代码以后慢慢迁过去。剩下的模块里，「世界与事实」「主动、留话、承诺（G）」「群聊与关系（H）」和新框架重叠，先不做；先做重做碰不到的管道模块：运维、备份与恢复 → DSH 桌面、QQ 桥接与手机 → Koishi、设备与常驻 → 观察、隐私与质量（K）→ B 站与其他公开平台。现有拟人化代码怎么对到新框架，见 `docs/plans/2026-12-04-anthropomorphic-migration-inventory.md`。

## 第七批 · 运维、备份与恢复

### 完成记录（2026-12-04，Claude）：运维参数表

这一模块没有「交给她判断」的部分（守护、备份、恢复都是程序的事），只做「服务地址、备份时点、告警、重启预算归配置」。

**盘点**（入口 `scripts/services-watchdog.mjs`、`scripts/backup.mjs`、`scripts/backup-state.mjs`、`scripts/restore-*.mjs`，连带 DSH 面板 `dsh-plugins/dsh-qqbot-services/`）：

| 写死的数 | 原来在哪 | 这一步 |
| --- | --- | --- |
| NapCat 端口 3001、Koishi 端口 5140 | 守护的端口探测、`--once` 输出、三处告警的 `ws://127.0.0.1:3001/`；面板 `local-status.js` LOCAL_PORTS、`status-fallback.js` PROBE_PORTS **又抄了一份**、`chat.js` 发消息的地址 | 进表，守护和面板读同一个键 |
| 记忆控制台端口 9999 | 守护 CONTROL_PLANE_PORT 和两句日志 | 进表 |
| Hindsight Postgres 端口 5433 | `backup.mjs` 的 pg_dump | 进表（见下面「没统一的」） |
| 外网探测域名 api.deepseek.com | 守护 NET_HOST | 进表（只收域名） |
| 凌晨 3 点后备份、留 7 天、不完整隔 30 分钟重试、2 天没新的算不健康 | 守护 BACKUP_HOUR；`backup.mjs` keepDays；`backup-state.mjs` RETRY_DELAY_MS、`backupHealth` 的 maxAgeDays | 进表（库函数的默认参数不动，调用处传表里的数） |
| 记忆服务不通 10 分钟才告诉用户；外网最近 10 次里 7 次不通算断、连着 5 次通算恢复 | 守护 MEMORY_ALERT_MINUTES、NET_WINDOW、createNetWatch 的 badMin / goodRun | 进表 |
| 每 60 秒查一次；连着 2 次不正常才拉起；Hindsight 进程在但 6 次不通算卡死；10 分钟内最多拉 3 次；NapCat 好了 3 分钟 Koishi 还断着就重启；控制台隔 5 分钟再拉 | 守护 EVERY_MS、`bad.* >= 2`、`>= 6`、MAX_RESTARTS、RESTART_WINDOW_MS、KOISHI_STALE_MS、`5 * 60_000` | 进表 |
| 告警发给谁 | 线上数据目录的 `alert.json`（`enabled`、`qq`） | 本来就是配置，不动 |
| Hindsight 的 HTTP 地址 8899 | 守护读 `QQBOT_HINDSIGHT_URL`，面板读 Koishi 配置的 `hindsightUrl` | 本来就可配，不重复进表 |
| 恢复时禁止覆写的顶层目录、符号链接和路径边界、SHA-256 校验、AI 视觉参考 5 MB 上限、状态包太小算没备上、pg_dump / psql 超时、心跳 20 分钟算停、维护目录 | `restore-drill-state.mjs`、`backup-integrity.mjs`、`backup-state.mjs`、`watchdog-heartbeat.mjs` | **不进表**：是保护，不是调参 |

**怎么调**：`QQBOT_OPS_PARAMS` 指向 JSON 文件，只写要改的键（`scripts/ops-params.mjs`，20 个键，每个写了原来在哪、是什么、谁读、允许范围）。守护、备份脚本、DSH 面板是三个进程，各自启动时从同一个环境变量读一次，改了要重启对应进程。严格：读不了、不是对象、不认识的键、整数项不是整数或超范围、域名不像域名、四个端口有重复、断网门槛或恢复门槛大于窗口、卡死判定不比拉起门槛长，有一样就整个不用、全部默认。守护启动时记一行「运维参数：全部默认 / 调过 … / 文件没用上（原因）」（不写路径）；`--once` 的 stdout 是给面板解析的 JSON，参数问题只写 stderr。守护每分钟最多等多久设了上限 5 分钟，因为面板 20 分钟没心跳就当守护停了。

**默认时和原来一样**：所有日志措辞在默认值下逐字不变（「两分钟没在听」「六分钟不通」由 `spokenDuration` 从「检查次数 × 间隔」说出来，十分钟以内用汉字）；唯一多出来的是守护启动时那一行「运维参数：全部默认」。`--once --local-only` 自检输出的端口照旧 3001 / 8899 / 5140。

**没统一的（留给用户）**：`hindsight-watchdog.mjs` 和 `memory-date-audit.mjs` 连 Postgres 时读环境变量 `QQBOT_HINDSIGHT_DB_PORT`，`backup.mjs` 原来就不读它、一直写死 5433。现在备份读表里的 `hindsightDbPort`（默认 5433），仍不读那个环境变量；要是线上设了那个变量而且不是 5433，备份连的就和另外两个不是同一个库。改成统一会改变那种情况下的行为，这一批没动。

**验收**：`scripts/ops-params.test.mjs`（32 项）：默认值和改造前逐个相同；库里留着的默认参数（重试间隔、过期天数、外网窗口）和表一致；面板的端口、发消息地址和守护读同一个键；日志时长的说法（两分钟、六分钟、十分钟以上写数字、不整分钟写秒）；16 种不认的情况和「一个对一个错整个不用」；读文件的三种情况；日志行不带路径；另开进程设 / 不设 / 设错 `QQBOT_OPS_PARAMS`。另外手动：`node scripts/services-watchdog.mjs --once --local-only` 在默认、合法覆盖（端口改成 3101 / 5240）、端口撞了三种情况下，stdout 都是合法 JSON，端口分别是默认、新值、默认，撞了的那次 stderr 有一行原因。`npm run test:scripts` 264 过 0 失败（1 个原本就跳过）；`npm run typecheck` 通过。只用临时目录和自检模式，没读写线上状态、没拉起或停掉任何服务。

## 第八批 · DSH 桌面、QQ 桥接与手机

### 第一步完成记录（2026-12-04，Claude）：补回预算表，手机 PWA 的协议常数和本地默认值分开

这一模块也没有「交给她判断」的部分，只做「统一跨端可调的补回预算；桌面和手机本地默认值与共享协议分开」。面板展示窗口在第二步。

**盘点**：

| 写死的数 | 原来在哪 | 这一步 |
| --- | --- | --- |
| QQ 重连补回：一页 20 条、最多 8 页、翻页最多 12 秒；补回的最后一条在 3 小时以内才接话 | `memory/backfill.ts` BACKFILL_COUNT、`page < 8`、BACKFILL_PAGING_BUDGET_MS、CATCH_UP_WINDOW_MS | 进表 |
| DSH 面板看 QQ 聊天、带游标续读：一页 60 条、最多 8 页 | `dsh-qqbot-services/chat.js` HISTORY_PAGE_SIZE / HISTORY_PAGE_LIMIT | 进表（一页不能少于面板最多显示的 60 条） |
| 手机桥：App 重连 hello 后一次最多补发 1000 条 | `chat-bridge/src/app-server.ts` REPLAY_MAX | 进表 |
| 手机伴侣 PWA 里抄的协议版本 1、时钟偏差 5 分钟、媒体 8 MB（`app.js` 三处） | `mobile-companion-app/app.js` | 集中到 `mobile-companion-app/protocol-limits.js`，测试对着 `mobile-companion/src/protocol.ts` 逐个核对；**是协议，不做成设置项** |
| 面板一次显示几条（15 / 30 / 60）、手机聊天 App 往前翻一页 50 条（`chat-app/src/protocol.js` HISTORY_PAGE）、手机伴侣页面里 Koishi 地址的预填值 | 面板 / App 本地 | 本来就是两端各自的本地默认值，不进共享的表 |
| 帧大小、媒体大小、消息字数和段数、配对有效期和错几次锁、防重放 nonce 窗口、连接数上限、账号和会话游标、取消后零出站 | `chat-bridge`、`mobile-companion` | **不进表**：是保护 |
| 手机桥、手机伴侣的地址和端口 | `chat-bridge/src/config.ts`（环境变量或 `runtime/chat-bridge/config.json`）、`mobile-companion-app/serve.mjs`（COMPANION_HOST / PORT） | 本来就是配置；NapCat 的地址第七批已经进了运维参数表 |

**怎么调**：`QQBOT_CATCH_UP_PARAMS` 指向 JSON 文件，只写要改的键（`dsh-plugins/dsh-qqbot-services/catch-up-params.mjs`，7 个键，每个写了原来在哪、是什么、哪一端读、允许范围）。QQ（Koishi 进程）、DSH 面板、手机桥是三个进程，各自启动时从同一个环境变量读一次，改了要重启对应进程。严格：读不了、不是对象、不认识的键（含 `__proto__`）、不是整数、超范围，有一样就整个不用、全部默认。调过或文件不对时记一行（QQ 记在补回模块建好时；面板记在 `runtime/log/panel-probe.log`；手机桥记在启动日志）；全部默认不记，日志和原来一样。`ENV_SETTINGS` 已登记。PWA 的离线缓存版本从 v5 升到 v6，带上新文件。

**验收**：
- `packages/bot/test/catch-up-params.test.ts`（23 项）：
  - 默认值和改造前逐个相同，QQ 这边不设变量时就用默认值、不记日志；原处不再留写死的数。
  - 严格解析：9 种不认的情况，加读文件和日志行。
  - QQ 多页断线补回：默认三页接上；一页 5 条最多 3 页时报缺口、保留读到的且页边界不重复；一页 5 条最多 30 页时一条不少；翻页时间用完就停、报缺口。
  - 另开进程设变量：设对了按新数，写错一个键全部默认并记原因。
- `scripts/dsh-catch-up.test.mjs`（6 项）：
  - 面板续读默认三页接上游标；最多 2 页时标不完整、保留旧游标；一页 100 条时两页接上、不重复。
  - 另开进程设对 / 设错变量。
- `packages/chat-bridge/test/catch-up.test.ts`（5 项，合成账号、本机临时端口）：
  - 默认时断线这段全部补发再 ready。
  - 上限 3 时只补最新 3 条，用 `/api/history` 往前翻能接上，不缺不重。
  - 同一台设备重复 hello，补发的帧一样。
  - 另开进程设对 / 设错变量。
- `packages/mobile-companion-app/test/protocol-limits.test.ts`（3 项）：
  - 抄的常数和协议一致。
  - `app.js` 不再另写。
  - 离线缓存带上新文件。
- 原有的切号、断线续读、重复页测试（`dsh-qq-chat.test.mjs`、`backfill.test.ts`、`e2e.test.ts`）照旧通过。
- 汇总：`test:scripts` 270 过 0 失败；`chat-bridge` 90 过；`mobile-companion-app` 15 过；`npm run typecheck` 通过。bot 全量结果见提交说明。

### 第二步完成记录（2026-12-04，Claude）：面板展示参数表

**盘点**（`dsh-plugins/dsh-qqbot-services/`）：

| 写死的数 | 原来在哪 | 这一步 |
| --- | --- | --- |
| 「她这几天」列 14 天、一天最多列 80 件、每件摘要 60 字、5 秒内不重起子进程 | `her-state.js` DAYS_LISTED / DAY_EVENTS_MAX / SUMMARY_MAX / HER_TTL_MS | 进表 |
| 日志页默认一页 20 条 | `logs-view.js` LOG_LIMIT，**页面 `client.js` 又写死请求 `limit: '20'`** | 进表；页面不再传，由服务端按表给 |
| 公开记忆默认一页 8 条、搜过的结果留 30 秒 | `public-memory.js` PAGE_LIMIT / CACHE_MS，**页面又写死 `&limit=8`** | 进表；页面不再传 |
| 项目指标和清单 10 分钟内不重算 | `project-panels.js` METRICS_TTL_MS | 进表 |
| 每页最多几条、最多翻几页、导出最多几条、读文件的字节上限、正文和实体截断、缓存几项、子进程超时和并发、配置备份留几份 | 各文件 | **不进表**：是保护 |
| 她的一天从凌晨 2 点算起 | `panel-time.js` HER_DAY_START_HOUR | **不进表**：和 QQ 那边是同一个事实，不是面板的显示偏好 |
| 面板时区 | Koishi 配置里 qqbot 插件块的 `timeZone` | 本来就是配置 |

**怎么调**：`QQBOT_PANEL_PARAMS` 指向 JSON 文件，只写要改的键（`panel-params.mjs`，8 个键，每个写了原来在哪、是什么、允许范围；两个页大小的上限就是对应的每页上限 50 / 12）。只有 DSH 面板和它起的子进程读（子进程照原样带环境变量），不和 QQ、手机共用，所以没进 `ENV_SETTINGS`（那张表登记的是 bot 源码里读的变量）。严格：读不了、不是对象、不认识的键（含 `__proto__`）、不是整数、超范围，有一样就整个不用、全部默认；调过或文件不对时在 `runtime/log/panel-probe.log` 记一行，全部默认不记。

**默认时和原来一样**：页面不传 `limit` 时服务端给的就是原来页面写死的那个数（日志 20、公开记忆 8），翻页按服务端回的 `limit` 算，原来就是这样。

**验收**：
- `scripts/dsh-panel-params.test.mjs`（19 项）：
  - 默认值和改造前逐个相同；不设变量时就用默认值、不记日志。
  - 原处和页面不再留写死的数；每页上限还在程序里，表的上限不超过它。
  - 严格解析：8 种不认的情况，加读文件和日志行。
  - 另开进程设变量：不设时日志页 20 条、公开记忆 8 条；设对了时页面不传 `limit` 就按新数给；写错一个键全部默认。
- `scripts/dsh-her-state.test.mjs` 加一段：只列 1 天时日子列表只剩最近那天，列哪几件、怎么说不变。
- 汇总：`test:scripts` 289 过 0 失败；`npm run typecheck` 通过。

## 第九批 · Koishi、设备与常驻

### 完成记录（2026-12-04，Claude）：常驻预算表，部署默认值收到一处

**「由她拆分获准任务并选择可用工具」这一半不用改**：派给她的活本来就是整句交给 dsh（她自己拆步骤、挑工具），程序只管让不让进、派没派、回执对不对。所以这一批只做「部署路径、profile、端口、可调资源预算归配置」。

**盘点**（入口 `scripts/her-resident.mjs`、`platform/work-bridge.ts`、`platform/resident-guard.ts`、`platform/device-actions.ts`、`platform/instruction-source.ts`）：

| 写死的数 | 原来在哪 | 这一步 |
| --- | --- | --- |
| 一个活最多跑 180 秒 | 常驻 TIMEOUT_MS；工作桥临时 headless 的 180_000、等常驻回执的 180_000 + 10 秒，**一共三处** | 进表，三处读同一个键 |
| 自己醒来做事最多 5 分钟、睡前整理最多 10 分钟 | 常驻三处 `idleRun(…, 300_000 / 600_000)` | 进表 |
| 每 5 分钟写心跳、每 30 分钟看一次该不该睡前整理、起来 1 分钟后先看一次 | 常驻 `server.listen` 回调 | 进表 |
| 常驻端口 7777、profile lmy、dsh 入口 `D:/nodejs/...` | 常驻和工作桥**各写一份默认值**（环境变量 HER_PORT / HER_PROFILE / DSH_BIN / HER_RESIDENT_URL 本来就能改） | 默认值收到 `resident-guard.ts` 一处；读环境变量的写法不动 |
| 每 90 分钟看一次、四分之一的概率自己醒来做事 | 常驻 wakeCheck、`her-schedule.mjs` wakeDue | **不进表**：这是她多久自己醒一次，归拟人化重做 |
| 请求体 64 KB、任务和背景各 4000 字、回复截断（常驻 600 字、工作桥 260 字）、令牌 / Host / Origin / Content-Type 校验、设备动作一条最多两个、时钟回拨 5 分钟、批准 / 拒绝的写法、只认他亲手打的字、任务 ID 和回执核对 | 各文件 | **不进表**：是保护或指令收敛 |

**怎么调**：`QQBOT_RESIDENT_PARAMS` 指向 JSON 文件，只写要改的键（`platform/resident-params.ts`，6 个键，每个写了原来在哪、是什么、谁读、允许范围）。常驻进程和 QQ（Koishi 进程）各自启动时读一次，改了两边都要重启。严格：读不了、不是对象、不认识的键（含 `__proto__`，也包括想调醒来间隔的 `wakeCheckEveryMs`）、不是整数、超范围，有一样就整个不用、全部默认。常驻起来时调过或文件不对就在 `resident.log` 记一行，全部默认不记；QQ 这边没有日志（工作桥没有日志通道，`app.ts` 已到行数上限），两边设的是同一个变量。`ENV_SETTINGS` 已登记，`modules.ts` 已登记新文件。

**发现的不一致（没改，留给用户）**：
1. 常驻读 `DSH_BIN`、`HER_PORT`、`HER_PROFILE` 时空串也当没设（`||`）；工作桥读 `DSH_BIN`、`HER_RESIDENT_URL` 只看设没设（`??`），设成空串就真的用空串。
2. 常驻没起来时，工作桥临时起的 headless 用的 profile 不读 `HER_PROFILE`，总是 lmy。
3. `scripts/watch-her-resident.ps1` 写死看 7777 端口，不读 `HER_PORT`；设了别的端口，看门狗会以为常驻没起来、一直去拉。测试里核对了它和默认端口一致。

改成一致都会改变「设了空串 / 只设了一边」时的行为，这一批没动。

**验收**：
- `packages/bot/test/resident-params.test.ts`（18 项）：
  - 默认值和改造前逐个相同，部署默认值也是；不设变量时就用默认值、不记日志。
  - 常驻和工作桥不再各写一份；醒来间隔还留在原处；看门狗的端口和默认一致。
  - 严格解析：9 种不认的情况，加读文件和日志行。
  - 在临时目录、临时端口起一个真的常驻进程，dsh 换成一直不退出的合成脚本：
    - 设 5 秒时到点掐掉，回执写明超时，只派发一次，日志记一行。
    - 写错一个键时全部默认、日志记原因；令牌不对的请求被 401 挡下，合成脚本一次也没被调起（未经授权零调用）。
  - 另开进程跑工作桥，常驻端口没人听：临时 headless 也按 5 秒掐掉。
- 原有的断线、丢回执、崩溃不重跑测试（`resident-guard.test.ts`）照旧通过。
- 汇总：`test:scripts` 289 过 0 失败；`npm run typecheck` 通过；bot 全量结果见提交说明。

## 全部模块清单

| 模块 | 要改的内容 | 保留的边界与验收 |
| --- | --- | --- |
| 人设、角色卡、DSH preset（第二批已做，见上） | 把散在源码、QQ 专用表达层、DSH preset 前缀和角色卡渲染物里的性格、称呼、表达偏好归到角色资料的一处来源。两端从同一版本渲染。 | 保留按档位披露、诚实说明能力和规则优先级。合成角色验证 QQ 私聊、群聊和 DSH 各只注入自己有权读的内容。入口见 `persona-to-card.ts`、`contact.ts`、`build-presets.mjs`。 |
| 语言与理解（C）（第四批做了软风格规则表、判断约定加两类、补验的两处缺口，余项见上） | 分开会话意图、软风格规则、硬出口检查。让她判断求关心、拒绝、转场和理解纠正，把自然接法还给生成。风格严厉程度可配置，逐项核对旧正则是否仍有兼容价值。 | 原话、猜测、确认和修正分开。保留事实证据、撤回屏障、风险输出约束与故障兜底。用歧义加隔天澄清、撤回与重放验证两端。入口见 `prompt.ts`、`review-exit.ts`、`understanding.ts`。 |
| 心境与恢复（D）（第五批做了心境参数表和道歉 / 解释接没接住的判断，余项见上） | 将一般情绪的衰减与灵敏度归为参数；让她依据当轮证据判断道歉或解释是否接住了这件事，并自己选措辞。 | 危机规则和固定兜底留在程序，私聊情绪原因不进群。验证道歉不会瞬间清零、自然恢复、私聊隔离。入口见 `affect.ts`、`feelings.ts`。 |
| 生活、兴趣、注意力（F、B）（第六批做了生活参数表和「空闲时做什么她自己挑」，见上） | 作息、兴趣、精力、活动时长归为生活资料；把当下选什么和是否延后交给她在可行选项内判断。 | 程序管时间冲突、进度共享、恢复和幂等。验证忙时延后、查错中断、等待续读、重启后接续。入口见 `life/actions.ts`、`world/life-selector.ts`。 |
| 世界与事实 | 地域日历、日常活动素材和个人偏好归到资料；让她选关注与讲述的真实事件。 | 保留事实源、合法行动、结算和可重放队列。验证不凭一句台词补造行动结果，变更偏好不会改写历史。入口见 `world/festivals.ts`、`world/events.ts`。 |
| 主动、留话、承诺与恢复（G） | 主动频率、冷却、业务期限可配置；话题意愿、承不承诺和如何表述交给她。区分程序状态通知和角色口气。 | 保留明确证据、改口单次结算、出站去重、未决投递与回执、取消后下一件能继续。验证丢回执、跨端、重启及到期。入口见 `proactive.ts`、`outbox.ts`、`promises.ts`、`work-handoff.ts`。 |
| 群聊与关系（H） | 群分寸、公开禁区和普通会话的频率设置归一处；交给她判断该不该接、玩笑接没接住。 | 私聊亲密和矛盾不得泄到群里；保留引用归属、已证实的公开关系和对外发送硬上限。验证熟人与陌生人、转场和跨会话。入口见 `group-boundaries.ts`、`group-self.ts`、`group-chat.ts`。 |
| 记忆、遗忘和技能（I、J）（第三批做了阈值表和相关性判断，余项见上） | 统一 QQ 和 DSH 的衰减、保留期、文本预算与超时配置，先对照已提交版本和另一台未提交调参。由她判断相关性、是否引用、哪些有证据的经验值得保留。 | 保留账号隔离、撤回传播、派生摘要失效、来源与旧记录兼容。验证超时仍能聊，换账号读不到，重启后旧摘要不复活，经验只改变对应场景。入口见 `fading.ts`、`cross-recent.ts`、`notebook-learning.ts`。 |
| 视觉、语音、唱歌 | 预算、声音、片段长度可配。由她判断是否需要看、听或调用工具，以及结果怎么说。 | 文件大小硬上限、能力限制、照片审核和出站留在程序。验证超出上限、模型超时或未获审核无越权输出。入口见 `vision/media.ts`、`ai-photo-quality.ts`、`voice-out.ts`、`voice/sing.ts`。 |
| B 站与其他公开平台 | 兴趣主题、可用语言、轮询和普通频率可配；由她选择候选素材与草稿内容。 | 账号授权、平台协议、公开发布审批和审计由程序控制。验证合成草稿不触发实际发布。入口见 `bilibili-feed.ts`、`bilibili-comment.ts`、`bilibili-replies.ts`、`external-drafts.ts`。 |
| Koishi、设备与常驻（第九批做了常驻预算表和部署默认值，见上） | 部署路径、profile、端口、可调资源预算归配置；由她拆分获准任务并选择可用工具。遵循现有指令收敛。 | 主人校验、转发文本无指令权限、设备审批、任务 ID、回执检查留在程序。验证断线、丢回执、重复派发和未经授权零调用。入口见 `instruction-source.ts`、`device-actions.ts`、`her-resident.mjs`。 |
| DSH 桌面、QQ 桥接与手机（第八批做了补回预算表、PWA 协议常数和面板展示参数表，见上） | 统一跨端可调的补回预算，地址、面板展示窗口放配置。桌面和手机本地默认值与共享协议分开。 | 配对、防重放、消息和媒体上限、账号及会话游标、取消后零出站留在程序。验证多页断线补回、切号和重复帧。入口见 `dsh-qqbot-services/chat.js`、`memory/backfill.ts`、`chat-bridge`、`mobile-companion`。 |
| 观察、隐私与质量（K） | 把软风格检查和事实、能力越界从配置与报告里分清。口气建议可调，具体表达由她选。 | 保留审计字段白名单、隐私过滤、拦截原因、确认回执。检查日志与导出没有合成私聊标记和账号，出口不通过时零真实出站。入口见 `decision-audit.ts`、`exit-check.ts`。 |
| 运维、备份与恢复（第七批做了运维参数表，见上） | 服务地址、备份时点、告警接收位置和重启预算归配置。 | 保留启动锁、哈希校验、隔离恢复、符号链接和路径边界、禁止覆写。用临时数据和隔离进程验，不读写生产状态。入口见 `services-watchdog.mjs`、`backup-integrity.mjs`、`restore-drill-state.mjs`。 |

首批从私聊语义判断做起，随后做跨端人设来源和记忆阈值。其余按依赖单独验收与提交。每批记录已改行为、模型判断回退、验收证据、上线待确认项；有意改变行为的快照按仓库规则单独处理。最终以合成数据复跑 QQ、DSH 与常驻的两天联动。

## 2026-11-29 · C 真模型修后复验

以官方 DeepSeek `deepseek-flash`、温度 0、160 token 和实际 2.5 秒预算跑合成私聊。QQ 走实际语义模块和聊天模型客户端，DSH 走实际私聊钩子和默认 HTTP 调用。两个入口独立发请求，账号和对话为合成数据，DSH 文件及账号映射指到临时目录，记忆服务指向不可用的回环地址。未启动线上服务，未发送 QQ。

首轮发现两端把澄清「我没生你的气，当时在赶车」误判为关系修复。修复共用判断提示，要求先区分她在确认他的意思，还是她已表达自己因某事不舒服，并用明确的道歉对照防止把真正的关系修复归到纠正。

修后两轮各在两端跑 9 条。最后一轮两个版本的玩笑式求哄判作接梗，拒绝赴约判作拒绝，两种澄清判作纠正，真正的道歉解释仍判作修复，明确疲惫求哄判作认真关心。分条转述和省略号均走不确定回退，不注入判断；QQ 的分条转述回退没有触发求哄。两端 18 次判断均符合验收预期。

复跑入口为 `packages/bot/test/soul-plugin.test.ts` 的「C 真模型双端合成验收」。仅在测试子进程设置 `QQBOT_DRILL_C_LIVE=1` 及网关密钥，并用 `--test-name-pattern='C 真模型'` 选中该项。开关默认值未改变。本轮覆盖 C 的私聊判断，D 的修复对照只用于确认 C 的修正没有挤掉明确的道歉分类。

## 2026-11-29 · D 真模型双端复验

使用官方 DeepSeek `deepseek-flash`、温度 0、160 token、2.5 秒预算。两端分别调用模型，只发送合成对话。QQ 的恢复场景走实际 App、虚拟时钟、临时心境账、假传输和合成群聊。DSH 走实际桌面记忆插件的私聊钩子和模型 HTTP 客户端，读取临时数据。恢复曲线由 QQ 心境模块计算，DSH 这一轮验收判断和提示注入。

首轮两端都把只有一句「对不起嘛」判为没接住但置信不足，QQ 退回原关键词后却按认真道歉加快恢复。修正共用提示词，使模型按前情判断这句话有没有接到她的难过。只提一句泛泛道歉、没有接前情时归为没接住。无情绪前情的礼貌用语仍归为普通话题。保留既有超时回退和默认关闭的开关。

修后两轮通过。每轮双端各跑五条，认真道歉和认真解释判为接住，随口道歉与道歉后转话题判为没接住，无情绪前情的客气问话判为普通。QQ 另外在三组心境场景验证，当轮难过均保留。认真道歉、认真解释在虚拟一小时后降到明显以下，随口道歉后一小时仍明显。三组群聊提示均未带入私聊原因、道歉和解释的原话或私聊判断。16 项定向回归通过，C 的九组双端真模型样本也再次通过。

复跑时仅在测试子进程设置 `QQBOT_DRILL_D_LIVE=1` 和网关密钥，选中 `app.test.ts` 的「心境与恢复（第五批，QQBOT_REPAIR_JUDGMENT）」与 `soul-plugin.test.ts` 的「D 真模型双端合成验收」。线上服务、配置和真实 QQ 均未参与。

## 2026-11-29 · I、J 双端真模型验收

I 使用实际 QQ 应用入口、DSH 私聊钩子和官方 DeepSeek 模型。Hindsight 返回同一组合成候选，不连接线上记忆库。两端都保留了同义改写对应的两条记忆，排除了含「高海拔」但只涉及摄影展的一条。用停滞响应分别验证两类故障：QQ 的 Hindsight 超时后不带记忆照常回复；相关性模型超时后两端都在时限内回到原有候选，继续生成。另一次并发复跑触发了真网关回退，串行复跑通过。相关性只筛已经召回的候选，本轮未验证生产 Hindsight 的向量检索命中率。

J 发现 DSH 缺少 QQ 笔记经验的读取入口。启用笔记学习且有同一联系人的合法跨端映射时，确认过的 DSH 私聊可以只读 QQ 已验证、仍在有效期内的经验。桌面只注入命中且经验证的笔记，换账号、未确认的会话和其他端均无该入口。读档失败时正常聊天。QQ 继续写经验，桌面不写。最近一次查日期成功时，只更新同主题和关键词组合优先引用的笔记，普通检索仍用主题加关键词，查流水仍保留日期。

用合成航海与园艺笔记验证。两边先采用旧的北口记录，加入有日期证据的南口航标笔记后，下一次都改用南口。园艺仍采用阴凉处的原经验，原尝试和新增证据 ID 均保留。两端分别把实际选出的笔记上下文交给真模型，共六次生成，均采用当前场景优先的记录。

复跑用测试进程变量 `QQBOT_DRILL_I_LIVE=1`、`QQBOT_DRILL_J_LIVE=1` 和网关密钥。入口为 `test/memory-relevance-app.test.ts`、`test/soul-plugin.test.ts`，真模型用例建议串行。未调整生产开关或连接真实 QQ。类型检查通过，默认行为基线 39/39 逐字一致。DSH 的笔记日期默认按 Asia/Shanghai，可用插件配置 `notebookTimeZone` 对齐自定义时区。

### 2026-11-29 · I 隔离 Hindsight 向量验收

使用临时目录、新建 PostgreSQL 和 Hindsight 进程，API 和数据库分别监听动态回环端口。复制本机 multilingual-e5-small ONNX 模型缓存，禁用 Hindsight 的在线抽取、关键词、图谱和时间检索。用真实 pgvector 索引与 trace 核对候选来自语义检索。QQ 合成记录按正常私聊库规则带 `qq-private` 标签，DSH 使用独立合成 owner bank。

合成问题问「开拍前固定曝光，该拿什么当参考」。写入的相关笔记用「室内录像、中性灰卡、亮度基准、手动锁参数」表达，另放一条也提到曝光和布景却只讲幕布褪色的记忆。真实语义检索把灰卡找回，向量相似度约 0.874。幕布干扰项也进入候选，原始检索甚至把它排在灰卡前面。QQ 应用与 DSH 私聊钩子随后分别用真模型筛选，两端只把灰卡相关记忆交给本轮回复。两条生成结果都明确提到中性灰卡，没有幕布或冰箱记录。

通过只挂起召回请求的回环代理注入超时。确认两端实际发出了被挂起的请求，仍进入生成路径并完成一条合成回复，没有沿用上次记忆。QQ 用假传输核对回执，DSH 用私聊钩子的下一步核对。离线相关回归 132 项通过，类型检查通过。验收完毕后关闭隔离进程；没有连接生产 Hindsight、改线上配置或发送真实 QQ。

复跑 `pwsh -NoProfile -File scripts/hindsight-vector-drill.ps1`。本轮覆盖隔离服务上的实际向量索引和两端筛选，不涉及线上库的召回率统计。
