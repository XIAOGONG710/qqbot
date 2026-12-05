# 2026-12-06 外观类读数的现实数据源查证

> 本文件只查「六项外观读数有没有人体实测的公开数据」，不改代码、不改任何已存在文件，不含建模建议。
> 取证口径：只列能点开验的 DOI / PMID / 稳定 URL；数值按原文原样摘，不换算单位。同一结论有两个独立来源的列出两个，只有一个的明说「只有一篇」。

---

### 晨起眼周浮肿

- **数据：**
  - Tsukahara K, et al. *Dermal fluid translocation is an important determinant of the diurnal variation in human skin thickness.* Br J Dermatol. 2001;145(4):590–596. DOI 10.1046/j.1365-2133.2001.04430.x；PMID 11703285（https://pubmed.ncbi.nlm.nih.gov/11703285/）。n=20 男 + 20 女，平均 30 岁；B 型高频超声 + Cutometer SEM 575；测额部、眼角、颊部等。原文：从早到下午，面部三处（含眼角）皮肤厚度**显著下降**、回声强度**显著升高**；摘要未给毫米差值。
  - Tsukahara K, et al. *A study of diurnal variation in wrinkles on the human face.* Arch Dermatol Res. 2004;296(4):169–174. DOI 10.1007/s00403-004-0500-5；PMID 15322833。n=38（平均 34 岁）；硅胶复制品 + 皮肤厚度/弹性；08:30–10:00 与 15:30–17:00 对比。原文：下午皱纹显著加深，早晨面部更厚，作者归因于睡眠期间液体滞留。
  - Diridollou S, et al. *Characterisation of gravity-induced facial skin oedema using biophysical measurement techniques.* Skin Res Technol. 2000;6(3):118–127. PMID 11428954（https://pubmed.ncbi.nlm.nih.gov/11428954/）。n=4；前额；−10° 头低位卧床前、卧床后 1 h / 10 h / 24 h；高分辨率 B 超 + Cutometer。原文：真皮厚度进行性增加、回声强度下降、刚度与弹性下降。
  - Hyer JN, et al. *Validating three-dimensional imaging for volumetric assessment of periorbital soft tissue.* Orbit. 2021;40(1):9–17. DOI 10.1080/01676830.2020.1711780；PMID 31931650。n=58，VECTRA M3，两次成像。原文：无真实变化时的复测容积漂移 **0.11 ± 0.13 mL**，观察者间 ICC 最高 0.63。这是眶周容积测量的误差底数，不是晨起生理波动。
  - Tamura A, et al. *Effects of egg white hydrolysate on facial swelling.* J Food Bioact. 2026;35:81–89. DOI 10.26599/JFB.2026.95035458（https://www.sciopen.com/local/article_pdf/10.26599/JFB.2026.95035458.pdf）。n=76 入组 / 61 分析；随机双盲安慰剂对照交叉；纯主观 VAS，主要终点在**起床后 60 分钟内**完成；原文：晨间 VAS 54.8 ± 2.6 vs 58.8 ± 2.6（P=0.037）。
- **同人同日：** Tsukahara 2001/2004 为同人早晚两点；Diridollou 2000 为同人卧床前后多点；均非「醒后 0/30/60/120 min」。
- **交叉验证：** 晨起面部（含眼角）厚度/皱纹高于下午的方向有 Tsukahara 2001 与 Tsukahara 2004 两篇（同一课题组，同一方法体系）；液体转移方向另有 Diridollou 2001（PMID 11516633，n=8，−6° 卧床 7 天，20 MHz B 超，前额真皮+皮下增厚、胫部变薄）支持。眶周容积误差底数 0.11 ± 0.13 mL **只有一篇**（Hyer 2021）。
- **时间序列：** 无醒后 0/30/60/120 min 序列。现有的是早晚两点（Tsukahara 系列）、卧床后 1 h/10 h/24 h（Diridollou 2000）、起床后 60 min 内单点 VAS（Tamura 2026）。
- **能定：** 量级（晨起面部厚度确有可测升高、眶周容积测量底数 0.11 ± 0.13 mL、主观浮肿 VAS 约 55–59）；时间常数不能定。
- **缺口：** 醒来后 0/30/60/120 min 的眶周客观容积或厚度序列；睡眠时长 → 晨起峰值的实测剂量–反应。上述研究均未同时满足「眶周部位 + 健康人晨起 + 0/30/60/120 min + 客观测量」。

