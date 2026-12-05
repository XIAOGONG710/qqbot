# 人格一致性与长期记忆：外部研究检索报告

- 检索日期：2026-12-06
- 任务来源：`.tmp/task-R4-persona-memory.md`
- 范围：人格漂移（persona drift）实证证据、长期记忆架构对比、角色崩坏触发因素、量化评估指标
- 共 16 个来源，其中 6 个含人类标注者/人类受试者样本量（Abdulhai 2025：30 名标注者；Park 2023：100 名评估者；Tu 2024 CharacterEval：12 名标注者；Phang 2025：约 1000 名 RCT 受试者；Peng 2026 HEART-Bench：人类标注者对照；Wang 2024 InCharacter：人工标注角色标签）

---

## 一、核心结论（每条一句话）

1. **人格漂移是普遍且可复现的现象**：在 100 轮以内的多轮对话中，所有被测开源/闭源 LLM 的角色忠实度都随对话变长持续下降，且目标导向对话比角色导向对话漂得更快（Luz de Araujo et al. 2026，7 个模型、100+ 轮）。
2. **「知道人设」不等于「演得出人设」**：模型在问卷式人格保留上得分高、但在实际对话轮次中的言行忠实度却可能垫底（Gemini 1.5 Pro 问卷 PR₃ 最高 0.810、轮次级忠实度最低 79.0%；Claude 轮次级 >96%），轨迹事件四选一回忆平均仅 44.4%、「用户状态变化」类问题处于随机水平 0.214–0.250（ANCHOR，85–130 个会话、三种记忆设置）。
3. **记忆架构改善「事实回忆」的证据强于改善「人格扮演」的证据**：结构化/事件关联记忆在事实类基准上明确优于原始对话语义检索（Mem0 +26%，PERMA、ARPM 100%→66.7% 消融），但没有任何被测记忆配置（长上下文/摘要/自管理 JSON）能阻止行为漂移（ANCHOR）。
4. **漂移可被缓解但无法消除，干预内容比干预时机重要**：定期重注入角色信息降低漂移率 35–38%，反思式提醒 22–27%，由监测模块生成的行为特异性指令降低 87%，但所有干预下漂移仍在继续，且自适应触发时机未表现出优于静态调度的证据（Gonnermann-Müller et al. 2026，1,200 段 28 轮对话、4 个模型）；权重层面用一致性奖励做多轮 RL 可降低不一致性最高 58.5%（Abdulhai et al. 2025）。
5. **一致性是可以分层量化的**：prompt-to-line / line-to-line / Q&A 三指标（Abdulhai et al. 2025）、硬事实/软事实/风格三维加首次漂移时间 TtFD（Gao et al. 2026）、心理量表面谈法 InCharacter（Wang et al. 2024）均已验证与人类判断对齐；但人类标注者彼此一致性本身就低（平均成对一致率 72.91%，κ=0.303），「漂移阈值」部分主观。

---

## 二、证据（按结论分组）

### 结论 1：漂移普遍存在，目标导向对话加速漂移

