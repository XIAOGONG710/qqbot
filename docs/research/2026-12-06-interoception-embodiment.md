# 内感受与具身体验建模：研究证据与项目借鉴

检索日期：2026-12-06。范围：计算神经科学、心理学、实验心理学、人机交互、自然语言处理与中文综述；优先 2015–2026 年文献，Seth (2013) 作为奠基模型保留并明确标注。本文是定向检索报告，不是按 PRISMA 完整筛选的系统综述。共引用 22 个来源，其中 7 个为明确报告人体样本量的原始实证研究（另有人体样本的元分析、范围综述及语料研究）；理论、仿真、工程原型与人体实验已分别标注。

## 一、核心结论

1. **“身体状态→感受”较稳妥的计算描述是“生理信号＋情境／目标先验→预测误差→感受与调节动作”的循环推断，而不是把心率、血糖或疲劳度直接线性翻译成某种情绪。** [1–6]
2. **把模拟生理状态接进对话 agent 已有可运行原型，但“生理状态→自然对话表达→用户长期关系收益”的完整因果链尚未被验证。** [7–9]
3. **身体感觉在语言中确实可被识别，且听觉心跳能改变人的情绪视角与共情自评；但“怎样让饥饿、疲劳、心跳说得像真人而不是状态播报”仍缺少直接实验。** [10–12]
4. **具身证据支持身体反馈参与情绪，但不支持“没有身体就没有情绪”的强命题：面部反馈效应小且依赖任务，身体感觉地图与客观内感受能力可以分离。** [13–16, 21–22]
5. **内感受准确性、主观敏感性、解释方式与情绪不是同一变量；角色状态建模应分别表示“发生什么”“我注意到什么”“我怎样解释”，不能默认越敏感就越情绪化。** [17–20]

## 二、证据

### 结论 1：感受来自身体信号与预测、情境和调节行动的循环

**[1] Seth, A. K. (2013). Interoceptive inference, emotion, and the embodied self. *Trends in Cognitive Sciences, 17*(11), 565–573.** DOI：<https://doi.org/10.1016/j.tics.2013.09.007>
- 样本量：无；理论综述，非人体实验。
- 方法：以预测编码和主动推断统一解释内感受、情绪与自我。
- 可核验内容：情绪由“内感受传入原因的生成模型”主动推断得到；预测误差一方面更新对身体状态和情绪原因的信念，另一方面通过自主反射转为调节动作。模型明确包含更高层动机与目标对“期望／推断生理状态”的影响。
- 证据边界：这是概念模型，不是已完成的定量工程实现；年份略早于任务建议的近十年窗口，但属于该方向奠基文献。

**[2] Barrett, L. F., & Simmons, W. K. (2015). Interoceptive predictions in the brain. *Nature Reviews Neuroscience, 16*, 419–429.** DOI：<https://doi.org/10.1038/nrn3950>
- 样本量：无；观点／理论综述。
- 方法：把皮质连接解剖与贝叶斯主动推断结合，提出 Embodied Predictive Interoception Coding（EPIC）模型。
- 可核验内容：无颗粒皮层运动区发出对身体预期状态的内感受预测，上行内脏感觉约束这些预测；预测偏差被视为身心健康问题的共同易感性机制之一。
- 证据边界：解剖与功能组织是模型主张，不能把每一条通路都当作已独立验证的角色设计规则。

**[3] Allen, M., Levy, A., Parr, T., & Friston, K. J. (2022). In the Body's Eye: The computational anatomy of interoceptive inference. *PLoS Computational Biology, 18*(9), e1010490.** DOI：<https://doi.org/10.1371/journal.pcbi.1010490>
- 样本量：无人体被试；仿真研究。惊跳／病变仿真使用 **60 个模拟 agent**（健康 30、内感受病变 30）；合成 HRV 使用 **3 个 agent，每个 1,000 个 trial**。
- 方法：以 POMDP 实现心脏主动推断，耦合心脏期相与外感受视觉推断；用视觉精度 α、心脏精度 β、转移精度 ζ 表示不确定性。
- 可核验内容：健康模拟 agent 在意外威胁后出现心跳加速并习惯化；内感受病变削弱心脏加速和后威胁信念更新，但基线威胁预期约高 **5–10 个百分点**；三种参数设定的模拟平均心率分别约 **63.5、59.5、84 BPM**。
- 证据边界：这些数字是仿真输出，不是患者或真人效应量；作者明确称其为 proof of principle。