---

### 压痕

- **数据：**
  - Dikstein S, Hartzshtark A, Bercovici B. *The dependence of low pressure indentation, slackness and surface pH on age in forehead skin of women.* J Soc Cosmet Chem. 1984;35:221–228（https://library.scconline.org/v035n04/38，无 DOI）。女性 20–70 岁；低压压痕计，接触板 0.2 cm²，起始 1 g/cm² 阶跃至 10 g/cm²，压 10 s、卸载后记录 10 s；原文：卸载后 6 s 的弹性恢复率 **80.5%（20 岁）→ 65.5%（70 岁）**；压痕深度 0.043 → 0.054 cm。
  - Doubal S, Klemera P. *Visco-elastic response of human skin and aging.* DOI 10.1007/s11357-002-0009-9；PMCID PMC3455245（https://pmc.ncbi.nlm.nih.gov/articles/PMC3455245/）。n=15 男 + 17 女，20–58 岁；阶跃压力下的瞬态形变。原文：瞬态响应为两个指数之和，「快」分量时间常数约 **10 ms**，「慢」分量 **0.1–1 s**，两者都随年龄增大。
  - Beatty M, et al. *Viscoelastic Properties of Human Facial Skin.* Materials. 2023;16:2023. DOI 10.3390/ma16052023；PMCID PMC10004410。n=143，六个面部部位；吸杯法（BTC-2000），记录解除真空后 3 s 内的恢复形变。原文：每个面部位置「略多于 50%」的形变立即恢复；耳垂仅 27%；部位效应 P<0.0001。
  - Clancy / Leahy et al. *A new device for assessing changes in skin viscoelasticity using indentation and optical measurement.* DOI 10.1364/ecbo.2007.6629_51（https://research.universityofgalway.ie/en/publications/analysis-of-skin-recovery-from-mechanical-indentation-using-diffu-3）。机械线性压痕 + 侧向光 + CCD；原文：平均最大压痕深度约 **450 µm**，撤除后**前 30 s** 快速缩小，**3 min 后仍可见**；按双指数衰减；深度分辨率约 50 µm，与 OCT 相差 ±60 µm。部位非面部（用于水肿评估）。
  - 梁艳萍等.《改良水胶体敷料贴法减轻面部压力性损伤的应用效果》. 中国实用护理杂志. 2020;36(27):2129–2135（https://rs.yiigle.com/cmaid/1248260）。n=20 护士，佩戴 N95 持续随访 2 周；压痕消失时间按 **30–60 min / 61–120 min / >120 min** 分箱。原文：鼻部压疮等级升高与压痕消失时间正相关 **r=0.615，P=0.004**；>120 min 箱 2/8 发生等级升高，30–60 min 箱 0，61–120 min 箱 1/5（χ²=4.382、6.472，P<0.05）。
- **同人同日：** Dikstein 1984 和 Doubal 2002 均为同人加载/卸载重复；梁 2020 为同人随访；Beatty 2023 为同人多部位。
- **交叉验证：** 「皮肤压痕恢复是多指数过程」有 Doubal 2002、Clancy 2007、Zyuryukina & Sinichkin 2019（DOI 10.1134/S0030400X19090297，前臂漫反射，血流约 30 s 恢复，水/反射率约 10 s + 数分钟）三篇，但部位与观测量不同。**面部压痕恢复时间的分布只有梁 2020 一篇**（且有口罩压迫这一特定场景）。睡眠纹现象：Sarifakioğlu 2004（PMID 15370809）与 Anson 2016（PMID 27329660）均只描述现象，无数值、无恢复时间；Poljšak 2012（PMID 22506801，n=15，透明充气枕 + Podometer 成像）只记录形变，无恢复时间。
- **时间序列：** 有，但分属互不相接的尺度：毫秒级（Doubal 2002：10 ms + 0.1–1 s；Fujimura 等，Skin Res Technol. 2008;14(4)，n=98 日本女性，颊部 2–5 mm 凹陷在 10–15 ms 内形成、40–50 ms 恢复）、秒到分钟级（Clancy 2007：30 s / 3 min）、分钟级分箱（梁 2020：30–60 / 61–120 / >120 min）。
- **能定：** 时间常数（皮肤形变本身有实测双指数，量级从毫秒到 1 h；面部压痕有 30–60 min 模态与 >120 min 长尾的分箱分布）。但没有任何一份数据把同一面部部位从秒到小时连续追踪成一条曲线。
- **缺口：** 睡姿造成的面部压痕从秒到小时的连续深度–时间曲线（带样本量）；前臂/额头的小形变常数与口罩压痕的分箱时间都不能替代它。网上「枕头印持续 15–30 min / 1–2 h」的说法出自科普与医生问答，无文献出处，未采信。

