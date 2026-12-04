# DS 接手交接｜林梦瑶身体独立模拟

**日期** 2026-12-04
**接手基线** `origin/main` 上的实现提交 `9e9ddf53`。本文件是该基线之后的文档交接。接手开工前同步 `main`，并按根目录 AGENTS.md 检查 Git 信箱和工作区。

## 目标与当前边界

让同一份身体状态跨天保留，能够受环境、摄入、疾病与动作影响，并反过来改变她能做多少、感觉到什么和如何选择。当前授权是**独立模拟与公开基准验收**。使用合成角色，公开数据原件留在忽略目录。线上接入、真实角色数据和角色行为变更按 AGENTS.md 处理。

## 已完成和已验证

- `5d022578` 接通实际活动量到循环、呼吸、热与能量，接通免疫、汗液、肾回吸收与周期恢复。
- `8400c75d` 补体液至循环灌注、肾素至醛固酮、肾补碱至呼吸通气、触热保护与崴脚承重对动作的影响。迟到伤情、秒级动作更正、补碱重投、独立进程重启均有验收。
- `119ab980` 落地 60 天纵向联动、六路内感受及情境选择、首次公开心率对照。长时适应与承重状态能流入同一个日内动作请求，睡醒、伤情、经期仍由确认事实登记。
- `9e9ddf53` 完成睡眠、水盐、踝伤疼痛和停练的公开数据对照。该提交验收时 **26 个 `sim-body-*.mjs` 脚本通过**。水盐增加可配置试验协议，其他经验试验没有回写默认系数。

主要入口是 [全天模拟](../../scripts/sim-body-day.mjs)、[纵向模拟](../../scripts/sim-body-longitudinal.mjs)、[内感受](../../scripts/sim-body-sensation.mjs)、[身体规格](../ai拟人化/身体框架/100-身体黑盒联动规格.md) 和 [逐项验收计划](../superpowers/plans/2026-12-03-body-system-links.md)。

## 实测对照与缺口

| 项目 | 已有数据和结果 | 接手后可推进的范围 |
|---|---|---|
| 睡眠 | [Sleep-EDF Expanded v1.0.0](https://physionet.org/content/sleep-edfx/1.0.0/) sleep-cassette，SC400–SC405 共 6 人 12 夜。同窗观测睡眠 5237/5538 分钟。按人留出，整窗睡眠的占比 MAE 5.5 个百分点，群体经验估计 3.8。 | 先定义轻睡、深睡、REM、清醒与未分期状态输出，按参与者留出验证。群体占比只能给汇总估计，不能生成她某晚的短醒或分期事实。睡眠债、主观／客观恢复和节律相位需各自的观测指标。 |
| 水盐 | [Rodriguez-Sanchez 与 Galloway 2023](https://doi.org/10.1007/s00421-023-05241-0) 表 3，年轻男性组四次喝入 1 L 纯水。饮用窗末排空，随后 1/2/3 小时观测 825/1082/1177 g。模型约 383/435/488 mL；用前两点拟合后第三点预测 1584 mL，高估约 407 mL。 | 优先找能重跑相同饮水和排尿原始时点的独立队列，核对早期尿量和后期回落，再讨论默认参数。钠质量单位、汗后补水／咸餐、真实口渴仍缺直接映射。 |
| 踝伤痛与修复 | [Bleakley 等 2010](https://doi.org/10.1136/bmj.c1964) 表 1、2。标准治疗组第 7 天静息痛 10.3/100，活动痛 33.5/100。模型纯休息的单一路径接近零。 | 把静息痛、活动诱发痛、承重和组织修复继续拆开。试验组均有康复安排，LEFS 不能直接当承重或组织修复率。需要强度明确的负重与疼痛配对记录。 |
| 停练与长期变化 | [Coyle 等 1984](https://doi.org/10.1152/jappl.1984.57.6.1857) 原始表 2，训练后及停练 12/21/56/84 天的体重归一 VO2max 为 62.1/57.7/57.9/53.2/50.8 mL/kg/min。60 天联验仍是合成轨迹。 | VO2max 总量与模型适应增量没有同尺度映射。年龄、营养、经期目前也缺同口径纵向数据；保留推断与确认分账，不用这些研究给年龄或周期强行定系数。 |
| 心率恢复 | [PineTime 数据集固定快照](https://github.com/ASSIST-IoT-SRIPAS/pinetime-heart-rate-dataset/tree/8453cc9a636eca8000e10cc6a71fe8f70b697b22)，首轮 5 km/h 步行和站立休息。4 人拟合、2 人留出，整体 RMSE 23.75→16.86 bpm，恢复 17.64→13.79 bpm。 | 参数只在这个公开工况验证，全天默认值仍为合成值。其他强度、人群和恢复体位需单独核对。 |

建议接手时先处理**睡眠分期输出**或**水盐第三小时的回落**。这两条已有可复跑基线，能用新增输出或留出误差判断有没有进步。其他领域先确定模型变量与真实观测之间的对应关系，再决定能否拟合。

## 复现

在仓库根目录运行。所有脚本无外部参数时可离线自检；路径参数用于可选公开实测。仓库不带原始数据。

```powershell
foreach ($file in Get-ChildItem scripts/sim-body-*.mjs) {
    node --check $file.FullName
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node $file.FullName
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

node scripts/sim-body-calibrate-sleep.mjs .tmp/sleep-edf
node scripts/sim-body-calibrate-watersalt.mjs
node scripts/sim-body-calibrate-trajectories.mjs
node scripts/sim-body-calibration.mjs .tmp/pinetime-reference.zip
git diff --check
```

- 睡眠实测从 PhysioNet 的 [sleep-cassette 文件目录](https://physionet.org/content/sleep-edfx/1.0.0/sleep-cassette/) 取 SC400–SC405 的 12 个 `*-Hypnogram.edf`。仅需注释文件。
- 心率实测使用上表固定快照的 ZIP。离线自检与带数据的验收结果分别记录。水盐、疼痛和停练脚本直接使用公开汇总值，运行时无需下载。
- 改影响事实、账本或时间排序的接口时，复跑 `sim-body-day.mjs`、`sim-body-overnight.mjs` 和 `sim-body-longitudinal.mjs`。核对重复同载荷、冲突拒绝、乱序、更晚到达、检查点恢复及完整版本切换。确认过的行为和体感输出分别记，只有实际动作和实际流水进入账本。
