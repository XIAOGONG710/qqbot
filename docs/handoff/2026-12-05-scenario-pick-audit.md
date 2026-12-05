# 场景点选取样分析（2026-12-05）

> 本任务只做分析，不改代码。每条结论都给文件行号或命令回显；查不到的写「没查到」。

## 0. 取证口径与「命名场景」核查

**（1）任务书说的 `scripts/scenario/` 目录不存在。**

命令回显：

```
$ ls -la scripts/scenario/
ls: cannot access 'scripts/scenario/': No such file or directory
$ find scripts -name "*.example.json"
scripts/device-agent.config.example.json
scripts/sim-body-scenario-replay.example.json
scripts/sim-body-scenario.example.json
```

即：`*.example.json` 实际在 `scripts/` 根目录，不在 `scripts/scenario/`。

**（2）任务书背景里的「一天、步行、洗澡、吃辣」不是 `sim-body-scenario.mjs` 中的预设场景名，没查到。**

命令回显：

```
$ grep -rln "洗澡\|吃辣" scripts/ docs/ai拟人化/身体框架/
（身体框架与 scripts 下无命中；仅 docs/adr 与 docs/reports 命中生活日程类文字，与身体模拟场景无关）
$ grep -rn "点取" scripts/ docs/ai拟人化/身体框架/ docs/handoff/
（仅命中「起点取…」「取 0.35」等取值表述，与采样无关）
$ grep -n "场景\|洗澡\|吃辣\|步行\|一天" scripts/sim-body-scenario.mjs
（无命中）
```

`sim-body-scenario.mjs` 只定义通用入口（`runBodyScenario`，`sim-body-scenario.mjs:203`），没有内置命名场景表。因此下文按**实际存在的可运行场景输入**逐个列出；「洗澡」「吃辣」作为概念场景在第 3、4 节单独说明读数入口与冻结判定。

**（3）证据来源清单（本分析只用这些）**

- `scripts/sim-body-scenario.mjs`（入口/校验/CLI）
- `scripts/sim-body-scenario.example.json`、`scripts/sim-body-scenario-replay.example.json`（必读的两个示例）
- `scripts/sim-body-scenario.test.mjs`、`scripts/sim-body-contracts.test.mjs`、`scripts/sim-body-awake-rest-audit.mjs`（测试中的场景输入）
- `scripts/sim-body-day.mjs`（采样行 `bodySampler`，决定「点取到什么」）
- `docs/ai拟人化/身体框架/98-各系统速查.md`（读数名）
- `docs/ai拟人化/身体框架/101-完成度对账与冻结清单.md`（冻结清单与 B01–B06）
- `docs/handoff/2026-12-05-body-nine-contracts.md`（步行/清醒静息场景）
- `docs/ai拟人化/身体框架/100-身体黑盒联动规格.md:65`（起身脑灌注场景）

---

## 1. 现有点取格式（事实依据）

### 1.1 输入侧：场景 JSON

- 顶层字段：`mode` 必须为 `'synthetic'`（`sim-body-scenario.mjs:204`）；`untilMinute` 整数 1–1920（`:10`、`:206`）；`facts` 数组最多 500 条（`:207`）；`sampleMinutes` 非空整数数组、每个值 1–`untilMinute`（`:208-209`），缺省为 `[untilMinute]`（`:205`）；可选 `replay`（`:212-223`）。
- 事实通用字段：`id`（字符串 1–128）、`kind`、`at`（整数分钟，活动可为 0，其余 ≥1）、可选 `second`（0–59），见 `sim-body-scenario.mjs:26-35`。`kind` 白名单在 `:13`，局部观测 kind 在 `:14-19`。
- 带量纲的事实：`饮水` 的 `water`（mL，0–2000）在 `:48-50`；`进餐` 的 `carb/fat/protein/res/salt`（0–2000）在 `:52-56`——**没有辣度/温度字段**；`排尿` 的 `fraction`（0–1）在 `:62-65`；`活动` 的 `action`（走路/爬楼）、`phase`（开始/停止）、`intensity`（0–2）在 `:66-74`；`姿势` 的 `phase`（起身/坐下/躺下）在 `:86-90`。
- 局部观测字段分组：`touch` 的 `wetness/smoothness/drySmoothness/wetSmoothness/surfaceWater/wettedArea/referenceWaterPerArea`（`:15`）；`skinStimulus` 的 `strength/sensitivity/halfLifeMin`（`:16`）；`tension` 的 `value/load/restingLoad/fullScaleDelta`（`:17`）；`face` 的 `pressureMark/eyeBrightness/contactDose/fullScaleContactDose/relativeEyeOpening/relativeEyeHighlight`（`:18`）。值域：0–100 分、0–1 单位量、严格正量三类分别见 `:20-22`、`:103-105`。

