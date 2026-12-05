# 冻结边界回归护栏交付

2026-12-05。权威清单：`docs/ai拟人化/身体框架/101-完成度对账与冻结清单.md:32-51`（她 2026-12-04 的答复：
「永远保持现状、不用再问的项」／「照这个写完就行，不用再问我」）。本次只新增
`scripts/sim-body-frozen-guard.test.mjs`，没改任何既有文件，没做 `git add`／`commit`／`push`／`checkout --`。

## 自动守住的冻结项

断言全部写在 `scripts/sim-body-frozen-guard.test.mjs`，每条断言上方注明清单行号和她的原话。

| 清单行 | 冻结项 | 守在哪里、怎么守 |
|---|---|---|
| 34 | 生殖系统整块、生殖激素耦合 | `reproReadouts()` 没有 `estrogenLevel`／`progesteroneLevel`／`setpoint`；喂入四路合成输入后状态仍没有 `gonadotropinDriveTrue`／`hpaFeedback`；`simulateMeta().pending` 和 `flags.pendingSignals` 始终是四条暂挂接口。 |
| 34 | 生殖激素耦合（占位） | 内分泌读数 `gnrh` 在应激、冷、高渗、高肾素等输入下恒为 0。 |
| 34 | 抗体/淋巴/病理分支 | `runIllness()` 输出无 `pathology`／`antibodyTiter`／`igg`；`antibody` 恒在 0–1（相对量，不是滴度）。 |
| 36 | 肌肉氧债、肌纤维、力量增益 | `adaptRun()` 状态无 `oxygenDebt`／`muscleFiber`／`strengthGain`。 |
| 36 | 胃肠盐流、钠钾氯精细子账 | 泌尿账递归键里没有 `giSaltFlux`／`sodium`／`potassium`／`chloride`。 |
| 36 | 恶心呕吐、肠道菌群、大肠细节 | 公开快照的全部递归键里没有 `vomit`／`microbiota`／`colonSegments`。 |
| 36 | 排尿烫/急、夜尿控尿 | 公开快照没有 `voidBurn`／`nocturia`。 |
| 36 | 肺泡表面积因子 | 呼吸逐秒行没有 `alveolarArea`。 |
| 36 | 月经周期本身 | `systems.生殖` 的键严格只有 `simulatedCycleDay` 和 `pain`，新增任何周期字段都会变红。 |
| 37 | 腹部/术后腹压 | 公开快照没有 `abdominalPressure`／`postOpPressure`。 |
| 37 | 性唤起生殖血流 | 公开快照没有 `arousalBloodFlow`；`genital_blood_flow` 仍留在四条暂挂接口里。 |
| 38 | 食物温度/辣/油腻触感 | 公开快照没有 `foodTemperature`／`spiciness`／`greasiness`。 |
| 38 | 气味串味、吸入温度敏感、腋下汗味 | 公开快照没有 `odorMix`／`inhaledTempSensitivity`／`underarmOdor`。 |
| 38 | 眼屎、嘴干蜕皮、耳朵堵、皮肤汗液残留 | 公开快照没有 `eyeDischarge`／`dryMouthPeeling`／`earBlockage`／`skinSweatResidue`。 |
| 38 | 月经四段激素曲线精确值 | 生殖读数无 `hormoneCurve`，公开快照无 `estrogenLevel`。 |
| 39 | 睡眠分期参数 | 公开快照没有 `sleepStage`／`N3`／`REM`／`deepSleepMin`。 |
| 41 | 皮肤油光、酒精（她的补充） | 公开快照没有 `skinOil`／`alcohol`。 |

写断言前先验证：这些键当前确实不在对应结构里，`gnrh` 为 0，`antibody` 在 0–1，
`systems.生殖` 恰好两个键。所以只要有人把对应功能接进读数或状态，断言就会失败。

## 没能自动守的语义项

101:35 原话「体温偏离感知、呼吸不觉察、消化无感觉、免疫不发烧」没有写成断言，理由已写在测试文件头：

