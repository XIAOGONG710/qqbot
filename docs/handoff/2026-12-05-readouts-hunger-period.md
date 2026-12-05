# 生产读数口径对齐：hunger / period

2026-12-05。只读核对，不改代码、不提交、不推送、不接线上。

核对范围：

- 运行时：`packages/bot/src/life/needs.ts`、`packages/bot/src/life/regulation.ts`、`packages/bot/src/life/body.ts`、`packages/bot/src/dsh-state-export.ts`，并顺带看 `packages/bot/src/dsh-state.ts` 的实际写入点和 `packages/bot/src/dsh-link.ts` 的白名单。
- 离线：`scripts/sim-body-day.mjs`（`b.readouts` 赋值约 419 行、`nineSystemReadouts` 约 1622 行）、`scripts/sim-body-reproductive.mjs`、`scripts/sim-body-digestion.mjs`、`scripts/sim-body-neural.mjs`。

## 结论

**没有一项判定为「可直接映射」，因此按任务书第 3 条不动代码。**

- hunger：两侧都是 0–100、越大越饿，但生成机制、时间粒度和数值含义都不同；离线值在运行时出口也拿不到。判「只能映射方向」。
- period：运行时的「经期第几天」和离线的「整周期第几天 + 四段相位」是两套参照系；离线全周期常驻，运行时经期外根本没有该字段。判「不能映射（语义不同）」。

## 对照表

| 读数 | 运行时 | 离线 | 语义是否等价 | 判定 |
| --- | --- | --- | --- | --- |
| hunger 数值 | `NeedsSnapshot.hunger`：0 = 吃饱、100 = 很饿，clamp 0–100、保留 3 位小数。`needsAt()` 按需投影：锚点 + 按小时速率（清醒 +3/h，部分活动 +3.1～3.2/h，睡眠 +0.8/h），成功进餐一次性 −55，失败事件不生效，重叠事件按稳定优先级只取一件 | `b.gut.hunger` = `100*clamp01(0.55*(1-fill) - 0.3*load + 0.3*waited)`，0–100、越大越饿；`perceivedHunger` 由它透传（`sim-body-day.mjs:1520` 断言两者相等）。逐分钟结算，受免疫食欲抑制再乘一次系数 | 不等价。同量纲、同极性，但一个来自锚点+事件的时间积分，一个来自胃肠内容物/负荷/等待的消化模拟；同一真实处境下两数不相等，也不能互换 | **只能映射方向** |
| hunger 分档 | `BodyNow.hungry`：`'lunch'`/`'dinner'`/`'night'`，由 `bodyAt()` 的时段窗口给出（11:20–12:00、17:10–17:50、23:30 后或过零点且 hash < 0.3），按天、无累加 | 无对应枚举；离线只有连续 hunger 与 `vagalAfferent` | 不等价。一个是时段旗标，一个是连续生理量 | **不能映射（语义不同）** |
| 周期天数 | `BodyNow.period.day`：经期第 `1..days` 天，仅经期存在；起点由 `first` 锚定，周期长度按 `unit(日期+' cycle')` 在 `[min,max]` 里取，按哈希确定、同一天对所有人相同 | `readouts.cycleDay`：整周期第 `1..cycleLength` 天（默认 28），全周期常驻；`cyclePhase` 为 `menstrual`/`follicular`/`ovulation`/`luteal`，按 28 天归一化为 1–5 / 6–13 / 14 / 15–28 | 不等价。参照系不同（经期第几天 vs 周期第几天）；离线周期长度默认固定 28，运行时按哈希浮动；离线经期外仍有读数，运行时经期外整个 `period` 缺席 | **不能映射（语义不同）** |
| 痛经 | `BodyNow.period.cramps`：`'bad'`/`'mild'`/无。由 `unit(起点+' cramps') < crampsChance` 决定，只在第 1 天记 `bad`、第 2 天记 `mild`；`detail` 由档位决定说不说得出口 | `readouts.dysmenorrheaPain`：0–100 连续，PGF2a → 收缩 → 缺血推出，第 1–2 天高、第 2 天峰值、非经期归零；另有 `serotoninDip`（0–0.35）、`bbtShift`（0–0.7 °C）、`sleepQualityPenalty`（0–0.25）、`ovulationConfirmed` | 不等价。运行时是概率化的离散旗标且受档位门控，离线是确定性的连续曲线；只能保证「bad 比 mild 痛」的保序 | **只能映射方向** |
| 相位/体温/血清素 | 运行时无 `phase`、`bbtShift`、`serotoninDip` 字段；`detail` 只控制措辞，不承载相位 | `readouts.phase`、`bbtShift`、`serotoninDip`、`sleepQualityPenalty`、`ovulationConfirmed` | 运行时根本没有对应字段 | **不能映射（语义不同）** |