### 1.2 输出侧：采样行固定读数列

`bodySampler` 在 `sim-body-day.mjs:885-914` 定义，所有场景共用同一组列：

- 时刻与整体：`minute`、`asleep`、`sleepDebt`、`movementDose`、`awakeRest.confirmedSeconds/recoveryRate`（`:892-894`）。
- 九系统：`神经 arousal/thirst`（`:896`）、`内分泌 insulin/glucagon/cortisol`（`:897`）、`循环 heartRateBpm/meanArterialPressureMmHg`（`:898`）、`呼吸 spo2/paCO2`（`:899`）、`消化 hunger`（`:900`）、`泌尿 voidUrge/bladderMl`（`:901`）、`免疫 course`（`:902`）、`运动 exertion`（`:903`）、`生殖 simulatedCycleDay/pain`（`:904`）。
- 其他：`water.drunkMl/respiratoryLossMl`（`:906`）、`appearance.eyePuffiness/wakeFace/skinRedness`（`:907`）、`localSensation.handSmoothness/sneezeWetness/menstrualTightness`（`:908`）、`minutesApproximation`（`:909-912`）。

入口非回放时调用 `sampleSyntheticBody`（`sim-body-scenario.mjs:214` → `sim-body-day.mjs:918-924`）；回放时调用 `replaySyntheticBody`（`sim-body-scenario.mjs:223` → `sim-body-day.mjs:926-954`），输出 `previousSamples`、`changedSampleMinutes`、`pendingFactIds`（`:942-952`）。

### 1.3 时刻语义

- 事件生效时刻是 `at + second/60`（`sim-body-scenario.mjs:35`、`:131-133`）。
- 瞬时观测在生效后的首份整分钟快照才可见：`docs/ai拟人化/身体框架/101-完成度对账与冻结清单.md:117-119`（04:01:40 醒转，04:01 快照不提前看见，04:02 已衰减 20 秒）；分钟边界结算见 `:126`。
- 饮水同理：第 120 分 15 秒饮水，第 120 分仍为 0，第 121 分入账（`101-完成度对账与冻结清单.md:160`）。

### 1.4 实测回显（示例场景当前实际点取到的值）

命令：

```
$ node scripts/sim-body-scenario.mjs scripts/sim-body-scenario.example.json
exit=0
```

第 120 分采样行（节选）：`asleep: true`、`systems.神经.arousal: 0`、`systems.神经.thirst: 0.1413…`、`systems.内分泌.insulin: 8.666…`、`systems.循环.heartRateBpm: 70.09…`、`systems.呼吸.spo2: 98`、`systems.消化.hunger: 85`、`systems.泌尿.voidUrge: 0`、`systems.免疫.course: 0`、`systems.运动.exertion: 0`、`systems.生殖.pain: 0`、`water.drunkMl: 0`、`water.respiratoryLossMl: 60`；而 `appearance.eyePuffiness: null`、`appearance.wakeFace: {pressureMark: null, eyeBrightness: null}`、`appearance.skinRedness: {}`、`localSensation.handSmoothness: {左手: null, 右手: null}`、`localSensation.sneezeWetness: null`、`localSensation.menstrualTightness: null`。

即：**列都被点取了，但无输入的局部/外观读数保持 null（未知）**，符合 `101-完成度对账与冻结清单.md:101`「输入或刻度不足仍为未知」。

---

## 2. 现有场景逐个列出

统一口径：「跑多久」= `untilMinute`；「已点取时刻」= `sampleMinutes`；「已点取读数」= `bodySampler` 的固定列（`sim-body-day.mjs:891-913`），下表只列各场景**实际用到/断言到**的读数，未列出 ≠ 输出里没有。

