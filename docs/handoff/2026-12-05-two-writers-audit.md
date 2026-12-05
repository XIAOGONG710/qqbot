# 2026-12-05 单写者静态闸门原型（two_writers）审计交接

新增只读脚本：`scripts/check-single-writer.mjs`。**未改任何已存在文件**，尤其没碰 `scripts/sim-body-*.mjs`；没有 `git add` / `commit` / `push` / `checkout --`。

运行：`node scripts/check-single-writer.mjs` → exit 0，打印 71 行表格与自测段。自测输出重定向到 `.tmp/evidence-J.log`。

## 方法与范围

- 字段清单不手写：现场从规格 `docs/ai拟人化/身体框架/100-身体黑盒联动规格.md` 第 74–101 行（六、七两节写者表）的反引号 token 提取。
- 排除项逐条留痕：文档链接 `消化系统/02`、函数调用 `defecate()`、验收门诊断术语 `two_writers`（理由见脚本「被排除的反引号 token」）。
- 扫描对象：`scripts/sim-body-*.mjs` 共 44 个文件。
- 识别四种写法：`x.字段 =`（含复合赋值）、`x['字段'] =`、对象字面量 `字段:`、`.set('字段', …)`。
- **写者键** = 文件名 + 赋值目标接收者表达式（字面量用最近的外层绑定名）。同一键多处赋值算 1 个写者；≥2 个键才报 `two_writers`。

## 扫描结果（主表）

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

合计：单一写者 1 / 多写者 2 / 找不到写者 13（共 16 个规格字段）。

规格第 83、84、85、95、96、97、98、100、101 行只有自然语言写者归属，没有反引号字段名，按任务要求列为「规格未给字段名」，不强猜。

## 「确实单一写者」例子（3 个，手工 grep 交叉验证）

脚本判定之外的独立核对，命令与回显如下。

**例 1 `satiety`（规格字段本名）**

```
$ grep -rnE '(^|[^A-Za-z0-9_])satiety[[:space:]]*:' scripts/sim-body-*.mjs
scripts/sim-body-digestion.mjs:175:    satiety: 100 * clamp01(0.6 * fill + 0.4 * load),
```
唯一赋值点 → 单一写者，与脚本一致。

**例 2 `influx`（规格 `glucose_influx` 在代码里的名字）**

```
$ grep -rnE '(^|[^A-Za-z0-9_])influx[[:space:]]*:' scripts/sim-body-*.mjs
scripts/sim-body-absorption.mjs:194:    influx: [], // 每分钟进血 (g)
```
唯一赋值点 → 单一写者，与脚本一致（`g.influx.push(...)` 是追加，不是赋值）。

**例 3 `urge`（规格 `stoolUrgency` 在代码里的名字）**

```
$ grep -rnE '(^|[^A-Za-z0-9_])urge[[:space:]]*:' scripts/sim-body-*.mjs
scripts/sim-body-digestion.mjs:178:    urge: 100 * clamp01((sum(s.stool, SOLIDS) + s.stool.w) / CAP.stool),
```
唯一赋值点 → 单一写者，与脚本一致。

（补充例：`bloating` 在 `sim-body-digestion.mjs:177` 也是唯一赋值点，脚本同样判为单一写者。）

## 「找不到写者」逐个说明

「名字对不上」= 概念在代码里存在但用了别的字段名；「真的没人写」= 全仓 `sim-body-*.mjs` 连 token 都没有，也没有对应字段。

| 量 | 分类 | 代码里实际叫什么 / 依据 |
|---|---|---|
| `glucose_influx` | 名字对不上 | `influx`（`sim-body-absorption.mjs:194` 唯一赋值，`:273` 用 `push` 追加） |
| `water_influx` | 名字对不上 | 水吸收记在 `absorbed.w` / `flow.absorb.w`（`sim-body-absorption.mjs:61,134`；`sim-body-day.mjs:584`），没有 `water_influx` 字段 |
| `stoolUrgency` | 名字对不上 | `urge`（`sim-body-digestion.mjs:178`） |
| `stoolMassG` | 名字对不上 | 没有独立字段，`sim-body-digestion.mjs:178` 直接内联计算 `sum(s.stool, SOLIDS) + s.stool.w` |
| `constipation` | 真的没人写 | 全仓 0 次命中；没有便秘标志位 |
| `fullness` | 名字对不上 | `bloating`（`sim-body-digestion.mjs:177`）；且口径不同：规格是 1.2–2.0 L，代码是 0–100 归一化读数 |
| `plasmaGlucose` | 名字对不上 | `glucosePool`（`sim-body-glucose.mjs:169,241,258`） |
| `muscleGlycogen` | 名字对不上 | `muscleGlycogenC`（`sim-body-liver.mjs:231,302-303`），带碳单位后缀 C |
| `ketone_level` | 真的没人写 | 全仓 0 次命中；酮体读数未实现 |
| `energy_balance` | 名字对不上 | 以统一能量库存 `reserve` + 写者审计 `energyWrites` 实现（`sim-body-longitudinal.mjs:49,255,305`），无 `energy_balance` 字段 |
| `sympathetic_cardiac` | 名字对不上 | 交感张力以 `sympathetic_tone` / `b.neural.sym` 出现（`sim-body-day.mjs:368,575`），无该字段名 |
| `respiratory_drive` | 真的没人写 | 全仓 0 次命中 |
| `sympathetic_adrenal` | 真的没人写 | 全仓 0 次命中 |

「真的没人写」的 8 个字段 token 命中数核对回显：