---

### 眼神亮度

- **数据：** 没有研究测「眼神亮度」这个复合量；可点开验的是下列替代指标。
  - Loving RT, Kripke DF, Glazner LK. *Circadian rhythms in the human pupil and eyelid.* Am J Physiol. 1996;271(2 Pt 2):R320–R327. DOI 10.1152/ajpregu.1996.271.2.R320；PMID 8770129（https://pubmed.ncbi.nlm.nih.gov/8770129/）。n=12 男 + 12 女，18–29 岁（平均 21.6）；<100 lux 环境中每 30 min 测一次、持续 24 h。原文：resting 与 maximum 眼睑裂均有显著昼夜节律，峰值广泛分布，最多的部分落在 10:00–22:00；摘要未给毫米均值。
  - Čović A, et al. *The effect of palpebral fissure height in primary gaze position on tear film stability.* Acta Clin Croat. 2023;62(2). DOI 10.20471/acc.2023.62.02.05；PMID 38549607；PMCID PMC10969636。n=120（男女各 60），18–50 岁与 ≥51 岁两组；透明尺测眼睑裂高度 + 标准 TBUT。原文：年轻组眼睑裂显著高于年长组（P<0.001）；两组内眼睑裂与 TBUT 负相关（年轻 P<0.001，年长 P=0.009），合并后不相关（P=0.589）；摘要未给毫米值。
  - Ugradar S, et al. Aesthet Surg J. 2022. DOI 10.1093/asj/sjab400；PMID 34962512。n=29（58 眼），羟甲唑啉 0.1%；照片测 MRD1/MRD2 + ImageJ 测巩膜 CIELAB（12 个 ROI）。原文：MRD1 **2.3 ± 0.6 → 4.2 ± 0.9 mm**，MRD2 5.3 ± 0.9 → 5.7 ± 1.0 mm；巩膜变白 **ΔE\*ab = 9.7 ± 3.9**，57/58 眼达到 ΔE≥2。这是唯一同时给出眼睑开度与巩膜色度数值的研究。
  - Shen L, et al. Am J Ophthalmol. 2008. DOI 10.1016/j.ajo.2007.12.024；PMID 18291343。n=20（10 男 10 女，21.3 岁）；前段 OCT 24 h 测上下泪河高度，含睡前/醒后、睁眼后重复。原文：睡醒睁眼时泪河高度显著高于 22:00 基线（P<0.001），睁眼 10 min 后仍升高。
  - Singh S, et al. Front Med. 2022. DOI 10.3389/fmed.2022.894184；PMCID PMC9198354。n=237（474 眼），10–78 岁，Keratograph 5M。原文：泪河高度 **0.34 ± 0.07 mm（0.11–0.61 mm）**，NIBUT 10.95 ± 2.02 s。
  - Pena-Verdeal H, et al. Ophthalmic Physiol Opt / Clin Exp Optom. DOI 10.1111/cxo.12324；PMID 27012691。n=26，每天 09:30/12:30/15:30/18:30 四次。原文：TBUT 无昼夜变化。
  - Lira M, et al. Clin Exp Optom. 2011. DOI 10.1111/j.1444-0938.2011.00647.x；PMID 21883458。n=51，同日早/晚。原文：泪膜稳定性在傍晚显著下降（P<0.001）。