| # | 名字（按来源命名） | 依据行号 | 跑多久 | 已点取时刻 | 已点取读数（证据） |
|---|---|---|---|---|---|
| A | 示例短日：入睡→饮水→醒来→起身→走路→停 | `scripts/sim-body-scenario.example.json:1-56` | 245 分（`:3`） | 120,121,241,242,243,245（`:4-11`） | 全量列；CLI 实测 120 分 `drunkMl:0`、241/242 睡醒切换、243 后 `movementDose` 上升（第 1.4 节回显） |
| B | 迟到回放示例（入睡→消息；迟到饮水+醒来） | `scripts/sim-body-scenario-replay.example.json:1-42` | 243 分（`:3`） | 120,121,241,242,243（`:4-10`） | `replay.checkpointMinute:60`、`lateFacts` 两条（`:24-41`）；输出 `previousSamples`/`changedSampleMinutes`（`sim-body-day.mjs:942-952`） |
| C | 单测合成夹具（7 分：饮水→走→停） | `scripts/sim-body-scenario.test.mjs:10-14` | 7 分（`:13`） | 2,3,4,5,6,7（`:13`） | `water.drunkMl` = `[0,120,120,120,120,120]`（`:20`）、`movementDose`（`:21-22`）、九系统键名（`:23`） |
| D | 睡醒回放对照（消息不冒充醒来） | `scripts/sim-body-scenario.test.mjs:81-91` | 243 分（`:85`） | 241,242,243（`:85`） | `asleep`（`:87-89`）、`appearance.eyePuffiness`（`:90`） |
| E | 复合进程场景（餐/饮水/起身/走路/排尿/尝试 + 迟到崴脚/生病/醒来） | `scripts/sim-body-contracts.test.mjs:148-164` | 80 分（`:148`） | 2,8,11,14,15,17,24,40,80（`:148`） | `--save`/`--correct` 跨进程回显；事实含 `breakfast`(`:151`)、`stand/start/stop`(`:152-154`)、`cup`(`:155`)、`void`(`:156`)、`attempt`(`:157`)，迟到 `ankle/ill/wake`(`:160-164`) |
| F | 步行 6 分 + 清醒静坐 60 分 + 步行 6 分 | `docs/handoff/2026-12-05-body-nine-contracts.md:95` | 75 分（`:95`） | 3,9,14,39,69,75（`:95`） | 只复用论文的 6/60/6 分钟结构；`awakeRest.recoveryRate` 保持 `null`（`sim-body-day.mjs:894`、`2026-12-05-body-nine-contracts.md:93`） |
| G | 单测局部观测（触水→擦干） | `scripts/sim-body-scenario.test.mjs:42-53` | 7 分（复用 `:13`） | 2,3,4,5,6,7（复用 `:13`） | `localSensation.handSmoothness.左手` = `null → 40 → null`（`:48-50`），`water.drunkMl:0`（`:51`） |
| H | 清醒静息/小睡对照（走路→坐下→消息→小睡→尝试） | `scripts/sim-body-awake-rest-audit.mjs:30-54` | 24 分（`:42`、`:51`） | 13,14,15,18,19,20,23,24（`:40`） | `systems.运动.exertion`（`:45`）；`replay.checkpointMinute:17`（`:50-53`） |
| I | 内置全天基线 | `scripts/sim-body-day.mjs:55,1017-1037` | 1920 分（`END` 定义于 `:55`，`at(DAY2,'08:00')`；用于 `:1026`） | 440,510,570,1380,1920（`:1029`） | `insulin/cortisol/arousal/sleepDebtNeural/sleepPhaseS`（`:1030-1037`）；另 `:1028` 取 960 分 `fatigue` |

**「洗澡」「吃辣」命名场景：没查到**（见第 0 节回显）。可对应到的读数入口见第 3.9、3.10 节。

---

## 3. 按她身体的真实结构，还应该点取什么

依据「哪个器官在动 → 为什么这个读数能代表它」。九系统分工与读数名见 `98-各系统速查.md:3-18` 及逐行说明 `:21-43`。以下建议均**不实现**，只作为扩充 `sim-body-scenario.mjs` 的候选。

### 3.1 场景 A（示例短日）