**[4] Tschantz, A., Barca, L., Maisto, D., Buckley, C. L., Seth, A. K., & Pezzulo, G. (2022). Simulating homeostatic, allostatic and goal-directed forms of interoceptive control using active inference. *Biological Psychology, 169*, 108266.** DOI：<https://doi.org/10.1016/j.biopsycho.2022.108266>
- 样本量：无人体被试；**5 组递进仿真**。
- 方法：用不同生成模型表示稳态、异稳态和目标导向的内感受控制。
- 可核验内容：控制目标不只是把偏差降到零，而是降低预期与实际内感受之间的预测误差／自由能；异稳态控制会依据外感受线索提前准备未来身体需要，目标导向控制则协调“活动→未来身体结果”的多步骤计划。
- 对建模的直接含义：角色不能只有“饿值下降”，还需要预期 upcoming 活动会怎样改变身体状态，并据此提前决定进食或休息。

**[5] Salamone, P. C., Legaz, A., Sedeño, L., et al. (2021). Interoception Primes Emotional Processing: Multimodal Evidence from Neurodegeneration. *Journal of Neuroscience, 41*(15).** DOI：<https://doi.org/10.1523/JNEUROSCI.2578-20.2021>；全文：<https://pmc.ncbi.nlm.nih.gov/articles/PMC8143206/>
- 样本量：**114 人**，健康对照 48、行为变异型额颞叶痴呆 19、帕金森病 25、阿尔茨海默病 22；脑电分析 **100 人**，结构 MRI **99 人**，静息态 fMRI **96 人**。
- 方法：先跟随自己的真实心跳或外源性心跳敲击，再做面部情绪识别；同步记录 128 导脑电、心跳诱发电位（HEP）、结构 MRI 与静息态连接。每个情绪识别 block 含 **56 张**静态面孔，每张 **200 ms**。
- 可核验内容：健康对照在内感受启动后对负性面孔识别更好（*p* = .01，Cohen's *d* = .27），HEP 调制增强；不同神经退行性疾病组呈选择性破坏。仅 bvFTD 组的客观内感受准确性受损。
- 证据边界：测量的是情绪识别启动效应，不是角色对话效果；样本为老年人及患者群体，不能直接外推到年轻陪伴用户。

**[6] Swami, V., Hochstöger, S., Kargl, E., & Stieger, S. (2022). Hangry in the field: An experience sampling study on the impact of hunger on anger, irritability, and affect. *PLoS ONE, 17*(7), e0269629.** DOI：<https://doi.org/10.1371/journal.pone.0269629>
- 样本量：**121 人**入组；**76 人**完成至少每天一份、持续 21 天的问卷；**64 人**完成最终问卷（摘要报告样本）；**39 人**完成全部 **105 次**请求；共 **9,142 份**经验取样报告。
- 方法：ESMira 应用，每天 5 次随机／固定提示（固定为 8:00、12:00、18:00），0–100 视觉 analog 量表测量饥饿、愤怒、易怒、愉悦和唤醒；两层随机截距／随机斜率多层回归，控制性别、年龄、BMI、饮食行为与特质愤怒。
- 可核验内容：饥饿与更高愤怒、更高易怒、更低愉悦相关；与唤醒无稳定显著关联。报告的解释方差约为易怒 **56%**、愤怒 **48%**、愉悦 **44%**。
- 证据边界：观察性自报，无葡萄糖等生理测量；高解释方差不能解读为“饥饿单独造成了 56% 的易怒”。未测实际攻击行为，不能直接推出角色应更具攻击性。

### 结论 2：生理／需求状态接入对话 agent 已有工程，但效果证据薄弱

**[7] Wang, Z., Chiu, Y. Y., & Chiu, Y. C. (2023). Humanoid Agents: Platform for Simulating Human-like Generative Agents. arXiv:2310.05418；EMNLP 2023 System Demonstrations。** DOI：<https://doi.org/10.48550/arXiv.2310.05418>；代码：<https://github.com/HumanoidAgents/HumanoidAgents>
- 样本量：无大规模人体用户实验；评估含 **3 名**志愿标注者、一个模拟日、**144 项**活动、**30 对**用户／智能体对话标注。
- 方法：ChatGPT-3.5 驱动的生成式 agent；把饱腹、娱乐、健康、社交、能量五种需求（0–10）以及情绪、关系亲密度注入活动计划和对话生成；需求通过离散增减更新。
- 可核验规则：需求初始多为 5、能量为 10；≤3 视为未满足；完成相应活动后对应需求 +1；五种需求在 5 小时内的期望降幅分别为饱腹 −1、健康 −1、社交 −4、娱乐 −4、能量 −5。情绪有 7 类但无强度梯度；亲密度为 0–30，对话后按是否愉快 ±1；对话最多 **10 轮**。
- 评估：系统预测与 3 人多数票的 micro-F1 为饱腹 .972、社交 .743、娱乐 .660、健康 .694、能量 .861、情绪 .840、亲密度 .900。把某需求设为 0 后，模拟日用于满足该需求的活动时间变化为健康 **+156%**、能量 **+56%**、饱腹 **+35%**、社交 **+12%**、娱乐 **−9%**。
- 证据边界：3 名标注者不是用户研究；活动时间是模拟时间，不是真人效果。健康需求被系统判定为受影响的活动占 **34%**，人工标注仅 **4.9%**，说明规则会过度触发。