## 逐项说明

### hunger

运行时其实有两路 hunger，都不能直接用离线值替代：

1. `needs.hunger`（`needs.ts:13`）与 `values.hunger`。`human-values.ts:332` 里 `values.hunger = round(needs.hunger)`，是同一个数的取整，不是第二套口径。`dsh-state.ts:47,49` 把它分别写进 `state.needs.hunger` 和 `state.values.hunger`，已经对外可见。
2. `body.hungry`（`body.ts:26,65-67`）是时段枚举，和连续数值无关。

离线 `gut.hunger` 的公式在 `sim-body-digestion.mjs:176`，取值域由 `clamp01` 锁在 0–100（`sim-body-digestion.mjs:353-355` 逐分钟断言越界）。它在 `sim-body-day.mjs:419-451` 被写入 `b.readouts`，经神经内感受成为 `perceivedHunger`，再喂给 `senseBody`（`sim-body-day.mjs:457`）。九系统代表读数取的是 `gut.hunger` 与 `vagalAfferent`（`sim-body-day.mjs:1627`），不是运行时那套。

关键差异：运行时 hunger 是「锚点 + 事件账 + 流逝时间」的函数，同一锚点和事件序列必然得到同一结果，吃饭只在事件成功结束时减 55；离线 hunger 是胃肠库存的函数，受每餐碳/蛋白/脂肪、吸收速率和免疫食欲抑制影响，逐分钟变化。两者同向但不同数，且离线框架是合成验收工具、不在运行时进程里，`dsh-state.ts` 的出口拿不到 `b.gut.hunger`。因此定为「只能映射方向」，不加字段。

### period

运行时 `bodyAt()` 每天按日期哈希重算周期起点和 `day`，不存状态（ADR 0025）；`cramps` 只在经期第 1、2 天可能出现，且 `detail=false` 的档位不对外说。`regulationAt()` 的 `bodyDiscomfort()`（`regulation.ts:26-28`）会读 `cramps` 抬高 `discomfort`，但 `dsh-state.ts:81` 调用 `regulationAt()` 时只传了 needs、没传 body，所以那条路径下 `discomfort` 恒为 0，痛经并没有进入当前导出的 `arousal`。

离线 `sim-body-reproductive.mjs` 是独立的 28 天四段相位模型：`advance()` 按天推进（`sim-body-day.mjs:416` 在 `t % 1440 === 0` 时调用），`phaseOf()` 把非 28 天周期按比例缩放到 28 天口径，`cycleDayAt()` 返回整周期第几天；痛经由 PGF2a 浓度经收缩、缺血推出，是连续量。两侧连「第几天」指的是什么都不同，且离线经期外仍持续输出相位，运行时经期外 `period` 整个字段缺席。定为「不能映射（语义不同）」，不加字段。

## 现有 `bodyReadouts` 的处理

- `DshState.bodyReadouts` 目前只有 `{ arousal?: number; sleepDebt?: number }`（`dsh-link.ts:25`）。
- `arousal` 来自 `regulationAt(...).arousal`（0–1，`dsh-state.ts:81`），是运行时现算值；离线 `readouts.arousal` 是神经模型的 `s.arousal`。两者虽同为 0–1，但本次任务范围是 hunger / period，不重判 arousal。
- `sleepDebt` 在导出点拿不到（需要 `lastNight()` 的作息和聊天输入），`dsh-state.ts:77-78` 明确整个字段省略，**没有填 0**。本次保持不变。
- `sanitizeDshState()` 对 `bodyReadouts` 是整字段透传（`dsh-link.ts:209`），不逐字段校验。既然本轮不新增读数，不改动白名单或清洗逻辑。

## 验证

本轮没有代码改动，因此没有新增或删除断言，`packages/` 未动。仍按任务书第 4、5 条实跑了基线比对与全量测试，原始输出存于 `.tmp/readouts.log`（被 git 忽略）：

- `npm run baseline:fast -w @qqbot/bot`：行为基线 **39/39 逐字一致**（8 个进程，46 秒），退出码 0。
- `npm test -w @qqbot/bot`：`ℹ pass 5596`、`ℹ fail 0`，退出码 0。

提交闸门：

```
node scripts/check-submission.mjs --task .tmp/task-readouts-hunger-period.md --log .tmp/readouts.log
```
