# 2026-12-05 单写者静态闸门原型（two_writers）审计交接 — N6 别名/夹具增强

本轮只改两个文件：`scripts/check-single-writer.mjs`（加显式别名表 + 夹具/初始化分类）、本文档。**没有改任何 `scripts/sim-body-*.mjs`**（纯只读扫描）；没有 `git add` / `commit` / `push` / `checkout --`。

> 说明：本轮运行期间，另有 N1–N5 任务在并行修改 `sim-body-*.mjs`。下面所有「文件:行」均以本轮最终真跑回显为准（扫描时的活文件）；并发改动可能让行号随后漂移，判定口径不受影响。

## 本轮新口径

- 字段清单仍不手写：现场从规格 `docs/ai拟人化/身体框架/100-身体黑盒联动规格.md` 第 74–101 行的反引号 token 提取。
- **显式别名表 `ALIASES`**：规格概念名 → 代码里的真实名字，每条在脚本注释里写明证据（文件:行赋值）。别名照常过扫描，**不豁免**；命中 ≥2 个运行时写者照样报 `two_writers`（本轮 `energyWrites` 就是别名命中多写者）。
- **真没实现的 4 个单列「未实现」**：`constipation`、`ketone_level`、`respiratory_drive`、`sympathetic_adrenal`（全仓 token 0 命中），与「名字对不上」彻底分开。
- **写者键加区分能力**：键 = 文件名 + 所在函数/区段 + 接收者；每个命中点标 `运行时写入` / `测试夹具` / `初始化`。`*.test.mjs`、`test()`/`describe()`/`it()` 块、`// ---- 测试 N` 区段、`fullReserve = glucoseNewState()` 这类夹具局部，标 `测试夹具`；`newState()` / `newGlucose()` / `initial()` 等库存初值标 `初始化`。
- **判定**：只数 `运行时写入`；夹具不计；初始化仅在无运行时写入时作兜底证据；同一文件+函数内已有成员写入时，对象字面量读数归并到该键（`=读数投影`）。
- 识别四种写法不变：`x.字段 =`（含复合赋值）、`x['字段'] =`、对象字面量 `字段:`、`.set('字段', …)`。
- 扫描对象：`scripts/sim-body-*.mjs` 共 44 个文件。
- **可拦分级（退出码仍恒 0）**：`P0 可拦` = ≥2 个**运行时写入**写者（本轮 `energyWrites`）；`P1 观察` = 别名多写者含初始化/读数投影，或「名字对不上（无独立字段）」；`P2 提示` = 未实现字段、规格未给字段名的行。本版只分级不拦截。

## 本轮结果（真跑回显）

`node scripts/check-single-writer.mjs` → exit 0，输出重定向到 `.tmp/evidence-N6.log`。主表：

