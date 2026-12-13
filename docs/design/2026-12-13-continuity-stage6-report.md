# 连续性系统第六阶段：最终一致性与安全边界审计

日期：2026-12-13
范围：`experiments/continuity-lab/`（实验层，不接生产）
提交：`16f53342` 之后的本阶段提交（回退见文末）

## 一、结论先行

| 分类 | 内容 |
| --- | --- |
| 已修复且验证通过 | D9 授权竞争窗口（持锁内检查、确定性屏障、20 进程并发）、D2/D3 meta 崩溃恢复（rev.log 权威、校验和、损坏重建、7 个崩溃点）、D8 外部动作事务（持久化、幂等、撤销后拒绝并记 irreversible）、锁文件残留回收、重复撤回幂等 |
| 已实现但验证不足 | 跨机一致性（仍为同机多进程）、掉电持久性（未做 fsync，未验证） |
| 尚未实现 | 增量快照、增量索引、跨机共享存储 |
| 已知限制 | 见第七节（首载全量重放、快照全量写、内存随条目线性、30s 超龄锁回收可能误抢长事务） |
| 生产接入阻塞 | `understanding.ts` 改动（D4）与生产接线均需杜旭涛点头；本阶段未碰 |

测试：`node --test experiments/continuity-lab/test/*.test.mjs`，93 项全过（原 66 项未改断言，新增 27 项）。

## 二、D9：授权检查竞争窗口

### 修复前

所有写入口在 `#mutate(fn)` 之外调用 `#assertActive()`，再进锁执行 `fn`。窗口：B 检查通过 → A 撤销 → B 取锁继续写。

### 修复后

1. `#writeTx(fn)` 唯一写事务入口：`withLock → #syncUnderLock → #assertActive → fn → #bump`。检查在锁内、紧邻写。
2. 不存在进程内授权缓存：`auth()` 每次读 `auth.json` 并与日志里的授权记录按最高 epoch 合并（同 epoch 以 revoked 为准）。
3. `revokeActor()` 走同一条写路径（`#writeTx`），撤销完成后任何后来者进锁必被拒。
4. 外部动作 `beginExternal/commitExternal` 同为持久化写事务；`commitExternal` 再查一次授权，撤销后抛 `PermissionError` 并写 `irreversible(state=may-have-executed)`，不写 `external-done`。
5. 确定性屏障：`SC_TX_PAUSE=<prefix>` 让子进程停在「取锁前」，父进程撤销后写 `<prefix>.go` 放行。测试证明放行后写入被拒且零事件落盘，而不是靠随机压力碰运气。

### 验证

`test/stage6-d9.test.mjs`（6 项）：

- 确定性窗口（暂停→撤销→放行）→ `PermissionError`、0 事件。
- 撤销前已领租约的旧任务，撤销后 `submitResult` 失败、0 结果。
- 20 写进程与撤销并发：成功数 == 落盘事件数（逐个核对）。
- 撤销后新建实例、旧实例重启均不能写。
- 撤销与外部动作提交并发：拒绝 + irreversible 一条 + 无 done。
- 重复撤销 epoch 单调；迟到旧授权被丢弃。

## 三、D2/D3：meta.json 崩溃恢复

### revision 权威

1. `rev.log`：每行 `{rev, sum}`，`sum = sha1("rev:<n>")` 前 16 位；只追加，尾部读 8KB 取最后一条有效记录。
2. `meta.json`：`{rev, sum}`，`sum` 校验；损坏（半截、校验不符、缺失）一律不用，按 `rev.log` 重建并回写。
3. 两者都缺时用条目数当下界（旧目录兼容），不会返回 0。
4. `revision()` 返回 `max(metaRev, logRev)`，重建期间也不会倒退。

### 崩溃点测试（真子进程 SIGKILL）

`SC_CRASH_AT` 覆盖：`before-meta-write`、`during-meta-write`（写半截后杀）、`after-meta-write`，配合第五阶段已有的 `before-intent`、`before-destroy`、`after-destroy` 等。`test/stage6-meta.test.mjs`（7 项）断言：

- 三种崩溃后重启：revision 不倒退、meta 被重建为带校验和的有效文件、崩溃前事件不丢、恢复后还能继续写。
- 半截 meta：从 rev.log 恢复，不把解析失败当 rev=0。
- 校验和不符：按损坏处理并重建。
- 5 个实例同时读损坏 meta：收敛到同一个非零 revision。
- meta 与 rev.log 都删：用条目数兜底，不返回 0。

### 进程崩溃 vs 掉电

- 本阶段验证的是**进程被 SIGKILL**：依赖 OS 页缓存，重启后文件内容完整到崩溃前最后一次 `write` 返回。
- **掉电**未验证：代码没有 `fsync`，掉电可能丢失最后若干条写入（meta/rev.log/分片顺序可能不一致）。恢复逻辑以 rev.log 最后有效记录为准，会出现「revision 已推进但对应事件没落盘」的空号，但不会倒退；这属于已知限制，不宣称已解决。

## 四、D8/D9：外部动作统一事务

- `beginExternal` 持久化一条 `external-begin`（含 handle），重启后 `pendingExternals()` 能列出未完成动作。
- `commitExternal` 持锁、查授权、写 `external-done` 并 `#bump`；重复提交返回同一条记录，revision 不再推进（幂等）。
- 撤销后提交：`PermissionError` + `irreversible(state=may-have-executed)`，且再次提交不产生第二条 irreversible。
- 未知 handle：`StateError`，不落记录。
- `test/stage6-external.test.mjs`（5 项）全部通过，含「进程在 begin 后被杀，重启识别 pending 并正常提交」。