**[8] Ameli, M., Bhuvaneshwara, C., Wessler, J., et al. (2025). CO-PARLEY: A Co-Regulative Socially Interactive Agent for Emotion Regulation Support. *IVA '25*, Article 54, 1–3.** DOI：<https://doi.org/10.1145/3717511.3749293>
- 样本量：无；3 页系统 demo，作者明确把用户研究列为 future work。
- 方法：移动 WebGL 社交 agent + ASR/NLU + Social Signal Interpretation（SSJ）+ Visual SceneMaker；可接 Polar Band H10 等设备取得用户心率／HRV。
- 可核验内容：把 SSJ 解读的用户心跳实时可视化为 agent 心跳，并用阻尼函数抑制噪声、突变和丢包；用平静、稳定心率鼓励用户对齐；SSJ 到行为执行延迟 **25–50 ms**。
- 证据边界：这是“用户生理→agent 表现”的闭环，不是“agent 自身模拟生理→对话”；论文没有疗效或共情效果数据。

**[9] Provoost, S., Lau, H. M., Ruwaard, J., & Riper, H. (2017). Embodied Conversational Agents in Clinical Psychology: A Scoping Review. *Journal of Medical Internet Research, 19*(5), e151.** DOI：<https://doi.org/10.2196/jmir.6553>；全文：<https://pmc.ncbi.nlm.nih.gov/articles/PMC5442350/>
- 样本量：范围综述纳入 **54 篇出版物、49 项研究**；26 项聚焦自闭症，23 项用于社交技能训练。
- 方法：检索心理学、计算机科学与交叉数据库，映射应用、交互方式、方法与结局。
- 可核验内容：**43 项**仍处开发／试点阶段，少数进行临床效果的对照研究；结论是临床应用证据稀缺。
- 证据边界：综述对象是临床具身对话 agent，不等同于陪伴机器人；不能用“具身”反推已有“模拟内脏生理”的疗效证据。

### 结论 3：身体感觉语言可计算识别，但自然表达仍缺直接证据

**[10] Zhuang, Y., Jiang, T., & Riloff, E. (2024). My Heart Skipped a Beat! Recognizing Expressions of Embodied Emotion in Natural Language. *NAACL 2024 (Long Papers)*, 3525–3537.** DOI：<https://doi.org/10.18653/v1/2024.naacl-long.193>
- 样本量：语料含 **7,300 个**身体部位提及，并有人工“具身情绪／中性”标注；页面摘要未报告标注者人数，故不补写。
- 方法：以身体部位提及为目标的二分类；另用情绪方式表达抽取和语言模型 prompt 获取弱标签。
- 可核验内容：同一身体词不必然表达情绪，例如“I often felt my heart racing during pregnancy”与“Frank breathed heavily ... after finishing a 100m sprint”在文中作为区分说明；弱标签数据可在无 gold data 时训练模型，也可与 gold data 结合改善性能。
- 证据边界：这是识别任务，不是生成任务；不能证明某种固定说法在陪伴对话中最自然。

**[11] Wu, S., Wahle, J. P., & Mohammad, S. M. (2025). The Language of Interoception: Examining Embodiment and Emotion Through a Corpus of Body Part Mentions. *Findings of EMNLP 2025*, 23375–23399.** DOI：<https://doi.org/10.18653/v1/2025.findings-emnlp.1269>
- 样本量：语料规模，不是人体实验样本。Spinn3r 英语博客 **80,379 条**，其中含身体部位提及 **8,371 条**；TUSC city 推文 **104,575,991 条**，其中含身体部位提及 **6,710,660 条**；TUSC country 推文 **3,181,879 条**，其中含身体部位提及 **231,577 条**。另有众包情绪标注子集。
- 方法：词典与规则抽取身体部位提及（BPM），词—情绪联想词典、人工标注、按时间与地域比较。
- 可核验内容：摘要报告约 **5%–10%** 的个人叙事／推文含 BPM；含 BPM 的文本通常情绪色彩更强，即使该身体词并未明确描述情绪的身体反应；不同身体部位与不同情绪相关。
- 证据边界：英语社交媒体，非中文对话；相关不等于因果，且不能把语料比例直接当陪伴聊天的目标表达频率。

**[12] Winters, R. M., Walker, B. N., & Leslie, G. (2021). Can You Hear My Heartbeat?: Hearing an Expressive Biosignal Elicits Empathy. *CHI '21*, 1–11.** DOI：<https://doi.org/10.1145/3411764.3445545>
- 样本量：**27 人**。
- 方法：实验室被试内实验；在不同心跳声音条件下完成情绪识别任务，测量情绪视角和“感到对方所感”的自评。
- 可核验内容：听见心跳改变参与者的情绪视角，并提高其报告的感受他人情绪的能力。
- 证据边界：没有报告长期关系效果，也不等于“agent 说自己心跳快”同样有效；声音、触觉或可视化通道不可互相替代。