| 量 | 扫描名 | 写者位置（文件:行 <函数> [写者键] / 分类） | 判定 |
|---|---|---|---|
| `glucose_influx` | `glucose_influx` + `influx` | sim-body-absorption.mjs:235 <newGlucose> [字面量] [初始化] | 单一写者 |
| `water_influx` | `water_influx` + `absorbed` | sim-body-digestion.mjs:133 <fresh> [字面量]；sim-body-digestion.mjs:365 <snapPools> [字面量] | 单一写者 |
| `stoolUrgency` | `stoolUrgency` + `urge` | sim-body-digestion.mjs:302 <readouts> [字面量] | 单一写者 |
| `satiety` | `satiety` | sim-body-digestion.mjs:299 <readouts> [字面量] | 单一写者 |
| `stoolMassG` | `stoolMassG` | — —— sim-body-digestion.mjs:289-290 `urgeFromInventory()` 内联，无独立字段 | 名字对不上（无独立字段） |
| `constipation` | `constipation` | — —— 全仓 0 次命中 | 未实现 |
| `fullness` | `fullness` + `bloating` | sim-body-digestion.mjs:301 <readouts> [字面量] | 单一写者 |
| `plasmaGlucose` | `plasmaGlucose` + `glucosePool` | sim-body-glucose.mjs:169 <newState> [初始化]；:241 <advance> [st.circulation]；:258 <advance> [=读数投影] | 单一写者 |
| `liverGlycogen` | `liverGlycogen` | sim-body-day.mjs:1072 <runDayAcceptance> [fullReserve.reserve] [测试夹具]；sim-body-glucose.mjs:171 <newState> [初始化]；:242 <advance> [st.reserve]；:258 <advance> [=读数投影] | 单一写者 |
| `muscleGlycogen` | `muscleGlycogen` + `muscleGlycogenC` | sim-body-liver.mjs:231 <newState> [初始化]；:302 <advance> [st]；:366 <advance> [=读数投影] | 单一写者 |
| `ketone_level` | `ketone_level` | — —— 全仓 0 次命中 | 未实现 |
| `energy_balance` | `energy_balance` + `energyWrites` | sim-body-longitudinal.mjs:49 <顶层> [初始化]；:255 <settleActivity> [字面量]；:305 <run> [字面量:s] | 多写者(two_writers) |
| `acute` | `acute` | sim-body-choice.mjs:269,270 <顶层> [测试夹具]；sim-body-recovery.mjs:108 <stressRun> [字面量:s]；:207 <顶层> [初始化] | 单一写者 |
| `sympathetic_cardiac` | `sympathetic_cardiac` + `sympathetic_tone` + `sym` | sim-body-day.mjs:368 <stepBody>；sim-body-sensory.mjs:30 [初始化]、:200 [测试夹具]；sim-body-neural.mjs:34 <initial> [初始化]、:69/:130 [测试夹具] | 单一写者 |
| `respiratory_drive` | `respiratory_drive` | — —— 全仓 0 次命中 | 未实现 |
| `sympathetic_adrenal` | `sympathetic_adrenal` | — —— 全仓 0 次命中 | 未实现 |

脚本原样回显的覆盖率行：

```
覆盖率：共 16 个规格字段 —— 单一写者 10 / 多写者 1 / 未实现 4 / 名字对不上（无独立字段）1 / 残留找不到写者 0。
- 多写者字段：energy_balance
- 未实现字段：constipation, ketone_level, respiratory_drive, sympathetic_adrenal
- 名字对不上（无独立字段）：stoolMassG
```

### 覆盖率对比（首轮 → 本轮）

| 口径 | 单一写者 | 多写者 | 未实现 | 名字对不上（无独立字段） | 残留找不到写者 |
|---|---|---|---|---|---|
| 首轮（改名对不上/没人写之前） | 1 | 2 | 0（混在 13 个「找不到写者」里） | 0 | 13 |
| 本轮 | 10 | 1 | 4 | 1 | 0 |

变化：13 个「找不到写者」里，8 个靠别名落地为单一写者，4 个确认为真没实现，1 个（`stoolMassG`）确认为内联计算无独立字段。`liverGlycogen`、`acute` 从多写者误报改成单一写者；新增 1 个别名多写者 `energy_balance`（别名不豁免的证据）。

### 别名表（脚本内 `ALIASES`，逐条带证据）

| 规格字段 | 代码名 | 证据 |
|---|---|---|
| `glucose_influx` | `influx` | `sim-body-absorption.mjs:235` `influx: []`；`:314` `g.influx.push()` 是追加不是赋值 |
| `water_influx` | `absorbed` | `sim-body-digestion.mjs:133` `absorbed: { w: 0, … }`，水量记在 `absorbed.w` |
| `stoolUrgency` | `urge` | `sim-body-digestion.mjs:302` `urge: urgeFromInventory(s.stool)` |
| `fullness` | `bloating` | `sim-body-digestion.mjs:301` `bloating: 100*clamp01(...)` |
| `plasmaGlucose` | `glucosePool` | `sim-body-glucose.mjs:169` 初值；`:241` `st.circulation.glucosePool = newPool`；`:258` 同函数读数投影 |
| `muscleGlycogen` | `muscleGlycogenC` | `sim-body-liver.mjs:231` 初值；`:302` `st.muscleGlycogenC -= lactateMade` |
| `energy_balance` | `energyWrites` | `sim-body-longitudinal.mjs:49` INIT；`:255` `settleActivity()`；`:305` `run()` |
| `sympathetic_cardiac` | `sympathetic_tone`, `sym` | `sim-body-day.mjs:368`；`sim-body-sensory.mjs:30`；`sim-body-neural.mjs:34,130` |