- **起身（242:20，`sim-body-scenario.example.json:32-37`）→ 循环 `brainFlow`（及 `renalPerfusion`）**：循环是「有限的血，按优先级运糖氧热带」（`98:7,25`）；起身时脑灌注先被检查，`100-身体黑盒联动规格.md:65` 明确「起身头晕场景单独检查脑灌注与血氧」。当前输出只有 `heartRateBpm/meanArterialPressureMmHg`（`sim-body-day.mjs:898`），而 `brainFlow/renalPerfusion` 已在日快照（`101-完成度对账与冻结清单.md:18`，`sim-body-day.mjs:320-323`），属于**已存在但未点取**。建议取 242/243 两分钟对照。
- **饮水（120:15，`:19-24`）→ 泌尿 `voidUrge/bladderMl` 跨 120→121**：泌尿「记水的进出账」（`98:10,31`）；实测已证明 120 分 `drunkMl:0`、121 分入账（第 1.4 节、`101:160`），应在两点都点取 `water.drunkMl` 与 `systems.泌尿.bladderMl`，才能看见「入账前后」。
- **走路（243:15→244:05，`:39-54`）→ 运动 `exertion` + 循环 `heartRateBpm` + 神经 `arousal`**：运动把用力变成耗能产热供血需氧（`98:12,35`），走路的供血需求由循环承担（`98:25`），神经发交感张力（`98:21`）。当前 `sampleMinutes` 含 243/245（`:9-10`），已覆盖；建议明确标记 243 为「走前」、245 为「走后」，而不是只当普通分钟。
- **醒来（241:30，`:26-30`）→ 外观 `eyePuffiness/wakeFace`**：睡醒水肿来自睡眠事实与醒转锚（`101:84`），但**241 分快照不会提前看见 241:30 的醒转**（`101:117-119`），应在 242/243 点取，241 作为「醒前」对照。

### 3.2 场景 B（迟到回放示例）

- 除 A 的饮水/醒来对照外，还应点取 `replay.previousSamples`、`changedSampleMinutes`、`pendingFactIds`（`sim-body-day.mjs:942-952`）。理由：回放的语义是「只替换受影响采样点」（`101-完成度对账与冻结清单.md:160,162`），不取这三个字段就无法证明「120 分仍是 0、121 分才变」。示例输入已声明 `replay`（`:24-41`），但输出点取项需要在扩充格式里显式列出。

### 3.3 场景 C（7 分单测夹具）

- **活动 4:20→5:10（`sim-body-scenario.test.mjs:10-11`）→ 循环 `heartRateBpm/meanArterialPressureMmHg`**：运动的供血需氧由循环调度（`98:25,35`）；当前断言只覆盖 `movementDose`（`:21-22`），循环读数在同一输出行里（`sim-body-day.mjs:898`）却未被点取核对。
- **饮水 2:15（`:12`）→ 内分泌 `insulin/glucagon`**：进食/饮水入账后糖路由内分泌调设定点（`98:6,23`）；当前只断言 `water.drunkMl`（`:20`），建议在 3/4 分点取胰岛素与胰高血糖素作对照。
- 冻结判定：本场景无辣/温度输入，不涉及冻结项。

### 3.4 场景 D（睡醒回放对照）

- **醒来 241:30 → 外观三路 `eyePuffiness/wakeFace.pressureMark/wakeFace.eyeBrightness`**：B05 已接「眼周水肿」，压痕与眼亮各自需要**显式观测**，缺值保持未知（`101-完成度对账与冻结清单.md:84`，`sim-body-day.mjs:907`）。当前只断言 `eyePuffiness`（`sim-body-scenario.test.mjs:90`）；建议在 242/243 同时点取两路，并写明「缺输入=未知」而不补值。

### 3.5 场景 E（复合进程场景）

- **进餐 12 分（`sim-body-contracts.test.mjs:151`）→ 消化 `hunger` + 内分泌 `insulin/glucagon`**：消化是唯一入口、把糖送进血（`98:9,29`），内分泌调设定点（`98:23`）；采样点 14/15 落在餐后，应点取。
- **起身+走路 14:20（`sim-body-contracts.test.mjs:152-154`）→ 循环 `brainFlow` + 运动 `exertion`**：见 3.1；崴脚迟到事实 14:40（`:161`）使「尝试」与「实际完成量」分离（`101-完成度对账与冻结清单.md:64,85`），应在 15/17 点取 `movementDose` 与 `systems.运动.exertion` 两路对照。
- **生病迟到 13:20（`:162`）→ 免疫 `cytokineAppetiteSuppress`**：免疫把生病代价摊给其他系统、散出没胃口（`98:11,33`），该读数已进日快照（`101:22`，`sim-body-day.mjs:319,330`），但 `bodySampler` 只输出 `course`（`:902`）；建议在 14/15 点取这一路。
- **排尿 24 分（`:156`）→ 泌尿 `voidUrge/bladderMl`**：泌尿按渗透压与激素决定回收（`98:31`）；采样点 24/40 应各取一次以看排尿前后。
- **尝试 40 分（`:157`）→ 神经 `arousal`**：神经发交感张力（`98:21`）；40/80 两点应点取。