### 结论 4：身体参与情绪，但强具身命题不成立

**[13] Coles, N. A., March, D. S., Marmolejo-Ramos, F., et al.; Many Smiles Collaboration (2022). A multi-lab test of the facial feedback hypothesis. *Nature Human Behaviour, 6*, 1731–1742.** DOI：<https://doi.org/10.1038/s41562-022-01458-9>
- 样本量：**3,878 人，19 个国家**。
- 方法：预注册、多中心对抗性协作；比较面部模仿、自愿面部动作与笔含嘴的非侵入操纵，结局为自报快乐。
- 可核验内容：面部模仿与自愿面部动作能增强和引发快乐感；笔含嘴条件证据较弱。开放数据：<https://osf.io/ac3t2/>。
- 证据边界：只涉及快乐和特定操纵，不能推出所有情绪都可由表情产生。

**[14] Coles, N. A., Larsen, J. T., & Lench, H. C. (2019). A Meta-Analysis of the Facial Feedback Literature: Effects of Facial Feedback on Emotional Experience Are Small and Variable. *Psychological Bulletin, 145*(6), 610–651.** DOI：<https://doi.org/10.1037/bul0000194>
- 样本量：**138 项研究、286 个效应量**；论文摘要没有合计受试者总数，本文不估算。
- 方法：随机效应元回归，使用稳健方差估计；考察 12 个潜在调节变量与发表偏倚。
- 可核验内容：总体效应显著但小；情感体验判断与对刺激的情感判断应分开；情感判断类研究有发表偏倚证据，情绪体验类结果未显示同类发表偏倚。
- 证据边界：早期预印本曾报告 *d* = .20 与约 70% 异质性，正式出版摘要表述为“小且可变”；本文以正式版摘要为准，不把预印本数字当最终定论。

**[15] Palser, E. R., Galvez-Pol, A., Palmer, C. E., Hannah, R., Fotopoulou, A., Pellicano, E., & Kilner, J. M. (2021). Reduced differentiation of emotion-associated bodily sensations in autism. *Autism, 25*(5).** DOI：<https://doi.org/10.1177/1362361320987950>
- 样本量：**100 名儿童／青少年**；自闭症 45、无自闭症史 55。
- 方法：涂色身体地图表达 7 种情绪；心率计数任务测客观内感受；儿童版身体知觉问卷测主观体验。
- 可核验内容：自闭症组情绪身体地图的分化更低，但这种分化与客观或主观内感受测量均无关联。
- 证据边界：儿童样本与临床群体；不能将“身体地图不同”直接解释成“没有情绪”。

**[16] Kleckner, I. R., Zhang, J., Touroutoglou, A., et al. (2017). Evidence for a large-scale brain system supporting allostasis and interoception in humans. *Nature Human Behaviour, 1*, Article 0069.** DOI：<https://doi.org/10.1038/s41562-017-0069>
- 样本量：三个人体样本分别为 fMRI **280 人**、fMRI **270 人**、行为验证 **41 人**；未合并为去重总人数。
- 方法：猕猴 tract tracing 证据 + 两组人静息态 fMRI + 独立行为样本；以 8 个种子区评估全脑稳态—内感受系统，并用自主波动相关内感受指标验证。
- 可核验内容：支持由共享枢纽连接的分布式稳态—内感受网络，而非单一“情绪中枢”；系统枢纽间连接与较好的内感受能力指标相关。
- 证据边界：原始人体神经影像研究，不是元分析；连接强度与行为指标相关不能证明角色系统需要复刻该脑网络。

**[21] 张静, 陈巍 (2021). 对话心智与身体：具身认知的内感受研究转向. *心理科学, 44*(1), 30–36.** DOI：<https://doi.org/10.16719/j.cnki.1671-6981.20210105>；机构库记录：<http://usx.irtree.com/articles/article_detail.aspx?id=353a51bad68146d4a70f55ad6159f1be>
- 样本量：无；中文理论综述。
- 方法：梳理具身认知的可重复性危机，以及内感受与身体表征、具身情绪、社会认知的证据。
- 可核验内容：作者指出“身体通过何种渠道影响心智”尚未解决，主张内感受可能是身体加工与高级认知之间的调节通道。
- 证据边界：中文综述提供问题框架，不增加独立的人体实验证据。