```
$ for k in water_influx stoolMassG constipation ketone_level energy_balance sympathetic_cardiac respiratory_drive sympathetic_adrenal; do n=$(grep -rniE "$k" scripts/sim-body-*.mjs | wc -l); echo "$n  $k"; done
0  water_influx
0  stoolMassG
0  constipation
0  ketone_level
0  energy_balance
0  sympathetic_cardiac
0  respiratory_drive
0  sympathetic_adrenal
```

注：`water_influx` 和 `energy_balance` 名字对不上但概念以别的字段存在，上表已分别给出别名，不把 0 命中直接当作「没人写」。

## 多写者命中的性质

- `liverGlycogen`：`sim-body-day.mjs:1072` 是满仓对照测试夹具（`const fullReserve = glucoseNewState(); fullReserve.reserve.liverGlycogen = GLU.G_MAX;`），不是运行时第二写者；`sim-body-glucose.mjs:171` 是 `newState()` 里的初始化字面量。脚本不区分初始化/夹具/运行时写入，因此这条**可能是误报**，需要人工判读，正是「只报不改」的意义。
- `acute`：`sim-body-choice.mjs:269,270` 与 `sim-body-recovery.mjs:207` 都是测试夹具/常量；运行时写入在 `sim-body-recovery.mjs:108` 的 `stressRun`。同样按写者键机械上报。
- 自测探针 `readouts`：`sim-body-day.mjs:285` 对象字面量 + `:419` `b.readouts = {...}`，确认能被报成多写者。

## 误报与口径（与脚本内注释一致）

1. **写者键**：成员/计算成员/`.set()` 取赋值点左侧接收者表达式；对象字面量取最近外层绑定名（本行及前 3 行 `名字 = {` / `名字: {`），否则 `<匿名字面量>`。键一律带文件名前缀：不同文件同名接收者算不同写者。
2. **同一函数内多处赋值**：键相同 → 1 个写者，不报多写者；≥2 个不同键才报 `two_writers`。
3. **不同文件同名字段但对象不同**：靠键里的文件名区分，不会误合并成单一写者。
4. **`Object.assign`**：`Object.assign(t, { 字段: ... })` 的属性按对象字面量扫到；目标 `t` 不解析，不当作写者键。
5. **扫不到的写法**：解构赋值（`const { 字段 } = x` 是读不是写）；`x[变量] = ...`（键是变量）；`Reflect.set` / `Proxy` / `structuredClone` / JSON 反序列化；跨文件 re-export 的对象别名；运行期拼出的字符串键；模板字符串键。**不假装覆盖**。
6. **「找不到写者」≠没人写**：规格用概念字段名，代码常叫别的名字（见上表）。原型严格按规格字面量匹配，不做同义词推断。
7. **范围**：只取规格第 74–101 行；第五节（67–73）、第八节（107–113）不在本次范围。
8. **退出码恒 0**：原型只输出证据，不拦截；把它变成门禁是后续 R 的事。

## 自测与闸门回显

自测探针（非规格字段，验证多写者能被报出）：

```
$ node scripts/check-single-writer.mjs | sed -n '/自测探针/,$p'
## 自测探针（非规格字段：`readouts` 验多写者，其余验单写者/别名）

探针 `readouts`：写者位置 sim-body-day.mjs:285 [sim-body-day.mjs::字面量:<匿名字面量>]; sim-body-day.mjs:419 [sim-body-day.mjs::b]；判定 多写者(two_writers)。
探针 `influx`：写者位置 sim-body-absorption.mjs:194 [sim-body-absorption.mjs::字面量:<匿名字面量>]；判定 单一写者。
探针 `urge`：写者位置 sim-body-digestion.mjs:178 [sim-body-digestion.mjs::字面量:<匿名字面量>]；判定 单一写者。
探针 `bloating`：写者位置 sim-body-digestion.mjs:177 [sim-body-digestion.mjs::字面量:<匿名字面量>]；判定 单一写者。

✔ 自测通过：已知有多处赋值的探针 `readouts` 被报为多写者。

pass 3 个字段有写者证据；13 个找不到写者。
```

闸门：

```
$ node scripts/check-submission.mjs --task .tmp/task-J-singlewriter.md --peers .tmp --log .tmp/evidence-J.log --base HEAD
# 提交闸门：通过

- base: HEAD
- 允许范围: scripts/check-single-writer.mjs, docs/handoff/2026-12-05-two-writers-audit.md, scripts/sim-feel-map.mjs, docs/handoff/2026-12-05-feelmap.md, docs/handoff/2026-12-05-scenario-pick-audit.md, docs/handoff/2026-12-05-appearance-inputs.md, scripts/sim-body-frozen-guard.test.mjs, docs/handoff/2026-12-05-frozen-guard.md, scripts/sim-body-conservation-crosscheck.mjs, docs/handoff/2026-12-05-conservation-crosscheck.md, scripts/sim-body-endocrine-sweep.mjs, docs/handoff/2026-12-05-endocrine-sensitivity.md, docs/handoff/2026-12-05-r1-r8-audit.md, docs/handoff/2026-12-05-minute-rounding-gap.md
- 改动文件: 2 个
  - 新增 docs/handoff/2026-12-05-two-writers-audit.md
  - 新增 scripts/check-single-writer.mjs
- 已豁免（--peers，同时段其他任务书声明的产物）: 12 个

## 阻断项
- 无

## 需人工确认
- 无
GATE_EXIT=0
```

改动文件仅 2 个，都在本任务 ALLOW 内；`.tmp/evidence-J.log` 与任务书被 `.gitignore` 的 `.tmp/` 规则忽略，不进提交。