### 3.6 场景 F（6/60/6 步行 + 清醒静息）

- **步行 3–9 与 69–75（`2026-12-05-body-nine-contracts.md:95`）→ 循环 `heartRateBpm` 恢复曲线**：心率恢复强度外推已按真实时刻切段（`101-完成度对账与冻结清单.md:91`）；采样点 3/9/14/39/69/75 已覆盖结束与恢复段，建议把 `heartRateBpm` 列为**必点**。
- **同一批点 → 运动 `exertion` + 神经 `arousal/sleepDebt`**：清醒静息恢复率目前是 `null`（`2026-12-05-body-nine-contracts.md:93`，`sim-body-day.mjs:894`），所以点取时应记 `awakeRest.recoveryRate: null` 而不是臆造数值；疲劳回传 B06 只出读数、不新做一份疲劳（`101:85`）。
- 冻结判定见 3.11（肌肉氧债/力量增益）。

### 3.7 场景 G（内置全天基线）

- 现有 440/510/570/1380/1920 只取 `insulin/cortisol/arousal/sleepDebtNeural/sleepPhaseS`（`sim-body-day.mjs:1029-1037`）。按 `98-各系统速查.md:3-18` 的整机分工，同一五点还应点取：`循环 heartRateBpm/meanArterialPressureMmHg`（`98:25`）、`呼吸 spo2/paCO2`（`98:27`）、`泌尿 voidUrge/bladderMl`（`98:31`）、`运动 exertion`（`98:35`）、`免疫 course`（`98:33`）——这些都在同一采样行的固定列里（`sim-body-day.mjs:898-903`），属于「已产出未点取」。
- 冻结判定：`sleepPhaseS` 是既有模型的只读相位，可读；但「补睡眠分期参数」按她本人口径不做（`101:39`），见 3.11。

### 3.8 场景 H（局部观测）与 I（清醒静息对照）

- 手部触水/擦干（`sim-body-scenario.test.mjs:42-53`）→ 点取 `localSensation.handSmoothness.左手` 的 4 个触觉分量（`wetness/smoothness/drySmoothness/wetSmoothness`，`sim-body-scenario.mjs:15`；B01 口径见 `101:59,80`）。理由：水只写表面状态、不进饮水账（`101:80`），所以必须同时点取 `water.drunkMl`（应为 0）作反证。
- 清醒静息对照（`sim-body-awake-rest-audit.mjs:30-54`）→ 点取 `systems.运动.exertion`（`:45`）与 `awakeRest.confirmedSeconds`（`sim-body-day.mjs:894`），用「坐下/小睡/尝试」三种对照区分已完成量与尝试（`101:64`）。

### 3.9 概念场景「洗澡」——入口存在，名字没查到

- 没查到名为「洗澡」的场景输入（第 0 节）。能代表它的读数入口是 `确认局部水接触`/`确认局部擦干` 带 `region`（`sim-body-scenario.mjs:15,92-94`），输出 `localSensation.handSmoothness`（`sim-body-day.mjs:908`）。理由：洗澡时真正在动的是**皮肤表面**，B01 规定身体接触侧只写部位与表面状态、触觉读手部状态估计滑爽（`101:59`）。
- 按她本人口径不做：`皮肤汗液残留`（`101:38`）——不要用汗残留代替洗澡后的水接触读数。

### 3.10 概念场景「吃辣」——入口与读数都没查到