- **同人同日：** Loving 1996 每 30 min × 24 h；Shen 2008 含睡眠/觉醒转换的 24 h 重复；Pena-Verdeal 四次/日。
- **交叉验证：** 眼睑裂昼夜节律只有 Loving 1996 一篇。泪河高度睡后升高：Shen 2008（升高）与 Ma 等 2025（*Transl Vis Sci Technol*，article id 2810765，n=114，07:00–16:00 稳定，P>0.05）结论冲突——差异在是否覆盖睡眠/觉醒转换，两篇都列。TBUT 昼夜结论冲突：Pena-Verdeal（PMID 27012691，无变化）vs Lira 2011（傍晚下降）。眼睑裂绝对值跨研究差异大：Farkas（DOI 10.1097/01.prs.0000304608.33432.67，n=234 男+264 女，垂直睑裂 8.0 ± 1.0 / 8.2 ± 1.1 mm）与照片测量（Jayasankar，PMCID PMC3482776，11.06 ± 1.60 / 11.48 ± 1.82 mm）不可合并。
- **时间序列：** 有。眼睑裂：每 30 min × 24 h（Loving 1996）；泪河高度：24 h 含睡前/醒后及睁眼后 10 min（Shen 2008）；TBUT：四次/日（Pena-Verdeal）。巩膜 L\*a\*b\*：**无**昼夜时间序列。
- **能定：** 量级（睑裂毫米数、泪河毫米数、ΔE\*ab）与时间常数（眼睑裂有 24 h 节律，泪河有睁眼后 10 min 内的变化点）；但都不是「醒来后 0/30/60/120 min」的亮度序列。
- **缺口：** 作为复合量的「眼神亮度」人体实测（完全没有）；巩膜 L\*a\*b\* 的昼夜/醒后序列；把眼睑开度 × 反光 × 泪膜连成同一读数的标定。各研究因族群、年龄、仪器、测量方式不同，数值差 20–100%，不能跨研究比较。

---

### 皮肤滑爽度

- **数据：**
  - Zhu YH, et al. *Characterization of skin friction coefficient, and relationship to stratum corneum hydration in a normal Chinese population.* Skin Pharmacol Physiol. 2011;24(2):81–86. DOI 10.1159/000321993；PMID 21088455；PMCID PMC2997446。n=633（300 男 / 333 女，0.15–79 岁）；Frictiometer FR 770（Teflon 平头，2 cm²，0.7 N，255 rpm）+ Corneometer CM 825；手背、前额、外眦，16–20 °C、RH 44–47%，静息 >30 min。原文：女性外眦 P<0.001、手背 P<0.0001 正相关；男性前额 P<0.05、手背 P<0.0001 正相关；其余性别×部位组合不显著。摘要未给 r 值。
  - Elsner P, Wilhelm D, Maibach HI. Dermatologica. 1990;181(2):88–91. DOI 10.1159/000247892；PMID 2242791。n=44 健康女性；Teflon 探头动态摩擦系数 + 电容法。原文：外阴 **0.66 ± 0.03** vs 前臂 **0.48 ± 0.01**（mean ± SEM），P<0.001；多元回归显示外阴摩擦与电容显著相关（P<0.01），与年龄、体重、身高、TEWL 不相关。
  - Gerhardt LC, et al. *Influence of epidermal hydration on the friction of human skin against textiles.* J R Soc Interface. 2008;5(28):1317–1328. DOI 10.1098/rsif.2008.0034；PMID 18331977；PMCID PMC2607440。n=22（11 男 11 女）；前臂内侧与医院织物，力板；Corneometer + 吸杯法；等渗盐水浸泡 3 个循环（IP1–IP3）+ 自然干燥 2 min（DT）。原文：每个个体水合与摩擦高度线性相关 **R²>0.72（P<0.05）**；基线摩擦系数男 **0.41 ± 0.04**、女 **0.42 ± 0.03**，3 次浸泡后升至男 **0.56 ± 0.06**、女 **0.66 ± 0.11**；基线 Corneometer 男 **32.6 ± 4.4**、女 **29.9 ± 4.0**（a.u.，P=0.30）；浸泡后水合约 **+45%**，干燥 2 min 后水合从峰值回落 **70%（男）/ 59%（女）**；与完全湿织物接触时摩擦系数 > 干燥自然状态的 **2 倍**。
  - Nacht S, et al. J Soc Cosmet Chem. 1981;32:55–65（https://library.scconline.org/v032n02/5，无 DOI）。n=5，每人三重复；外涂水约 **2 mg/cm²**。原文：摩擦系数立即陡升，约 **10 min** 内回到基线；水效应仅持续 **10–15 min**；文中引 Highley 1977 观察到滴水后两个摩擦峰（约 10 min 后出现第二峰）。
  - Sakata Y, et al. Int J Cosmet Sci. 2022;44(1):20–29. DOI 10.1111/ics.12751；PMID 34767633。n=20，上臂；正弦运动摩擦系统 + Corneometer + Cutometer。原文：涂水后摩擦系数增加 **0.23 ± 0.01**，10 wt% 甘油水溶液增加 **0.17 ± 0.14**。