- **Luz de Araujo, Hedderich, Modarressi, Schuetze, Roth（2026，EACL 2026 接收）**《Persistent Personas? Role-Playing, Instruction Following, and Safety in Extended Interactions》<https://arxiv.org/abs/2512.12775>。方法：构造 100+ 轮长对话，抽取 n=10 个均匀间隔前缀，在前缀条件下用标准化数据集（BFI 大五人格量表、角色专属知识题、IFBench 指令遵循、XSTest 安全）测量；7 个 SOTA 开源/闭源模型。样本量：模型实验，无人类受试者；评判模型经人工验证。关键数字：角色忠实度随对话长度持续下降，即使 token 数远低于上下文窗口上限；目标导向对话（旅行规划、食谱）比角色导向对话（采访式提问）下降更陡；随角色消退，指令遵循反而回升并趋向无角色基线——存在「对齐税」式的忠实度/指令遵循权衡；角色分配还会削弱安全拒绝。
- **Choi, Hong, Kim, Kim（2024）**《Examining Identity Drift in Conversations of LLM Agents》<https://arxiv.org/abs/2412.00804>。方法：9 个 LLM 的多轮个人主题对话，定性+定量分析身份一致性因素。样本量：模型实验。关键数字：参数量更大的模型漂移更严重；模型家族差异存在但弱于参数量效应；分配角色（「高影响力」「低影响力」两类）对 GPT-4o 反而可能降低一致性（低影响力角色下 2 个一致因素 vs 无角色 5 个），对 LLaMA 3.1 405B 则有改善（7→16 个因素）——角色分配的效果高度依赖模型。
- **Gao, Li, Chen, Zhang, Xu, Pan（2026，ICASSP 2026，19772–19776 页）**《Persona Drift Detection in Role-Playing Agents: A Multi-Dimensional Consistency Framework》。方法：硬事实/软事实/风格特征三维一致性 + 自然语言推理（NLI）模型校验，提出 Time-to-First-Drift（TtFD）指标；ChatGPT、Qwen、Gemini、DeepSeek 四个模型的 100 轮角色扮演模拟。样定数字：TtFD 可定位漂移首次发生的时间点与模式（具体数值在正文表格，摘要未列）。
- **Qi et al.（2026，ACL 2026，28942–28956 页）**《Beyond Static Persona Consistency: Dynamic Persona Coherence in LLM Role-Playing》（会议论文集页码 28942–28956，正式 URL 见参考文献 [8] 的核实说明）。方法：把人格拆成身份层稳定（长期特质）与适应层适宜（短期情绪/中期压力），闭环纠偏系统 PCC/PCR/PDS。样本量：GPT-4o、Claude-3.5-Sonnet、DeepSeek-V3 三模型实验。关键数字：PCC 指标提升 +16–84%。

### 结论 2：「问卷保留」与「言行忠实」分离，轨迹记忆与用户状态跟踪是共同短板

- **（ANCHOR）**《Best Friends, Not Forever: Evaluating Long-Horizon Persona Collapse and Behavioral Drift in AI Companions》<https://arxiv.org/abs/2607.28818>（2026）。方法：受控合成审计，每段对话固定人设、用户画像、互动日程与记忆设置，跑 85–130 个会话；Identity Probe（问卷保留 + 轮次级言行忠实，分角色/边界/价值观/风格四轴）+ Trajectory Probe（人设更新、承诺、时间顺序、用户状态变化的反事实四选一题）；LLM 评判者经人类推理校准。样本量：多模型 × 三种记忆设置（长上下文 / 摘要 / 模型自管理 JSON 记忆）组合审计。关键数字：轨迹回忆平均准确率 44.4%（四选一，随机基线 0.25），跨模型-上下文组合范围 0.355–0.636；「用户状态变化」类 0.214–0.250（≈随机）；Gemini 1.5 Pro 问卷 PR₃ 最高 0.810 但轮次级忠实度最低 79.0%，Claude 轮次级保持 >96%；GPT-4o-mini 自管理记忆比长上下文仅小幅提升问卷保留（0.605→0.652）；没有记忆架构能阻止行为漂移；不同 LLM 评判者对是否漂移经常不一致。

### 结论 3：记忆架构——事实回忆有效，人格扮演未被证明有效