## 手工 grep 交叉验证（至少两个别名）

**例 1 `plasmaGlucose` → `glucosePool`**

```
$ grep -nE '(glucosePool)[[:space:]]*[:=]' scripts/sim-body-glucose.mjs
169:    circulation: { glucosePool: P.B0 },   // 循环拥有血池
241:  st.circulation.glucosePool = newPool;
258:    poolBefore, glyBefore, glucosePool: newPool, liverGlycogen: newGly, cum,
```

`:169` 是 `newState()` 初值，`:241` 是 `advance()` 内唯一运行时写入 `st.circulation.glucosePool`，`:258` 是同函数把 `newPool` 投影到读数（归并到同一写者键）。唯一运行时写者 → 单一写者，与脚本一致。

**例 2 `stoolUrgency` → `urge`**

```
$ grep -nE '(urge|bloating)[[:space:]]*:' scripts/sim-body-digestion.mjs
301:    bloating: 100 * clamp01(s.gas / CAP.gas + Math.max(0, stomachVol - CAP.stomach) / 600),
302:    urge: urgeFromInventory(s.stool),
$ grep -nE 'urgeFromInventory|sum\(stool, SOLIDS\)' scripts/sim-body-digestion.mjs
289:export const urgeFromInventory = (stool) =>
290:  100 * clamp01((sum(stool, SOLIDS) + (stool.w || 0)) / CAP.stool);
```

`urge` 只在 `readouts()` 的 `:302` 定义一次 → 单一写者，与脚本一致。顺带确认 `stoolMassG` 没有独立字段，只是 `:290` 的内联分子。

## 「测试夹具」标注生效确认（验收项）

`liverGlycogen` 的四个命中点在脚本里分别标成：

- `sim-body-day.mjs:1072 <runDayAcceptance> [fullReserve.reserve] **[测试夹具]**` —— `const fullReserve = glucoseNewState(); fullReserve.reserve.liverGlycogen = GLU.G_MAX;` 落在 `// ---- 测试 1` 区段，是满仓对照夹具，不再当运行时第二写者。
- `sim-body-glucose.mjs:171 <newState> **[初始化]**` —— `reserve: { liverGlycogen: P.G0 }` 是库存初值；因 `:242` 已有运行时写入，按「初始化不另算写者」处理。
- `sim-body-glucose.mjs:242 <advance> [st.reserve]` —— 运行时写入，唯一写者。
- `sim-body-glucose.mjs:258 <advance> [st.reserve]=读数投影` —— 同函数把 `newGly` 投影到读数，归并到 `:242` 的写者键。

判定从首轮的「多写者(two_writers)」改为「单一写者」。同理 `acute` 的 `sim-body-choice.mjs:269,270`（顶层内联夹具）也标了 `[测试夹具]`，`sim-body-recovery.mjs:207`（顶层 `Object.freeze` 常量）标 `[初始化]`，只剩 `:108` 一个运行时写者。

## 自测与闸门回显

自测探针（沿用原始写者键口径，既有断言不删改）：