**[22] 梁宇璇, 李春波 (2022). 基于心跳知觉的内感知研究进展. *上海交通大学学报（医学版）, 42*(5), 660–666.** DOI：<https://doi.org/10.3969/j.issn.1674-8115.2022.05.015>
- 样本量：无；中文综述。
- 方法：围绕心跳知觉，综述准确性、敏感性、意识三维度及 EEG/fMRI 等研究技术。
- 可核验内容：内感知与情绪体验、精神障碍及岛叶等脑区的关系；同时提示心跳追踪任务会混入对心率的常识推测。
- 证据边界：综述中的“高度相关”不能替代对具体元分析效应量与测量局限的核对。

### 结论 5：准确性、敏感性、解释与情绪必须分开建模

**[17] Adams, K. L., Edwards, A., Peart, C., Ellett, L., Mendes, I., Bird, G., & Murphy, J. (2022). The association between anxiety and cardiac interoceptive accuracy: A systematic review and meta-analysis. *Neuroscience & Biobehavioral Reviews, 140*, 104754.** DOI：<https://doi.org/10.1016/j.neubiorev.2022.104754>
- 样本量：**55 项研究**；预注册系统综述／元分析；未合计受试者数。
- 方法：检索 PubMed（**2020-11-09**），合并心跳计数与心跳辨别任务和状态／特质焦虑的关系，并检验年龄、性别、临床诊断、量表与设计等调节因素。
- 可核验内容：未发现焦虑与心脏内感受准确性存在关联；所考察调节因素均未改变该结果。
- 证据边界：不是“焦虑与身体无关”，而是客观心跳感知准确性不是焦虑的稳定代理。

**[18] Clemente, R., Murphy, A., & Murphy, J. (2024). The relationship between self-reported interoception and anxiety: A systematic review and meta-analysis. *Neuroscience & Biobehavioral Reviews, 167*, 105923.** DOI：<https://doi.org/10.1016/j.neubiorev.2024.105923>
- 样本量：**71 项研究、12 种测量、20 个子量表**。
- 方法：系统综述／元分析，聚焦自报内感受与焦虑。
- 可核验内容：焦虑与对身体信号的负性评价、频率、敏感性，以及负性注意和描述困难相关；但与“利用身体信号来识别情绪”无关联。
- 证据边界：作者指出焦虑与内感受问卷题目重叠、量表不特异、个体解释差异等混淆；不能作因果结论。

**[19] Parrinello, N., Napieralski, J., Gerlach, A. L., & Pohl, A. (2022). Embodied feelings—A meta-analysis on the relation of emotion intensity perception and interoceptive accuracy. *Physiology & Behavior, 254*, 113904.** DOI：<https://doi.org/10.1016/j.physbeh.2022.113904>
- 样本量：筛选 **4,036 项**研究，纳入 **30 项**可量化研究；未报告合计受试者数。
- 方法：元分析内感受准确性与情绪强度感知的关系，只纳入普通成人样本，排除精神／神经系统疾病样本。
- 可核验内容：实验诱发情绪时相关显著（**k = 22，r = .15**）；IAPS 图片（**k = 9，r = .33**）和面部表情（**k = 3，r = .24**）条件下显著；无情绪诱发时（**k = 19，r = −.007**）不显著。存在相当程度偏倚与操作化问题。
- 证据边界：相关总体小且依赖情绪诱发方式，不能设定“心跳准确度越高，情绪越强”的通用公式。

**[20] Bornemann, B., & Singer, T. (2017). Taking time to feel our body: Steady increases in heartbeat perception accuracy and decreases in alexithymia over 9 months of contemplative mental training. *Psychophysiology, 54*(3), 469–482.** DOI：<https://doi.org/10.1111/psyp.12790>
- 样本量：两个匹配训练队列 **n = 77、n = 79**；另一队列 **n = 78**仅接受 3 个月 Affect 模块；再测对照组 **n = 84**不训练。筛选时排除 TAS > 60 者。
- 方法：ReSource Project，三个各 3 个月的训练模块；每模块前后用心跳追踪任务测 HBPa，以多伦多述情障碍量表（TAS）测情绪觉察。
- 可核验内容：训练 6 个月后 HBPa 效应 **d = .173**，9 个月后 **d = .273**；HBPa 变化可预测情绪觉察变化。
- 证据边界：效应需要长期训练才达到有意义幅度；不是几轮对话或一次系统切换就能复制的效果。

## 三、对我们项目的可借鉴点

以下仅是设计候选，不是已经批准的改动；任何会改变林梦瑶说话、行为或记忆的实现，按项目规则先征求用户同意。

1. **把“身体状态”和“对身体状态的推断”分成两层。**
   - 第一层保存可审计的模拟变量：饥饿、能量、睡眠压力、心率、呼吸、疼痛／不适、最近活动、最近一餐与睡眠记录。
   - 第二层保存推断结果：当前感受到什么、证据强度、情境解释、置信度、未解释的预测误差。可借用 [1–4] 的循环：`期望状态 → 观测/模拟信号 → 预测误差 → 更新感受 → 选择调节动作 → 身体状态改变`。
   - 不要让 LLM 直接篡改生理数值；LLM 只接收结构化状态并生成语言，调节动作由确定性规则执行后回写状态。