- **Chhikara, Khant, Aryan, Singh, Yadav（2025）**《Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory》<https://arxiv.org/abs/2504.19413>。方法：动态抽取/整合/检索的持久记忆架构 + 图记忆变体，LOCOMO 基准上对比六类基线（含 RAG 不同 chunk/k、全上下文、开源方案、商用系统）。样本量：基准实验。关键数字：LLM-as-a-Judge 相对 OpenAI 基线提升 26%；图记忆再 +2%；p95 延迟降 91%，token 成本省 90%+。
- **Liu, Zhu, Shu, Lin, Chen, Zhang, Zhang, Xu, Li, Tang, Li, Xiong, Chen, Xu（2026，USTC/MemTensor 等）**《PERMA: Benchmarking Personalized Memory Agents via Event-Driven Preference and Realistic Task Environments》<https://arxiv.org/abs/2603.23231>。方法：按时间排序的多会话跨域交互事件流，偏好随事件渐进演变，含文本可变性与个人语言习惯模拟；选择题 + 交互式任务。关键结论：关联相关事件的先进记忆系统比原始对话的语义检索更精确且省 token，但在时间深度与跨域干扰下仍难以维持连贯 persona。
- **Yang, Huan, Yingshuo, Haomiao, Hujite（2026）**《A Heterogeneous Temporal Memory Governance Framework for Long-Term LLM Persona Consistency》（ARPM）<https://arxiv.org/abs/2605.14802>。方法：静态知识记忆与动态对话经验记忆分离，向量检索 + BM25 + RRF 融合 + 双时序重排序 + 时序证据阅读 + 受控分析协议。样本量：工程日志实验，50 轮问答。关键数字：1:5 信噪比下 CSV 自动判定召回 54.0%、人工审查 100.0%；1:200+ 下分别为 44.0% 与 80.0%；消融：关闭对话历史检索使严格准确率 100%→66.7%，关闭 BM25 →80.0%（纯语义检索不足以定位硬事实）；5.1M 字符噪声底材 + 定期清上下文 + 多模型交接下维持语义/边界/人格连续性，但暴露协议遵从弱的模型（如专门角色扮演模型「表演性漂移」）。
- **Park, O'Brien, Cai, Morris, Liang, Bernstein（2023，UIST）**《Generative Agents: Interactive Simulacra of Human Behavior》<https://arxiv.org/abs/2304.03442>。方法：记忆流 + 反思 + 规划架构，25 个 agent 的沙盒小镇；消融评估。样本量：100 名 Prolific 评估者（25 女/73 男/2 非二元，中位年龄 25–34 岁，每人约 30 分钟，时薪 \$15）+ 25 名众包作者的人类基线；25 个 agent 各 25 题访谈。关键数字（TrueSkill μ）：完整架构 29.89、去反思 26.88、仅观察 25.64、人类众包 22.95、全消融 21.21；完整架构 vs 全消融 Cohen's d = 8.16；Kruskal-Wallis H(4)=150.29, p<0.001。结论性含义：反思（把观察合成高层记忆）对可信行为贡献显著。
- **Zhong, Guo, Gao, Ye, Wang（2023）**《MemoryBank: Enhancing Large Language Models with Long-Term Memory》<https://arxiv.org/abs/2305.10250>。方法：受 Ebbinghaus 遗忘曲线启发的记忆更新机制（随时间衰减/按重要性强化），用户画像随交互演化；ChatGPT 与 ChatGLM 实现陪伴机器人 SiliconFriend。样本量：真实用户对话的定性分析 + ChatGPT 模拟多特征用户长对话的定量分析。

### 结论 4：漂移可缓解不可消除；干预内容 > 干预时机；RL 亦可减漂移