- **体温偏离感知**：说的是她主观上觉不觉出体温偏了。`coreTemp` 是算出来的温度值，不是「被感知到的偏离」；
  没有字段能表示「她注意到了」，实现变了也没有可判定的结构差异。
- **呼吸不觉察**：`spo2`／`paCO2`／`tidal` 是血气与通气读数，`breathlessness` 是既有呼吸困难代理，
  都不是「她是否觉察到呼吸」。
- **消化无感觉**：`hunger` 是允许保留的单链读数；「无内脏感觉」是对体验的描述，不是某个字段的缺失。
- **免疫不发烧**：`tempTarget`／`coreTemp` 是病程驱动的体温目标，模型里没有「发烧」这个主观标签；
  发烧与否是对曲线的语义解释。

这四条只能由人按 101:35 的原话评审。

## 自测：断言确实会变红

把 `assert.equal(endocrine.gnrh, 0, …)` 的期望故意改成 `1`，跑一次；改回 `0` 再跑一次。
两次原始回显如下。

### 第一次（故意改错，exit 1）

```text
✖ 101:34 生殖整块与生殖激素耦合没有进入读数 (1.1645ms)
✔ 101:34 抗体、淋巴与病理分支只保留相对量占位 (0.1315ms)
✔ 101:36 肌肉、消化、泌尿与呼吸的冻结项没有顺手实现 (0.6179ms)
✔ 101:37-38 腹压、感官与月经激素曲线冻结项没有进入公开读数 (0.1373ms)
✔ 101:39 睡眠分期参数没有进入公开读数 (0.0884ms)
✔ 101:41 她补充的皮肤油光与酒精不单独建模 (0.0841ms)
ℹ tests 6
ℹ suites 0
ℹ pass 5
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 149.93

✖ failing tests:

test at scripts\sim-body-frozen-guard.test.mjs:79:1
✖ 101:34 生殖整块与生殖激素耦合没有进入读数 (1.1645ms)
  AssertionError [ERR_ASSERTION]: 内分泌的生殖轴占位仍恒为 0
  
  0 !== 1
  
      at TestContext.<anonymous> (file:///E:/qqbot-dsh-control/scripts/sim-body-frozen-guard.test.mjs:87:10)
      at Test.runInAsyncScope (node:async_hooks:226:14)
      at Test.run (node:internal/test_runner/test:1382:25)
      at Test.start (node:internal/test_runner/test:1242:17)
      at startSubtestAfterBootstrap (node:internal/test_runner/harness:387:17) {
    generatedMessage: false,
    code: 'ERR_ASSERTION',
    actual: 0,
    expected: 1,
    operator: 'strictEqual',
    diff: 'simple'
  }
```

### 第二次（改回 0，exit 0）

```text
✔ 101:34 生殖整块与生殖激素耦合没有进入读数 (2.0217ms)
✔ 101:34 抗体、淋巴与病理分支只保留相对量占位 (0.1669ms)
✔ 101:36 肌肉、消化、泌尿与呼吸的冻结项没有顺手实现 (0.5858ms)
✔ 101:37-38 腹压、感官与月经激素曲线冻结项没有进入公开读数 (0.188ms)
✔ 101:39 睡眠分期参数没有进入公开读数 (0.1043ms)
✔ 101:41 她补充的皮肤油光与酒精不单独建模 (0.0795ms)
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 182.638
```

## 闸门

`node scripts/check-submission.mjs --task .tmp/task-D-frozen.md --peers .tmp --log .tmp/job-D.log --base HEAD`
退出 **0**，阻断项「无」。两条需人工确认：新增测试文件未跟踪读不到 diff（已在上面逐项列出断言所在行）；
`.tmp/job-D.log` 由本次 CodeBuddy 会话自身的输出重定向占用，闸门读到时还是空的，真实回显以本节自测为准。

复跑：`node --test scripts/sim-body-frozen-guard.test.mjs`。