- **同人同日：** Gerhardt 2008、Nacht 1981、Sakata 2022 均为受试者内重复（干 → 湿 → 干）；Zhu 2011 与 Elsner 1990 是每人一次测量。
- **交叉验证：** 「角质层水合与摩擦系数正相关」有 Zhu 2011、Elsner 1990、Lodén 1992（DOI 10.1111/j.1365-2133.1992.tb07810.x；PMID 1536779；手背/前臂掌侧/下背，特应性组摩擦与电容均低于对照，大多数部位显著相关，摘要未给 r）、Gerhardt 2008 四个独立组。「水暴露后分钟级回落」有 Nacht 1981（n=5）与 Gerhardt 2008（n=22）。中文大连 414 人数据（https://rs.yiigle.com/cmaid/180164，与 Zhu 同组同仪器）给出 r 值：青壮年男性前额 **r=0.6342, P<0.0001**、外眦 **r=0.4501, P<0.001**、手背 **r=0.3627, P<0.01**；女性老年组前额 r=0.2797, P<0.05、外眦 r=0.486, P<0.001；英文 DOI/PMID 未核实。
- **时间序列：** 有。Gerhardt 2008：IP1/IP2/IP3 每段 2 min + DT 2 min，每人 ≥5 个时间点；Nacht 1981：涂水后约 10 min 回基线；手指浸泡研究（Tomlinson 等，https://www.researchgate.net/publication/226211351）约 30 s 达平台。
- **能定：** 量级（摩擦系数 0.41–0.66、电容 a.u. 约 30–33、涂水后 +0.23）与时间常数（分钟级回落：约 10–15 min；秒级平台：约 30 s）。
- **缺口：** 把「滑爽度」这一主观触感词与电容/摩擦系数配对标定的研究（完全没有）；「接触水 → 手部滑爽度」的实测换算与干湿端刻度。三种装置（C&K Frictiometer FR 770、自制滑动摩擦仪、Teflon 探头测力装置）的摩擦系数绝对值不可跨研究比较，可类比的只有相关方向与 R²。

---

### 局部泛红