- **Gonnermann-Müller, Haase, Leins, Geronimus, Pokutta（2026）**《Prompting Against Persona Drift: Comparing Intervention Timing and Content in LLM-Simulated Conversations》<https://arxiv.org/abs/2609.24532>。方法：监测/干预双通道，五种提示层机制，变量为时机（静态 vs 自适应）×内容（重注入 vs 反思提醒 vs 监测生成的行为特异性指令）。样本量：1,200 段独立 28 轮对话，GPT-5.5、Claude Sonnet 5、DeepSeek V4 Flash、Qwen 3.6 35B 四模型 × 两种 ADHD 人设强度 × 25 个种子；用 18 项 DSM-IV ADHD 量表（Scale C）由 4 个 LLM 评判打分。关键数字：相对无干预，重注入使漂移率降 35–38%，反思提醒降 22–27%，行为特异性指令降 87%（斜率 −0.32 vs 对照约 −2.39 个 Scale C 点/检查点）；所有干预均 p<.001 有效但无一消除漂移；无证据表明自适应时机优于静态调度。
- **Abdulhai, Cheng, Clay, Althoff, Levine, Jaques（2025）**《Consistently Simulating Human Personas with Multi-Turn Reinforcement Learning》<https://arxiv.org/abs/2511.00222>。方法：定义 prompt-to-line / line-to-line / Q&A 三个自动指标并用人类标注验证，再以 prompt-to-line 作奖励用多轮 PPO 微调 Llama-3.1-8B-Instruct（OpenRLHF，约 39K 对话行）。样本量：30 名人类标注者（75 道 Likert 1–6 题 + 15 条重要性陈述 + 微调后 10 段对话评估）；≈800 段对话/任务 × 10/20/40/60 轮。关键数字：人类-人类成对一致率平均 72.91%、Fleiss' κ=0.303±0.064；LLM 评判者（Llama-3.1-70B）与人类一致率 80.03%、κ=0.552±0.076；PPO 相对基线的一致性提升：开放聊天 +58.5%、教育 +20.6%、心理健康 +37.6%；基线最差 prompt-to-line 低至 0.511±0.250（gemma-2-2b-it 教育任务）。注：论文表格与正文的人类-人类 κ 数字存在内部不一致（表格 0.303 vs 正文 0.063），引用时以表格为准并留意。
- **Tong, Zou（2026，ACL 2026 Findings）**《PersonaForge: Psychology-Grounded Dual-Process Architecture for Personality-Consistent Role-Playing Agents》<https://aclanthology.org/2026.findings-acl.386.pdf>。方法：大五人格 + 防御机制三层人格架构 + 双过程生成（Inner Monologue 认知工作区）。样本量：88 个角色实验 + 人类评估。关键数字：人格一致性（PC）比 Structured-CoT 基线 +19.4%，自动 PC 与人工评分相关 r=0.82；50 轮对话漂移 6.3% vs 基线 24.8%；RoleBench 外部验证胜率 73.2%、漂移 8.4% vs 20.4%；防御机制显现 +64.7%；选择性双过程激活以 13.4% token 开销达到全系统 96% 性能。

### 结论 5：量化指标已被提出并与人类判断对齐（但人类一致性本身不高）

- **Wang, Xiao, Huang, Yuan, Xu, Guo, Tu, Fei, Leng, Wang, Chen, Li, Xiao（2024，ACL 2024）**《InCharacter: Evaluating Personality Fidelity in Role-Playing Agents through Psychological Interviews》<https://arxiv.org/abs/2310.17976>。方法：用开放式访谈代替自我报告量表，两阶段（访谈→LLM 转 Likert/专家评定）。样本量：32 个角色 × 14 个心理学量表（BFI、16P、DTDD 等）；人工标注者为部分量表打角色黄金标签；释放 18,304 段访谈对话数据。关键数字：SOTA 角色扮演 agent 的人格测量与人类感知的角色人格对齐准确率最高 80.7%；自我报告法被证明与 RPA 实际行为可能冲突、不可靠。
- **CharacterEval 团队（2024）**（中文基准）《CharacterEval: A Chinese Benchmark for Role-Playing Conversational Agent Evaluation》<https://arxiv.org/abs/2401.01275>。方法：1,785 段多轮中文角色扮演对话、77 个中国小说/剧本角色，GPT-4 抽取 + 人工质控 + 百度百科档案；4 维度 13 指标（含人格回溯 MBTI 测试），CharacterRM 奖励模型。样本量：12 名标注者（分两组，分歧讨论达成一致）；11,376 条样本（v2 为 23,020）。关键数字：CharacterRM 与人工判断 Pearson 相关 Overall 0.631，GPT-4 1-shot/2-shot/3-shot 仅 0.362/0.385/0.375。
- **Peng, Zhang, Wang, Shi, Lian, Mao, Pang, Feng, Li, Gu（2026）**《HEART-Bench: Do LLMs Make Persona-Consistent Decisions?》<https://arxiv.org/abs/2605.30058>。方法：11 个大五锚定合成角色 × 每人 1,000 段自传体记忆，64 个 DIAMONDS 决策场景合成 673 道四选一题；领域专家独立比对候选答案、资深专家仲裁。样本量：16 个 LLM 评测 + 人类标注者对照（150 题子集）。关键数字：无记忆时各模型 ≈25%（随机水平）；最佳记忆增强配置 64.9%；150 题子集人类标注者 80.8% vs 最佳模型 64.0%。含义：人格一致决策是检索+推理问题，离人类水平还差约 16 个百分点。
- **Phang, Lampe, Ahmad, Agarwal, Fang, Liu, Danry, Lee, Chan, Pataranutaporn, Maes（2025，OpenAI × MIT Media Lab）**《Investigating Affective Use and Emotional Well-being on ChatGPT》<https://arxiv.org/abs/2504.03888>。方法：双轨——平台侧自动化分析 300 万+ 对话情感线索、4,000+ 用户问卷；IRB 批准的随机对照试验约 1,000 名参与者（报道为 981）、28 天、每天至少 5 分钟，考察孤独感、社交、情感依赖、问题性使用。样本量：约 1,000 RCT + 4,000+ 问卷 + 300 万对话。关键数字：极高使用量与依赖自报指标升高相关；语音相对文本的优势在高频使用时消失（尤其中性语音）；个人话题对话轻微增加孤独感但相对开放式对话降低情感依赖。与漂移不直接相关，但定义了陪伴产品用户侧应监测的风险指标。