```
$ node scripts/check-single-writer.mjs | sed -n '/自测探针/,$p'
## 自测探针（非规格字段：`readouts` 验多写者，其余验单写者/别名；沿用原始写者键口径，既有断言不删改）

探针 `readouts`：写者位置 sim-body-day.mjs:285 <initialBody> [初始化]; sim-body-day.mjs:419 <stepBody> [b]；判定 多写者(two_writers)。
探针 `influx`：写者位置 sim-body-absorption.mjs:235 <newGlucose> [初始化]；判定 单一写者。
探针 `urge`：写者位置 sim-body-digestion.mjs:302 <readouts> [字面量]；判定 单一写者。
探针 `bloating`：写者位置 sim-body-digestion.mjs:301 <readouts> [字面量]；判定 单一写者。

✔ 自测通过：已知多处赋值的探针 `readouts` 被报为多写者。

pass 11 个字段有写者证据；4 个未实现；1 个名字对不上（无独立字段）；0 个残留找不到写者。
```

闸门（真跑回显，**有一个非本任务的阻断项，见下**）：

```
$ node scripts/check-submission.mjs --task .tmp/task-N6-alias.md --peers .tmp --log .tmp/evidence-N6.log --base HEAD
# 提交闸门：不通过
- 改动文件: 7 个
  - 改动 scripts/check-single-writer.mjs
  - 改动 scripts/sim-body-calibrate-watersalt.mjs
  - 改动 scripts/sim-body-circulation.mjs
  - 改动 scripts/sim-body-digestion.mjs
  - 改动 scripts/sim-body-endocrine-sweep.mjs
  - 改动 scripts/sim-body-endocrine.mjs
  - 改动 scripts/sim-body-watersalt.mjs
- 已豁免（--peers，同时段其他任务书声明的产物）: 21 个

## 阻断项
- 越界：scripts/sim-body-calibrate-watersalt.mjs 不在任务书允许范围内
GATE_EXIT=1
```

**阻断项说明**：唯一阻断来自并行任务 N5 改了 `scripts/sim-body-calibrate-watersalt.mjs`，但 N5 任务书 `ALLOW` 只写了 `scripts/sim-body-watersalt-calibrate.mjs`（文件名顺序不同），所以闸门认不出它。该文件不在本任务 ALLOW 内，本任务**未碰它**，也不去替别的任务改文件/改任务书；需 N5 自己补声明。除此之外闸门允许范围、日志证据均正常，本任务改动仅 `scripts/check-single-writer.mjs` 与本文档两个文件。

---

## 首轮记录（旧结论，仅存档，已被上文覆盖）

新增只读脚本：`scripts/check-single-writer.mjs`。首轮**未改任何已存在文件**，尤其没碰 `scripts/sim-body-*.mjs`；没有 `git add` / `commit` / `push` / `checkout --`。

首轮运行：`node scripts/check-single-writer.mjs` → exit 0，打印 71 行表格与自测段。自测输出重定向到 `.tmp/evidence-J.log`。

### 首轮主表（旧）

| 量 | 写者位置（文件:行 [写者键]） | 判定 |
|---|---|---|
| `glucose_influx` | — | 找不到写者 |
| `water_influx` | — | 找不到写者 |
| `stoolUrgency` | — | 找不到写者 |
| `satiety` | `sim-body-digestion.mjs:175` [字面量] | 单一写者 |
| `stoolMassG` | — | 找不到写者 |
| `constipation` | — | 找不到写者 |
| `fullness` | — | 找不到写者 |
| `plasmaGlucose` | — | 找不到写者 |
| `liverGlycogen` | `sim-body-day.mjs:1072` [fullReserve.reserve]；`sim-body-glucose.mjs:171` [字面量:reserve]；`sim-body-glucose.mjs:242` [st.reserve]；`sim-body-glucose.mjs:258` [字面量:<匿名字面量>] | 多写者(two_writers) |
| `muscleGlycogen` | — | 找不到写者 |
| `ketone_level` | — | 找不到写者 |
| `energy_balance` | — | 找不到写者 |
| `acute` | `sim-body-choice.mjs:269,270` [字面量]；`sim-body-recovery.mjs:108` [字面量:s]；`sim-body-recovery.mjs:207` [字面量] | 多写者(two_writers) |
| `sympathetic_cardiac` | — | 找不到写者 |
| `respiratory_drive` | — | 找不到写者 |
| `sympathetic_adrenal` | — | 找不到写者 |