- **数据：**
  - Wang 等. J Cosmet Dermatol. 2024. DOI 10.1111/jocd.16619；PMCID PMC11743282（https://pmc.ncbi.nlm.nih.gov/articles/PMC11743282/）。n=33 面部辣椒素阳性者 + 22 人对照；0.01% 辣椒素贴片贴于鼻唇沟；Colorimeter CL400 读 CIE a\* 与 TEWL，21 ± 1 °C、RH 50 ± 10%，适应 ≥30 min。时间序列：撕除贴片记为 T0′，随后 **10、20、30、40、50 min**（T1–T4）。原文：a\* 在 T1（10 min）达峰后单调回落；样品组 vs 安慰剂组 T1 改善 **4.92% vs −15.28%**，T4 **61.18% vs 44.48%**。报告的是变化率百分比，可访问正文未给绝对 a\* 均值 ± SD。
  - Li Q, Xu Y, et al. J Cosmet Dermatol. 2023. DOI 10.1111/jocd.16047；PMID 38059312。n=197 中国女性，19–36 岁，分 5 组；Mexameter 红斑指数 EI + a\* + TIVI；20–25 °C、RH 50–60%，静息 30 min。原文：CAT+ 组 Δa\* 高于 NC，L+C+ 组 ΔEI 高于 L−C−，CAT 评分与 EI、a\*、TIVI 正相关。只有刺激前/后两点 Δ，无中间分钟序列。
  - Boudreau 等. J Oral Facial Pain Headache. 2023;23(3)（https://files.jofph.com/files/article/20231227-824/pdf/jop_23_3_Boudreau_11.pdf）。口唇/舌辣椒素，激光多普勒血流（LDF），基线、5、15、30 min。原文：唇部 vehicle **1028.4 (74.9) → 1115.2 (91.8) → 1132.4 (93.0) → 1197.2 (121.2)**；capsaicin **855.0 (108.5) → 2016.0 (145.8) → 1943.6 (144.9) → 1963.1 (127.4)**；舌部 capsaicin 809.2 (74.4) → 1458.8 (79.7) → 1358.0 (76.0) → 1282.0 (107.7)。部位为口唇，非面颊。
  - Eun HC, Shin KS. Korean J Dermatol. 1989;27(1):17–22；WPRIM 27004（https://wprim.whocc.org.cn/admin/article/articleDetail?WPRIMID=27004&articleId=27004）。n=30 健康志愿者；前臂 10 mM 封闭 10 min；LDF 每 **5–10 min** 测一次、持续 **1 h**。原文：最大血流增幅 烟酸甲酯 100%、乙酯 98%、己酯 84%、烟酸 63%；达峰时间 己酯 **6.7 min**、乙酯 **10 min**、甲酯 **12.5 min**、烟酸 **20 min**；撕除后 1 h 仍显著低于峰值。
  - Metzler-Wilson K, et al. Clin Physiol Funct Imaging. 2012;32(5):361–366. DOI 10.1111/j.1475-097X.2012.01137.x；PMID 22856342。前额 n=22、面颊 n=22、前臂 n=22、手掌 n=13；局部加热 32→42 °C 约 5 min 并维持 40 min；LDF 以最大皮肤血管导度 CVC% 表示。原文：加热前 前臂 **10 ± 3**、面颊 **19 ± 3**、前额 **16 ± 1**、手掌 **65 ± 11**%CVC；初峰 前额 **85 ± 3**、面颊 **92 ± 2**、前臂 **91 ± 6**、手掌 **120 ± 8**%CVC。
  - Mills 等. *The safety of over-the-counter niacin. A randomized placebo-controlled trial [ISRCTN18054903].* DOI 10.1186/1472-6904-3-4；PMID 14614780；PMCID PMC280687（https://pmc.ncbi.nlm.nih.gov/articles/PMC280687/）。n=68（33 烟酸 / 35 安慰剂），口服 500 mg 即释烟酸，自报潮红；原文：平均起效 **18.2 min**（95% CI 12.7–23.6），平均持续 **75.4 min**（62.5–88.2）。仅自报，仪器未测。
  - *Skin hyperemia in a habitual blusher.* Europe PMC med/9174392（https://europepmc.org/article/med/9174392）。n=1，28 岁女性，情绪诱发；原文：前额皮肤血流从 **20** 突增至 **45** 任意单位，约 **3 min** 后回到基线。
- **同人同日：** Wang 2024 同体左右脸/前臂对照；Boudreau 2023 同体 vehicle 交叉；Eun 1989 同体重复；Metzler-Wilson 2012 同体多部位。
- **交叉验证：** 「面部辣椒素刺激后 a\* 在 10 min 内达峰并回落」只有 Wang 2024 一篇；Li & Xu 2023（n=197）只给 Δa\*，无分钟序列。局部血流的时间序列有 Eun 1989、Boudreau 2023、Metzler-Wilson 2012 三篇独立来源（触发与部位不同）。情绪性潮红的秒级真实曲线只有 n=1 的一篇；氯雷他定研究（Drummond PD, Lester B. Eur Neuropsychopharmacol. 2018;28(11):1284–1288. DOI 10.1016/j.euroneuro.2018.08.003；PMID 30153954，n=31）给组间平均增幅（面颊血流 **71 ± 52%** vs **35 ± 37%**，P=0.036），无分钟曲线。热饮诱发潮红的可信定量数据**未找到**。
- **时间序列：** 有。面部 a\*：10 min 步长 ×5 点；口唇 LDF：5/15/30 min；前臂烟酸酯 LDF：5–10 min 步长 ×1 h；局部加热 LDF：约 1 min 级连续记录。
- **能定：** 时间常数（面部 a\* 变化率 10 min 达峰；局部血流 5–20 min 达峰；局部加热初峰约 5 min；单例情绪潮红约 3 min 回落）。
- **缺口：** 面部泛红 **a\* 绝对值**的时间序列与半衰期（现有面部数据只给变化率百分比；LDF 给的是 PU / %CVC）；单次局部刺激 → 泛红半衰期的群体实测；热饮触发的定量数据。Mexameter EI、Colorimeter a\*、LDF PU/%CVC 不是同一量纲，不可直接换算或合并。