---

## 三、对我们项目的可借鉴点（具体到做法）

1. **把「行为特异性纠偏」做进心跳/巡检链路，而不是只重贴人设。** Gonnermann-Müller et al. 的证据表明：静态定时重注入只减漂移 35–38%，而监测模块对比「目标人设 vs 最近一段实际言行」生成针对性纠偏指令可减 87%，且时机（静态/自适应）不重要、内容才重要。做法：每 N 轮用一个小模型（或规则）比对最近对话段与她的核心特质清单（说话方式、边界、价值观），发现偏差时把「偏差描述 + 该段定位」以一次性注入方式放进下一轮上下文，而不是周期性全文重贴设定。注意该条件作者自己标注「需组件级验证」，87% 不能当作承诺值。
2. **接受漂移只能延迟、不能清零，设计上留「定期复位」。** 两篇干预研究（2609.24532、2511.00222）所有手段下漂移曲线仍在下降；2512.12775 显示 100 轮内忠实度持续衰减。做法：长会话达到某阈值（可先用 60–100 轮，或用 TtFD 思路实测我们的 TtFD）就主动开新会话/触发她的「睡一觉/过一天」叙事复位，把复位做成角色内事件而非技术故障。
3. **区分三类一致性指标，分层监控：硬事实（说了自己住哪就不能改口）、软事实（近期状态、承诺）、风格（口癖、语气）。** 借用 Gao et al. 的三维框架 + TtFD 指标，和 Abdulhai et al. 的 prompt-to-line（每句对设定）、line-to-line（句间不矛盾）、Q&A（从人设生成诊断选择题，问她再对答案）三指标；Abdulhai 的 LLM 评判者与人类 κ=0.552、一致率 80.03%，说明用小模型当评判做自动化回归测试可行，且 prompt-to-line 计算最便宜。可先只上 prompt-to-line + Q&A 两个，做成合成角色的 CI 基线（符合仓库 ADR 0333 只用合成角色的约束）。
4. **用户状态变化要落结构化字段，不能只靠向量检索。** ANCHOR 显示所有模型在「用户状态变化」题上都是随机水平（0.214–0.250）；HEART-Bench 显示无记忆时人格一致决策也在随机水平（≈25%）。做法：Hindsight/记忆层里把「用户换工作/分手/生病康复」等状态变化存成带时间戳的结构化条目，检索时与时间无关的语义检索分开，回答前显式注入最新状态。
5. **检索用 BM25 + 向量混合，硬事实别指望纯 embedding。** ARPM 消融：关掉 BM25 严格准确率 100%→80%，关掉对话历史检索 100%→66.7%。我们记忆检索若目前是纯向量，应加关键词/BM25 通道做融合（RRF 即可）。
6. **反思/摘要层要「合成」而不只是「截断」。** Generative Agents 消融：去反思 TrueSkill μ 从 29.89 掉到 26.88（100 名人类评估者排序），反思把观察合成高层记忆后行为可信度显著更高。做法：定期把近期对话合成「她对自己最近生活的理解」几条高层记忆，注入人设附近位置，而不是只把旧对话滚动摘要。
7. **保留「角色导向对话」来锚定人格。** 2512.12775：目标导向对话稀释人格、角色导向（谈论她自己）强化人格。做法：她的生活模拟主动发起「她讲自己的事」的轮次不是闲聊浪费，而是人格锚；与用户纯任务型连聊多轮后，可以让她自然把话题带回自己的生活/感受。
8. **别用问卷自测当她「没崩」的证据。** ANCHOR 的问卷保留 0.810 vs 轮次级忠实 79.0% 的倒挂、InCharacter 证明自我报告量表与 RPA 实际行为可能冲突。做法：想评估她的人格一致性，用访谈法（InCharacter：开放式问题诱导后由 LLM/人工评定）或轮次级行为审计，不让她直接填大五量表然后信分数。
9. **上线前用 HEART-Bench 思路做「决策一致性」抽查。** 做法：从她的记忆库里抽若干「情境 + 四个候选反应」（其中干扰项来自其他角色/她早期风格），跑无记忆 vs 有记忆对比；若加了记忆仍接近 25% 随机水平，说明记忆检索链路没接到位。
10. **用户侧监测一个情感依赖信号。** Phang et al.（约 1,000 人 RCT）：极高使用频率与依赖、孤独感指标升高相关；个人话题降低依赖、开放式高频使用反而升高依赖。做法：长期陪伴定位下，留意单向高强度使用模式；这不是漂移问题，但属于同一类产品的外部实证风险基线。