首轮合计：单一写者 1 / 多写者 2 / 找不到写者 13（共 16 个规格字段）。

### 首轮「找不到写者」分类（旧，已被本轮别名表取代）

| 量 | 分类 | 代码里实际叫什么 / 依据 |
|---|---|---|
| `glucose_influx` | 名字对不上 | `influx`（`sim-body-absorption.mjs`），`push` 追加不算赋值 |
| `water_influx` | 名字对不上 | 水吸收记在 `absorbed.w`，没有 `water_influx` 字段 |
| `stoolUrgency` | 名字对不上 | `urge` |
| `stoolMassG` | 名字对不上 | 没有独立字段，内联计算 `sum(s.stool, SOLIDS) + s.stool.w` |
| `constipation` | 真的没人写 | 全仓 0 次命中 |
| `fullness` | 名字对不上 | `bloating`；口径也不同（1.2–2.0 L vs 0–100 归一化） |
| `plasmaGlucose` | 名字对不上 | `glucosePool` |
| `muscleGlycogen` | 名字对不上 | `muscleGlycogenC`（带碳单位后缀 C） |
| `ketone_level` | 真的没人写 | 全仓 0 次命中 |
| `energy_balance` | 名字对不上 | 以 `reserve` + 写者审计 `energyWrites` 实现 |
| `sympathetic_cardiac` | 名字对不上 | `sympathetic_tone` / `b.neural.sym` |
| `respiratory_drive` | 真的没人写 | 全仓 0 次命中 |
| `sympathetic_adrenal` | 真的没人写 | 全仓 0 次命中 |

首轮把 4 个真没实现的和 9 个名字对不上的混成一句「找不到写者」，本轮已按任务要求拆开。

### 首轮多写者命中的性质（旧）

- `liverGlycogen`：`sim-body-day.mjs:1072` 是满仓对照测试夹具；`sim-body-glucose.mjs:171` 是 `newState()` 里的初始化字面量。首轮脚本不区分初始化/夹具/运行时写入，因此判为多写者——本轮已修正。
- `acute`：`sim-body-choice.mjs:269,270` 与 `sim-body-recovery.mjs:207` 都是夹具/常量；运行时写入在 `sim-body-recovery.mjs:108` 的 `stressRun`。本轮已修正。

### 首轮误报与口径（旧 8 条，本轮全部保留并扩充至 14 条）

1. **写者键**：成员/计算成员/`.set()` 取赋值点左侧接收者表达式；对象字面量取最近外层绑定名，否则 `<匿名字面量>`。键带文件名前缀。
2. **同一函数内多处赋值**：键相同 → 1 个写者；≥2 个键才报 `two_writers`。
3. **不同文件同名字段但对象不同**：靠文件名区分。
4. **`Object.assign`**：属性按对象字面量扫到；目标 `t` 不解析。
5. **扫不到的写法**：解构赋值、`x[变量] =`、`Reflect.set` / `Proxy` / `structuredClone` / JSON 反序列化、跨文件别名、运行期拼出的字符串键、模板字符串键。**不假装覆盖**。
6. **「找不到写者」≠没人写**：规格用概念字段名，代码常叫别的名字——本轮已用 `ALIASES` 落地。
7. **范围**：只取规格第 74–101 行；第五节（67–73）、第八节（107–113）不在范围。
8. **退出码恒 0**：原型只输出证据，不拦截；本轮补了可拦分级但不拦截。
9–14. 本轮新增分类、夹具不计、初始化兜底、读数投影归并、别名不豁免、可拦分级，见上文「本轮新口径」与脚本输出。