---

### 喷嚏后湿润

- **数据：**
  - Yagi N, Hamada E, Ichikawa R. *The validity of the thread test for evaluating nasal secretion in nasal allergy.* Acta Otolaryngol. 1987;103(3-4):312–317. PMID 3577763（https://pubmed.ncbi.nlm.nih.gov/3577763/）。n=24 正常 + 48 鼻过敏；下鼻甲前表面置线测微量分泌。原文：正常 **1.09 µL/min**，鼻过敏 **1.94 µL/min**，鼻喷药后显著下降。
  - *The effect of terfenadine on unilateral nasal challenge with allergen.* J Allergy Clin Immunol. DOI 10.1016/S0091-6749(94)70071-0。n=12；单侧过敏原激发，预称重滤纸片在激发盘取出后 30 s 与 2 min 采集，数值为两点之和。原文：同侧分泌重量稀释液 **16.2 ± 3.0 mg** → 过敏原 **66.1 ± 6.0 mg**；对侧 **15.4 ± 3.5 → 58.0 ± 5.7 mg**；同期喷嚏数 **0 ± 0 → 8.4 ± 3.0 次**；鼻气道阻力 0.7 ± 0.1 → 2.2 ± 0.9 kPa/L/s。这是唯一同时给出「喷嚏次数」和「分泌物毫克数」的配对数据，但两者是并列终点，**没有每个喷嚏对应多少毫克的换算**。
  - *Natural and induced allergic responses increase the ability of the nose to warm and humidify air.* J Allergy Clin Immunol. S0091-6749(00)51708-8（https://www.jacionline.org/article/S0091674900051708/fulltext）。n=20；冷干空气激发。原文：分泌重量中位数 **7.3 mg（4.6–9.4）→ 28.5 mg（17.3–40.6），P=0.00009**；鼻分泌物渗透压 **284 → 288 mOsm/kg**（P=0.04）；喷嚏数前后无显著差异。
  - Hashiguchi K, et al. J Drug Assess. 2012;1(1):40–47. DOI 10.3109/21556660.2012.728547；PMID 27536427；PMCID PMC4980728。n=27/27/26/26 四组；花粉暴露舱 3 h，预称重面巾纸每 30 min 收集，喷嚏数每 15 min 自报。原文（安慰剂组）：鼻分泌重量 0–60 min **1.4 ± 1.7 g**、61–120 min **3.0 ± 3.6 g**、121–180 min **4.0 ± 5.0 g**；喷嚏数 1.5 / 1.7 / 3.4 次。分泌量随时间单调上升，喷嚏数不成比例。
  - Rouadi P, et al. J Appl Physiol. 1999;87(1):400–406. DOI 10.1152/jappl.1999.87.1.400；PMID 10409601。n=11 非过敏 + 22 季节性过敏（非过敏季）；单向气流 5/10/20 L/min，每次 22 min 取后 15 min 稳态；冷干空气 19 → 0.8 °C、RH<10%。原文：水梯度 非过敏 **1718 ± 141 mg** vs 过敏 **1430 ± 45 mg**（P=0.02），鼻咽部 RH 始终 100%。作者明确用单向连续气流代替双向呼吸以获稳态，**无法捕捉单次喷嚏的瞬态**。
  - Dhand R, Li J. Am J Respir Crit Care Med. 2020;202(5):651–659. DOI 10.1164/rccm.202004-1263PP；PMCID PMC7462404。原文：咳嗽约 **3,000 个液滴**，喷嚏估计约 **40,000 个**；咳嗽峰值呼气流速可达 12 L/s。给的是液滴个数、粒径与速度，**没有液体质量/体积实测值**。