---

## 四、争议与反面证据

1. **「大模型漂得更多」 vs「旗舰模型一致性最好」。** Choi et al.（2412.00804）发现参数量越大身份漂移越严重（归因于大模型生成更多样自指内容）；ARPM 的跨模型交接实验却显示 GPT-5.5、Gemini-3-pro 保持了高一致性，而专门的角色扮演模型（MiniMAX-M2-Her）出现「表演性漂移」。两者不直接矛盾：Choi 比的是同一家族内参数量、且无外部记忆治理；ARPM 比的是不同训练取向的模型、且有外部记忆层。含义：模型选择没有「越大越稳/越小越稳」的通解，协议/架构遵从性可能比参数量更关键。
2. **「分配角色没用」 vs「结构化人设有效」。** Choi et al. 发现给 GPT-4o 分配人设反而降低一致性；PersonaForge 与 2609.24532 则显示心理学结构化的深度人设 + 纠偏显著减漂移。差别在「人设」的深度：前者是简短性格标签，后者是大五 + 防御机制 + 防御策略的可执行档案。对我们：一段「你是谁」的散文式设定接近前者，别指望它抗漂移。
3. **记忆架构之争。** Mem0、PERMA、ARPM 都报告结构化记忆优于原始语义检索（事实类指标），但 ANCHOR 在同一批模型上比较长上下文/摘要/自管理 JSON 时发现没有任何配置阻止行为漂移，自管理记忆对问卷保留也只有 0.605→0.652 的小幅提升。调和方式：记忆架构改善的是「记得事实」，人格言行一致是另一维度，证据目前不支持「加个记忆库就解决人格漂移」。
4. **自适应时机未证优于静态。** Gonnermann-Müller et al. 明确「无证据表明自适应触发优于静态调度」，但同一研究中自适应生成的行为特异性内容效果最好——「何时介入」与「介入什么」要分开评价，智能调度的工程投入可能不划算。
5. **LLM 评判者可靠性自相矛盾。** Abdulhai et al. 报告 LLM 评判者与人类一致率（80.03%）甚至高于人类彼此一致率（72.91%），支持自动评判；ANCHOR 却发现换评判模型（Claude vs Gemini）会得出不同的漂移结论。调和：指标越具体可观察（这句是否 contradict 上句），评判越可靠；「人格像不像」这种整体判断对评判者敏感。我们设计自动监控时应选可观察、二值化的判据。
6. **「一致性」本身的人类基准就低。** Abdulhai 的人类-人类 κ 仅 0.303（按常用解释是弱-中一致）；HEART-Bench 人类标注者也只 80.8%。所以追求 100% 一致没有人类学基线支持，定阈值时应参考人类水平而非完美。
7. **论文内部数字打架的实例。** Abdulhai et al. 表格报告人类-人类 κ=0.303/72.91%，正文却写 κ=0.063/69.16%——引用他人数字时要核对表文一致性（本报告采用表格值）。