2. **先实现可回放的离散事件模型，不急于拟合连续生物方程。**
   - 可参考 [7] 的五个需求、0–10 刻度、活动后 +1、随时间衰减；但其触发阈值和速率必须由我们自己的事件日志校准，不能照搬。
   - 每个事件记录原因：`18:10 结束长对话 → 社交需求 +1`；`23:40 仍未休息 → 能量继续下降`。这样“她为什么说累”可解释、可回归测试。
   - 饥饿不要只由时间决定：把“吃过没有”作为事件，而不是每过固定小时数自动喊饿。

3. **用“状态—情境—行动倾向”生成说法，不用“状态→台词”字典。**
   - 给生成器的约束应是：当前身体证据、最近发生的事、对话对象、是否正在忙、可说／不可说内容、表达强度上限。
   - 可自然表达的例子（仅示设计方向，不是已批准的人设台词）：轻度饥饿时带话题而非播报：“刚才路过那家店，突然有点想吃热的。”；高疲劳时先改变回应长度和节奏，再在合适话题中带出：“我今天脑子有点慢，你再说一遍好不好？”
   - 同一状态在不同情境下可不说：用户正在倾诉时不抢焦点；正在专注时不反复报身体指标；只有状态越过阈值、与当前话题相关或被问及时才表达。
   - 设置冷却时间和“身体话题预算”，避免每轮都提饿、累、心跳。语料 [10–11] 支持身体词有情绪信息，但没有给出安全频率，必须靠我们自己盲评。

4. **心率不要直接绑定“紧张／喜欢／焦虑”。**
   - 由活动、对话情绪、咖啡因事件、睡眠等共同驱动心率；解释时考虑情境。相同心率在跑步后与等待回复时含义不同，这是 [1–6] 的核心约束。
   - 为每个推断保存不确定度；低证据时用“可能”“说不好”或不表达，不输出医学式判断。
   - 不把心率做成用户可感知的持续通知；[12] 的心跳共情证据来自声音操纵，不等于文字中反复写“心跳加速”会有效。

5. **把身体状态主要接到“怎样回应”，其次才是“说什么”。**
   - 高疲劳：缩短长度、减少复杂计划、提高请求澄清概率；高饥饿：提高食物话题显著性，但不自动改变对用户的态度。
   - 让状态影响话题选择、回复节奏、主动开口概率和活动计划；这些比直接插入“我饿了”更不易机械，也更接近 [7] 已验证的原型结构。
   - 保留用户边界：不能因角色“累”而惩罚用户、拒答必要帮助或制造内疚。

6. **建立合成状态回放集和盲评，不用真实角色资料。**
   - 最小回放矩阵：轻／中／重饥饿 × 轻／中／重疲劳 × 中性／愉快／压力情境 × 用户是否主动关心身体。每个组合固定最近事件和身体证据。
   - 对照条件：同一段对话分别开启和关闭身体状态；随机化呈现，让评审判断自然度、机械感、情绪可理解度、人设一致性、是否过度索取关心。
   - 主指标建议：同一状态下 10 轮内身体话题次数、无触发却主动播报身体指标的比例、状态与话语矛盾率、盲评自然度；辅助指标：用户是否误解为真实生理疾病、是否产生照顾压力。
   - 研究 [5–6, 13–20] 说明效应可能小且依赖情境，因此先做小规模可用性／表达盲评，再决定是否扩大；不要预设“加了身体就更拟人”的结论。

7. **若要研究“身体反馈参与情绪”，应优先做交互操纵，而不是继续堆理论。**
   - 可做 2×2：相同角色与对话内容 × 有／无动态状态线索 × 文字／语音，分别测自然度、共情、机械感和信任。
   - 预注册主结局与排除标准；把“觉得更像人”和“真的更喜欢”分开。现有证据 [13–16] 不足以证明强具身叙事，项目不能把生理模拟宣传为情绪意识或疗效证据。

## 四、争议与反面证据

1. **“身体状态决定情绪”与“情绪是情境化的推断”之争。**
   - 强身体叙事把生理变化当作情绪体验的必要构成部分；预测加工模型 [1–4] 则要求身体信号、先验、情境共同决定解释。
   - Swami 等 [6] 支持日常饥饿与愤怒／易怒／低愉悦相关，但其观察性设计无法区分葡萄糖机制、情境解释或共同原因。这既反驳“身体完全无关”，也不支持“饿就必然生气”。

2. **内感受准确性是否等于情绪能力？结论并不一致。**
   - [19] 在实验诱发情绪时发现小相关（*r* = .15），但无诱发时相关为 −.007；[5] 中 bvFTD 的客观准确性受损，其他患者组却未必。
   - 更关键的是，焦虑与客观心脏准确性无稳定关联 [17]，却与负性注意、负性评价和敏感性相关 [18]。这不是简单“互相矛盾”，而是测量的是不同内感受维度。