- 没查到名为「吃辣」的场景输入（第 0 节）；`进餐` 事实只有 `carb/fat/protein/res/salt`（`sim-body-scenario.mjs:52-56`），**没有辣度或温度字段**，所以「辣」这一项**没查到可点取的读数**。
- 按她本人口径不做：`食物温度/辣/油腻触感`（`101:38`）。若只是普通进餐，仍可点取 3.5 节的 `hunger/insulin/glucagon`。

### 3.11 落进冻结清单的建议（一律不列为实现建议）

以下各项即使模型里有读数，也**按她本人口径不做**，只在此登记，不进入第 4 节的扩充格式：

| 冻结项 | 依据 | 涉及场景 |
|---|---|---|
| 食物温度/辣/油腻触感、气味串味、吸入温度敏感、腋下汗味、眼屎、嘴干蜕皮、耳朵堵、皮肤汗液残留、月经四段激素曲线精确值 | `101-完成度对账与冻结清单.md:38` | 3.9、3.10、3.4 |
| 体温偏离感知、呼吸不觉察、消化无感觉、免疫不发烧 | `101:35` | 3.6、3.7、3.5 |
| 肌肉氧债、肌纤维、力量增益、胃肠盐流、恶心呕吐、肠道菌群、大肠细节、排尿烫/急、夜尿控尿、钠钾氯精细子账、肺泡表面积因子、月经周期本身 | `101:36` | 3.6、3.5 |
| 腹部/术后腹压、性唤起生殖血流 | `101:37` | 3.5 |
| 生殖系统整块、生殖激素耦合、抗体/淋巴/病理分支 | `101:34` | 3.5、3.7 |
| 睡眠分期参数 | `101:39` | 3.7 |
| 皮肤油光不单独跑激素、酒精只是随口一嘴 | `101:41` | 全部 |

她点头可做的五项属于**非冻结**、可作为扩充候选：手部滑爽、局部泛红、喷嚏湿润、经期下腹发紧、睡醒面部外观（`101:43-49`，接线口径见 `:80-85`）。注意这五项在 `sim-body-scenario.mjs:14-19` 的观测字段里已有入口，缺输入时保持 null（`sim-body-scenario.test.mjs:48-50`）。

---

## 4. 统一的点取格式建议（可直接用于扩充 `sim-body-scenario.mjs`）

### 4.1 设计原则

1. 沿用现有输入骨架，不另起一套：`mode/untilMinute/sampleMinutes/facts` 及其校验保持 `sim-body-scenario.mjs:203-209` 原样。
2. 新增一个可选 `picks` 数组，把「点取哪些读数、什么时刻、什么单位、依据哪条事实」显式写进场景；它是**声明**，不改变 `bodySampler` 的固定列（`sim-body-day.mjs:885-914`），因此对既有输出零改动。
3. 字段路径只引用 `bodySampler` 已输出的键（`sim-body-day.mjs:891-913`）；冻结项不进 `picks`。

### 4.2 字段表

| 字段 | 类型 | 取值/单位 | 依据 |
|---|---|---|---|
| `id` | 字符串 | 1–128，稳定唯一 | `sim-body-scenario.mjs:28`、`:36-39` |
| `path` | 字符串 | `bodySampler` 输出键路径，如 `systems.循环.heartRateBpm`、`water.drunkMl`、`appearance.eyePuffiness`、`localSensation.handSmoothness.左手` | `sim-body-day.mjs:891-913` |
| `unit` | 字符串 | `mL`（`water.*`）、`bpm`/`mmHg`（循环）、`0–100 分`（评分与水肿，`sim-body-scenario.mjs:20,103`；`101:68`）、`0–1`（单位量，`sim-body-scenario.mjs:21,103`）、`分`（`minute`/`sleepDebt`）、`合成刻度`（活动强度，`101:148`） | `101:148`、`sim-body-scenario.mjs:20-22,103-105`、`101:68` |
| `at` | 整数 | 1–`untilMinute`，采样分钟 | `sim-body-scenario.mjs:208-209` |
| `second` | 整数（可选） | 0–59，事件生效秒 | `sim-body-scenario.mjs:31-32` |
| `sourceFactIds` | 字符串数组 | 该读数绑定的事实 id（如醒转/喷 sneezeId），缺省空 | `sim-body-scenario.mjs:96-100`、`wakesAt:124-137` |
| `status` | 枚举 | `observed`（直接观测）、`computed`（只读计算）、`unknown`（缺输入，输出 null） | `101:101`、`sim-body-day.mjs:907-908`、`sim-body-scenario.test.mjs:48-50` |
| `role` | 枚举（可选） | `before`/`after`/`recovery`，标记采样相对事件的角色 | 3.1、3.6 的对照语义 |