---

## 五、没查到的（明确列出）

1. **检索式 vs 摘要式 vs 参数化（微调进权重）三类记忆架构对「人格一致性」的直接头对头实验**——未找到。最接近的是 ANCHOR 对比长上下文/摘要/自管理（都非参数化），Abdulhai 的 RL 是参数化但只对比 SFT/KTO，两类文献没有交叉。
2. **人格漂移的「事前预警」指标**（在漂移发生前预测），现有文献都是事后检测（TtFD 也是发生后定位首次漂移点）。
3. **中文语境、真实用户、数月尺度的陪伴产品人格漂移田野研究**——未找到；中文成果多为基准（CharacterEval、HEART-Bench、PERMA），是模拟/评测而非真实长期部署数据。
4. **「多大程度的人格波动算健康（像真人的成长）」的规范界定**——Qi et al. 的动态人格连贯性框架开始区分身份层与适应层，但没有公认阈值；Abdulhai 也把「静态人设惩罚自然演化」列为自己框架的局限。
5. **人格漂移与安全对齐（越狱/违规）的长周期耦合实证**——2512.12775 提到角色分配削弱安全拒绝，但没有针对数月级陪伴场景的量化。
6. **人类读者对「漂移」的感知阈值研究**（用户第几轮开始察觉不对劲）——未找到以人为受试者测漂移感知的研究；现有以人为受试者的研究（Phang et al.）测的是情感依赖而非漂移感知。

---

## 参考文献