3. **面部反馈是否真实、能否复现？**
   - 2019 元分析 [14] 支持小效应，2022 年 3,878 人、19 国研究 [13] 在模仿和自愿动作条件下支持快乐效应，但笔含嘴条件结论较弱。
   - 因此“身体动作能影响感受”有条件地成立；“做一个表情就能制造对应情绪”不成立；也不能把快乐证据推广到全部情绪。

4. **身体地图是否就是情绪本身？**
   - 自闭症儿童／青少年 [15] 的情绪身体地图分化较低，却未伴随客观／主观内感受差异。这说明“感觉地图不同”不等于“内感受坏了”或“没有情绪”。
   -  distributed brain evidence [16] 支持多网络参与，但无法推出每个角色都必须有心脏、面部或脑岛式模块才能表现出可信状态。

5. **“具身对话 agent 很多”是否等于“生理驱动对话有效”？**
   - Humanoid Agents [7] 的 3 人标注评估证明系统能分类需求和活动，但不证明真人觉得对话更自然；其健康需求过预测（34% vs 4.9%）也显示规则可能帮倒忙。
   - CO-PARLEY [8] 是尚未评估的 demo；范围综述 [9] 中 43/49 项仍处开发／试点。因此目前不能宣称模拟生理已改善长期陪伴、信任或症状。

6. **中文综述与当前量化证据之间的张力。**
   - 中文综述 [22] 用“高度相关”概括内感知与情绪体验强度；更近的元分析 [19] 显示总体相关小（*r* = .15）、依赖诱发条件且存在偏倚。设计上应采信更细的量化结果，同时保留综述提出的测量维度。

## 五、没查到的

1. **没有找到直接研究“agent 自述饥饿、疲劳、心跳”对中文陪伴对话自然度、信任或长期关系影响的对照实验。** [10–11] 是英语语料识别，[12] 是听见他人心跳，不是角色自我表达。
2. **没有找到“模拟生理状态→对话策略→真人情绪／关系结局”的完整纵向随机对照研究。** [7–9] 分别停在原型、demo 或临床具身 agent 范围综述。
3. **没有找到可用于中文陪伴机器人的饥饿／疲劳／心跳自然表达频率、句长、强度或冷却时间的实证语料统计。** 本报告不提供拍脑袋的“最佳频率”。
4. **没有找到对“agent 有身体状态”与“agent 只是声称有身体状态”之间差异的充分研究。** 现有工作很难分离状态模拟、文字线索和用户拟人化预期各自贡献。
5. **没有找到可直接迁移到角色工程的、经过人体验证的生理参数到主观感受的通用映射。** [3–4] 是仿真，[5–6, 17–20] 是群体层面的心理生理证据，不能直接当角色参数表。
6. **没有查到疲劳自我表达的中文对话语料研究，也没有查到心跳表达在长期纯文本陪伴中的效果研究。** 疲劳相关 LLM 对话研究多关注缓解用户驾驶疲劳，不回答本项目的“agent 自己怎样自然说累”。
7. **部分论文网页未公开完整数值。** 例如 Coles 等 (2022) [13] 页面未给可提取的效应量，Wu 等 (2025) [11] 页面未给众包标注者人数；本文只写已核实数字，不补猜。

## 参考文献