## 五、安全审计清单（逐项验证实际行为）

| 审计项 | 结论 | 证据 |
| --- | --- | --- |
| 文件锁异常释放 | 已修 | 死进程锁按 pid 存活回收；30s 超龄回收；`stage6-audit`「锁回收」 |
| 多进程同时写入 | 通过 | 20 进程唯一性、连续编号；`stage5-concurrent` |
| 事件日志损坏 | 通过 | 尾部撕裂丢末行、中间已解析行保留；`stage4-adversarial` |
| 快照损坏 | 通过 | sha256 校验失败即丢弃重放；`stage6-audit` 快照损坏 + 撕裂 |
| revision 倒退 | 通过 | meta 损坏/删除后仍 ≥ 缓存值；`stage6-meta`、`stage6-audit` |
| 缓存复活 | 通过 | reader 版本失效 + 撤回后重建仍不可见；`stage6-audit` |
| 撤回事务重复执行 | 通过 | 第二次返回原 tx、不新增 intent；`stage6-audit` |
| 密钥丢失 | 通过 | 抛 `content-destroyed`，不返回空正文；`stage6-audit` |
| 备份恢复 | 通过（设计限制） | 撤回内容的哈希可识别并过滤；`stage4-adversarial` |
| 权限复活 | 通过 | 撤销后新实例/旧实例/旧快照均拒绝；`stage6-d9`、`stage5-auth` |
| 任务租约过期 | 通过 | 过期后可被新持有者领取；`stage5-auth` |
| fencing 冲突 | 通过 | 旧 token 提交 `LeaseLost`；`stage6-audit` |
| 外部动作重复执行 | 通过 | 幂等提交、重启识别 pending；`stage6-external` |
| 进程中途终止 | 通过 | 七个崩溃点真子进程强杀；`stage5-crash`、`stage6-meta` |
| 恢复时部分成功 | 通过 | intent 无 done 时重启续做清理并补 done；`stage6-audit`、`stage5-crash` |

## 六、性能回归（`bench/stage6-perf.mjs`）

造数据直写账本（跳过加密），测层本身；写入测的是完整 `appendEvent`（含加密）。

| 指标 | 1 万 | 3 万 | 10 万 |
| --- | --- | --- | --- |
| 首次加载 | 179 ms | 587 ms | 2012 ms |
| 普通读取 p50 | 1.78 ms | 1.66 ms | 1.57 ms |
| 读取 p95 | 3.29 ms | 3.91 ms | 2.25 ms |
| revision p50 | 1.16 ms | 1.41 ms | 1.17 ms |
| 单条写入 p50 | 5.7 ms | 6.6 ms | 5.8 ms |
| 批量 100 条 | 621 ms | 586 ms | 636 ms |
| 快照生成 | 63 ms | 185 ms | 511 ms |
| 磁盘 | 2.55 MB | 7.67 MB | 25.6 MB |
| RSS | 74.5 MB | 130 MB | 237 MB |

### 本阶段发现并修掉的两处退化

1. `auth()` 每次全量扫 entries → 单写随 n 线性（10k 12.8ms、30k 27.4ms）。改为 `_state.auth` 缓存 + auth.json 合并，单写降到 5.7/6.6ms。
2. 「所有分片字节求和」判据在 30k 时要 59 次 `stat`，约 12ms/次写。改为只 stat 尾分片 + 检查是否有新分片（O(1)），写路径回到常数级。

### 剩余瓶颈与优化方案（未实现）

- 首载 2s@10 万：`#loadConsistent` 读两遍求稳定，且需全量重放；方案：快照 + 尾部分片增量重放，配合「首载只读一遍、进锁再校验」。
- 快照 511ms@10 万：全量 `JSON.stringify` + sha256；方案：按分片增量快照 + 只对变更分片算哈希。
- 内存 237MB@10 万：条目全驻留；方案：只驻留索引（id→分片偏移），正文按需读。

以上都涉及正确性权衡，本阶段不做，避免为性能牺牲事务。

## 七、剩余缺陷

1. 掉电持久性未验证（无 fsync），可能出现 revision 空号，不会倒退。
2. 首载全量重放，100k 2s；快照全量写，100k 511ms；内存线性。
3. 锁回收按 30s 超龄，长事务（>30s）可能被误抢；现实写事务均 <1s。
4. `auth.json` 与日志双写非原子：极端崩溃下审计链可能缺一条授权事件（auth.json 更权威，重启合并后仍正确）。
5. 恢复只在启动/下一次写时扫 intent，长期不写的实例不会主动收尾。
6. 外部动作 irreversible 只能记录，无法撤销已发生的副作用。
7. 跨机一致性未验证，只有同机多进程。

## 八、测试与运行

```bash
node --test experiments/continuity-lab/test/*.test.mjs   # 93 项
node experiments/continuity-lab/bench/stage6-perf.mjs 10000,30000,100000
```

崩溃注入：`SC_CRASH_AT=<point>` 传给子进程，进程在指定点 `process.kill(process.pid,'SIGKILL')`。
确定性竞争：`SC_TX_PAUSE=<prefix>` 子进程停在取锁前，父进程撤销后写 `<prefix>.go`。

## 九、提交与回退

- 提交：`git log -1 --oneline` 见本阶段提交（文档与实现同一提交）。
- 回退：`git revert <commit>`；生产代码未引用实验目录，删除 `experiments/continuity-lab/` 也无副作用。
- 未触碰：生产运行代码、`understanding.ts`、角色资料、长期记忆、原始聊天档案、生产配置。