- **同人同日：** 过敏原激发为同人配对（激发侧 vs 稀释液侧）；花粉舱为同人每 30 min 重复采样； Rouadi 1999 为同人不同日重复（水梯度重现性）。
- **交叉验证：** 「激发后 30 s–2 min 分泌量显著升高」有 DOI 10.1016/S0091-6749(94)70071-0 与冷干空气 JACI 两篇独立来源；「3 h 累积分泌量」只有 Hashiguchi 2012 一篇。静息分泌速率（µL/min）只有 Yagi 1987 一篇。一次喷嚏的液滴数只有 Dhand & Li 2020 一篇，且是估计值。
- **时间序列：** 有，但都是激发后固定采样窗：30 s 与 2 min、每 30 min、每 15 min 自报喷嚏、≥15 min 稳态水梯度。**无一次喷嚏事件内（喷嚏前/中/后数秒）的鼻腔湿度曲线。**
- **能定：** 量级（静息 1.09 / 1.94 µL/min；激发后 16 → 66 mg；冷干空气 7.3 → 28.5 mg；3 h 累积 1.4 → 4.0 g）。喷嚏后湿润的时间常数不能定。
- **缺口：** 一次喷嚏排出的鼻腔液体质量或体积；喷嚏瞬间鼻腔湿度的秒级时间序列；「每个喷嚏对应多少毫克分泌物」的配对换算。

---

## 查不到的

按「目标变量本身有没有人体实测」判定。本节的「查不到」是可用性结论，不等于断言该类数据绝对不存在。

| 项 | 目标变量 | 判定 |
|---|---|---|
| **喷嚏后湿润** | 一次喷嚏排出的鼻腔液体质量/体积、喷嚏前后秒级鼻腔湿度 | **完全找不到可用数据。** 相邻的鼻分泌物重量法、鼻腔水梯度法、喷嚏液滴计数都成熟且带样本量与 DOI/PMID，但没有一份把标尺对准「一次喷嚏」这个事件；也没有任何研究给出「喷嚏 → 湿润」的配对换算。「24 小时鼻分泌约 1 L」「一次喷嚏约 40,000 滴即对应多少液体」都属科普转述或液滴计数，不是液体质量的实测。 |
| **眼神亮度** | 作为复合量的「眼神亮度」；巩膜 L\*a\*b\* 的昼夜/醒后序列 | **完全找不到可用数据。** 眼睑裂、泪河高度、TBUT、巩膜色度各自都有可引用数据，但没有任何研究把它们合成一个读数或测「亮度」本身；巩膜色度只有横断面或用药前后两点。 |
| **皮肤滑爽度** | 「滑爽度」触感与电容/摩擦系数的配对标定 | **完全找不到可用数据。** 电容–摩擦系数的相关（R²>0.72）和「涂水后约 10–15 min 回落」有时序，但「滑爽度」这个主观词从未与这些客观量在同一批人身上标定过。 |
| **局部泛红** | 面部 a\* 绝对值的时间序列/半衰期；热饮触发的定量潮红 | **完全找不到可用数据。** 面部 a\* 只报变化率百分比；有分钟级序列的是 LDF（PU / %CVC），量纲不同。热饮 +35%/+12% 一类数字在期刊库中无法核实，未采信。 |
| **压痕** | 睡姿造成的面部压痕从秒到小时的连续深度–时间曲线 | **完全找不到可用数据。** 只有毫秒级小形变常数、3 min 可见的肢体压痕、以及口罩压痕的 30–60/61–120/>120 min 粗分箱；三者部位与口径互不相同，不能拼成一条曲线。 |
| **晨起眼周浮肿** | 醒来后 0/30/60/120 min 的眶周客观容积/厚度序列 | **完全找不到可用数据。** 现有的是早晚两点、头低位卧床 1/10/24 h、以及起床后 60 min 内单点主观 VAS；没有任何一份给出所要求的四时点客观序列。 |

共同结论：六项中，**没有一项**提供「睡醒后 0/30/60/120 min」这一时间分辨率的完整客观数据；**喷嚏后湿润**在目标事件层面连可用的相邻实测都没有。按用户 2026-12-06「查不到就模拟」的口径，上述「查不到」即为本轮有效结论；本文件不据此提出任何建模方案。