1. Seth, A. K. (2013). Interoceptive inference, emotion, and the embodied self. *Trends in Cognitive Sciences, 17*(11), 565–573. <https://doi.org/10.1016/j.tics.2013.09.007>
2. Barrett, L. F., & Simmons, W. K. (2015). Interoceptive predictions in the brain. *Nature Reviews Neuroscience, 16*, 419–429. <https://doi.org/10.1038/nrn3950>
3. Allen, M., Levy, A., Parr, T., & Friston, K. J. (2022). In the Body's Eye: The computational anatomy of interoceptive inference. *PLoS Computational Biology, 18*(9), e1010490. <https://doi.org/10.1371/journal.pcbi.1010490>
4. Tschantz, A., Barca, L., Maisto, D., Buckley, C. L., Seth, A. K., & Pezzulo, G. (2022). Simulating homeostatic, allostatic and goal-directed forms of interoceptive control using active inference. *Biological Psychology, 169*, 108266. <https://doi.org/10.1016/j.biopsycho.2022.108266>
5. Salamone, P. C., Legaz, A., Sedeño, L., et al. (2021). Interoception Primes Emotional Processing: Multimodal Evidence from Neurodegeneration. *Journal of Neuroscience, 41*(15). <https://doi.org/10.1523/JNEUROSCI.2578-20.2021>
6. Swami, V., Hochstöger, S., Kargl, E., & Stieger, S. (2022). Hangry in the field: An experience sampling study on the impact of hunger on anger, irritability, and affect. *PLoS ONE, 17*(7), e0269629. <https://doi.org/10.1371/journal.pone.0269629>
7. Wang, Z., Chiu, Y. Y., & Chiu, Y. C. (2023). Humanoid Agents: Platform for Simulating Human-like Generative Agents. arXiv:2310.05418. <https://doi.org/10.48550/arXiv.2310.05418>
8. Ameli, M., Bhuvaneshwara, C., Wessler, J., et al. (2025). CO-PARLEY: A Co-Regulative Socially Interactive Agent for Emotion Regulation Support. *IVA '25*, Article 54, 1–3. <https://doi.org/10.1145/3717511.3749293>
9. Provoost, S., Lau, H. M., Ruwaard, J., & Riper, H. (2017). Embodied Conversational Agents in Clinical Psychology: A Scoping Review. *Journal of Medical Internet Research, 19*(5), e151. <https://doi.org/10.2196/jmir.6553>
10. Zhuang, Y., Jiang, T., & Riloff, E. (2024). My Heart Skipped a Beat! Recognizing Expressions of Embodied Emotion in Natural Language. *NAACL 2024 (Long Papers)*, 3525–3537. <https://doi.org/10.18653/v1/2024.naacl-long.193>
11. Wu, S., Wahle, J. P., & Mohammad, S. M. (2025). The Language of Interoception: Examining Embodiment and Emotion Through a Corpus of Body Part Mentions. *Findings of EMNLP 2025*, 23375–23399. <https://doi.org/10.18653/v1/2025.findings-emnlp.1269>
12. Winters, R. M., Walker, B. N., & Leslie, G. (2021). Can You Hear My Heartbeat?: Hearing an Expressive Biosignal Elicits Empathy. *CHI '21*, 1–11. <https://doi.org/10.1145/3411764.3445545>
13. Coles, N. A., March, D. S., Marmolejo-Ramos, F., et al.; Many Smiles Collaboration. (2022). A multi-lab test of the facial feedback hypothesis. *Nature Human Behaviour, 6*, 1731–1742. <https://doi.org/10.1038/s41562-022-01458-9>
14. Coles, N. A., Larsen, J. T., & Lench, H. C. (2019). A Meta-Analysis of the Facial Feedback Literature: Effects of Facial Feedback on Emotional Experience Are Small and Variable. *Psychological Bulletin, 145*(6), 610–651. <https://doi.org/10.1037/bul0000194>
15. Palser, E. R., Galvez-Pol, A., Palmer, C. E., Hannah, R., Fotopoulou, A., Pellicano, E., & Kilner, J. M. (2021). Reduced differentiation of emotion-associated bodily sensations in autism. *Autism, 25*(5). <https://doi.org/10.1177/1362361320987950>
16. Kleckner, I. R., Zhang, J., Touroutoglou, A., et al. (2017). Evidence for a large-scale brain system supporting allostasis and interoception in humans. *Nature Human Behaviour, 1*, Article 0069. <https://doi.org/10.1038/s41562-017-0069>
17. Adams, K. L., Edwards, A., Peart, C., Ellett, L., Mendes, I., Bird, G., & Murphy, J. (2022). The association between anxiety and cardiac interoceptive accuracy: A systematic review and meta-analysis. *Neuroscience & Biobehavioral Reviews, 140*, 104754. <https://doi.org/10.1016/j.neubiorev.2022.104754>
18. Clemente, R., Murphy, A., & Murphy, J. (2024). The relationship between self-reported interoception and anxiety: A systematic review and meta-analysis. *Neuroscience & Biobehavioral Reviews, 167*, 105923. <https://doi.org/10.1016/j.neubiorev.2024.105923>
19. Parrinello, N., Napieralski, J., Gerlach, A. L., & Pohl, A. (2022). Embodied feelings—A meta-analysis on the relation of emotion intensity perception and interoceptive accuracy. *Physiology & Behavior, 254*, 113904. <https://doi.org/10.1016/j.physbeh.2022.113904>
20. Bornemann, B., & Singer, T. (2017). Taking time to feel our body: Steady increases in heartbeat perception accuracy and decreases in alexithymia over 9 months of contemplative mental training. *Psychophysiology, 54*(3), 469–482. <https://doi.org/10.1111/psyp.12790>
21. 张静, 陈巍. (2021). 对话心智与身体：具身认知的内感受研究转向. *心理科学, 44*(1), 30–36. <https://doi.org/10.16719/j.cnki.1671-6981.20210105>
22. 梁宇璇, 李春波. (2022). 基于心跳知觉的内感知研究进展. *上海交通大学学报（医学版）, 42*(5), 660–666. <https://doi.org/10.3969/j.issn.1674-8115.2022.05.015>