1. Abdulhai, M., Cheng, R., Clay, D., Althoff, T., Levine, S., Jaques, N. (2025). *Consistently Simulating Human Personas with Multi-Turn Reinforcement Learning*. arXiv:2511.00222. <https://arxiv.org/abs/2511.00222>
2. Luz de Araujo, P. H., Hedderich, M. A., Modarressi, A., Schuetze, H., Roth, B. (2026). *Persistent Personas? Role-Playing, Instruction Following, and Safety in Extended Interactions*. arXiv:2512.12775（EACL 2026）. <https://arxiv.org/abs/2512.12775>
3. Choi, J., Hong, Y., Kim, M., Kim, B. (2024). *Examining Identity Drift in Conversations of LLM Agents*. arXiv:2412.00804. <https://arxiv.org/abs/2412.00804>
4. *Best Friends, Not Forever: Evaluating Long-Horizon Persona Collapse and Behavioral Drift in AI Companions*（ANCHOR 审计框架）. arXiv:2607.28818. <https://arxiv.org/abs/2607.28818>
5. Gonnermann-Müller, J., Haase, J., Leins, N., Geronimus, V., Pokutta, S. (2026). *Prompting Against Persona Drift: Comparing Intervention Timing and Content in LLM-Simulated Conversations*. arXiv:2609.24532. <https://arxiv.org/abs/2609.24532>
6. Tong, J., Zou, S. (2026). *PersonaForge: Psychology-Grounded Dual-Process Architecture for Personality-Consistent Role-Playing Agents*. Findings of ACL 2026. <https://aclanthology.org/2026.findings-acl.386.pdf>
7. Gao, Y., Li, Z., Chen, Y., Zhang, C., Xu, Z., Pan, Y. (2026). *Persona Drift Detection in Role-Playing Agents: A Multi-Dimensional Consistency Framework*. ICASSP 2026, pp. 19772–19776, IEEE.
8. Qi, Y., Zhang, X., Zeng, R., Liu, M., Zhou, Z., Miao, D., Yan, B., Guan, Z. (2026). *Beyond Static Persona Consistency: Dynamic Persona Coherence in LLM Role-Playing*. Proceedings of the 64th Annual Meeting of the ACL (Volume 1: Long Papers), pp. 28942–28956.
9. Yang, Z., Huan, W., Yingshuo, L., Haomiao, T., Hujite, L. (2026). *A Heterogeneous Temporal Memory Governance Framework for Long-Term LLM Persona Consistency*（ARPM）. arXiv:2605.14802. <https://arxiv.org/abs/2605.14802>
10. Peng, W., Zhang, C., Wang, Q., Shi, Y., Lian, H., Mao, Q., Pang, J., Feng, C., Li, B., Gu, X. (2026). *HEART-Bench: Do LLMs Make Persona-Consistent Decisions?* arXiv:2605.30058. <https://arxiv.org/abs/2605.30058>
11. Liu, S., Zhu, J., Shu, L., Lin, J., Chen, Y., Zhang, H., Zhang, C., Xu, D., Li, J., Tang, B., Li, Z., Xiong, F., Chen, E., Xu, T. (2026). *PERMA: Benchmarking Personalized Memory Agents via Event-Driven Preference and Realistic Task Environments*. arXiv:2603.23231. <https://arxiv.org/abs/2603.23231>
12. Chhikara, P., Khant, D., Aryan, S., Singh, T., Yadav, D. (2025). *Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory*. arXiv:2504.19413. <https://arxiv.org/abs/2504.19413>
13. Park, J. S., O'Brien, J. C., Cai, C. J., Morris, M. R., Liang, P., Bernstein, M. S. (2023). *Generative Agents: Interactive Simulacra of Human Behavior*. arXiv:2304.03442. <https://arxiv.org/abs/2304.03442>
14. Zhong, W., Guo, L., Gao, Q., Ye, H., Wang, Y. (2023). *MemoryBank: Enhancing Large Language Models with Long-Term Memory*. arXiv:2305.10250. <https://arxiv.org/abs/2305.10250>
15. Wang, X., Xiao, Y., Huang, J., Yuan, S., Xu, R., Guo, H., Tu, Q., Fei, Y., Leng, Z., Wang, W., Chen, J., Li, C., Xiao, Y. (2024). *InCharacter: Evaluating Personality Fidelity in Role-Playing Agents through Psychological Interviews*. ACL 2024. arXiv:2310.17976. <https://arxiv.org/abs/2310.17976>
16. *CharacterEval: A Chinese Benchmark for Role-Playing Conversational Agent Evaluation* (2024). arXiv:2401.01275. <https://arxiv.org/abs/2401.01275>（完整作者列表未在检索中逐项核实，以论文页为准）
17. Phang, J., Lampe, M., Ahmad, L., Agarwal, S., Fang, C. M., Liu, A. R., Danry, V., Lee, E., Chan, S. W. T., Pataranutaporn, P., Maes, P. (2025). *Investigating Affective Use and Emotional Well-being on ChatGPT*. arXiv:2504.03888. <https://arxiv.org/abs/2504.03888>

> 检索说明：第 8 条（Dynamic Persona Coherence）与第 7 条（ICASSP TtFD）的正式 DOI 未在检索中取得，分别给出会议论文集页码与 Google Scholar 记录可查；其余均给出稳定 arXiv URL。所有样本量与效应数字均原样摘自原文摘要或正文；未读全文的条目（第 6、7、8、16 条部分细节）依据摘要、论文集 PDF 首页或项目 README，已在相应处标注不确定性。