### 4.3 取哪个时刻（统一规则）

- **事件前/后对照**：`at = 事件生效分钟`，另取 `at+1`；例如饮水 120:15 → 点取 120（前）与 121（后），符合 `101:160` 与第 1.4 节实测。
- **瞬时观测（触水/擦干/泛红/喷嚏/发紧/面部）**：只取**生效后的首份整分钟快照**，即 `at+1`；不要取事件所在分钟，依据 `101:117-119`（04:01:40 醒转，04:01 不提前看见）。
- **衰减量（眼周水肿等）**：在生效后 `+0` 与 `+120 min` 各点一次，退到峰值增量的 10% 内即通过（`101:69`）。
- **恢复量（心率/疲劳）**：按已确认活动区间端点取，3/9/14/39/69/75 这类分布直接沿用 `2026-12-05-body-nine-contracts.md:95`；恢复率无证据就点 `null`（`101:85`）。
- **回放**：必点 `previousSamples`、`changedSampleMinutes`、`pendingFactIds`（`sim-body-day.mjs:942-952`），检查点早于第一条迟到事实生效分钟（`101:162`）。

### 4.4 样例（示意，不改代码）

```json
{
  "mode": "synthetic",
  "untilMinute": 245,
  "sampleMinutes": [120, 121, 241, 242, 243, 245],
  "picks": [
    { "id": "water-before", "path": "water.drunkMl", "unit": "mL", "at": 120, "role": "before", "status": "computed" },
    { "id": "water-after",  "path": "water.drunkMl", "unit": "mL", "at": 121, "role": "after",  "status": "computed" },
    { "id": "brain-on-rise", "path": "systems.循环.heartRateBpm", "unit": "bpm", "at": 242, "role": "after", "status": "computed", "sourceFactIds": ["rise"] },
    { "id": "eye-at-wake", "path": "appearance.eyePuffiness", "unit": "0-100", "at": 242, "role": "after", "status": "computed", "sourceFactIds": ["wake"] },
    { "id": "mark-at-wake", "path": "appearance.wakeFace.pressureMark", "unit": "0-100 分或 0-1 接触剂量归一", "at": 242, "role": "after", "status": "unknown", "sourceFactIds": ["wake"] }
  ],
  "facts": [ "...沿用 scripts/sim-body-scenario.example.json:12-55 原样..." ]
}
```

`sourceFactIds` 里 `wake` 绑定醒转 id（对应 `local.face` 的 `wakeId`，`sim-body-scenario.mjs:96-99`）；`mark-at-wake` 标 `unknown` 是因为压痕需要显式接触/受压观测，缺值不得代填（`101:84`）。

### 4.5 扩充时的验收边界

- 入口校验仍按 `sim-body-scenario.mjs:203-224`：非法 `kind`、越界 `sampleMinutes`、`second` 越界一律报错（测试见 `sim-body-scenario.test.mjs:34-40`）。
- 局部观测不得改写体液账（`:51` 的反向断言；`101:80`）。
- 冻结项不进 `picks`（第 3.11 节）。
- 现有外部场景验收 8 条、九系统 13/13（`101:152`）；新增点取后复跑 `node scripts/sim-body-verify-nine.mjs`（`101:76,115`）与 `node --test scripts/sim-body-scenario.test.mjs scripts/sim-body-contracts.test.mjs`，作为「点取声明未改变读数语义」的证据。

---

## 5. 一句话结论

现有场景的采样时刻是各脚本自己挑的（`sim-body-scenario.example.json:4-11`、`sim-body-scenario.test.mjs:13`、`sim-body-contracts.test.mjs:148`、`2026-12-05-body-nine-contracts.md:95`、`sim-body-day.mjs:1029` 各不相同），但输出读数列其实固定（`sim-body-day.mjs:891-913`）；建议用可选 `picks` 把「字段/单位/时刻/来源事实」显式声明，优先补齐起身脑灌注、饮水前后、餐后糖路、生病食欲、醒转外观三路等已产出未点取的读数，所有冻结项一律按她本人口径不做。
