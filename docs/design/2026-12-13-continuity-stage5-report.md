# 连续性事务安全与权限持久化 —— 第五阶段报告

日期：2026-12-13
范围：只在 `experiments/continuity-lab/` 内改动，生产代码、角色资料、长期记忆、聊天档案、生产配置均未触碰。
测试：`node --test experiments/continuity-lab/test/*.test.mjs`，66 项全过（第四阶段 44 项 + 本阶段 22 项），全量约 68 秒。

## 一、结论

已证实：

1. 撤回改成「先落意图、再删正文、最后记完成」的事务，六个崩溃点全部用真子进程强制终止验证，重启后自动续做清理，没有遗留事务。
2. 连续 100 次随机崩溃点循环，每次重启都能收尾，revision 不倒退，最终无待恢复事务。
3. 撤回意图落盘后，读端立刻拒绝，不依赖密钥是否已删；多实例读同样立刻不可见。
4. 授权状态落成可版本化记录，epoch 单调递增；A 撤销后 B 不重启、C 新建、D 旧快照恢复，三种情况都拿不回旧授权。
5. 旧授权消息（epoch 更小）不会覆盖撤销记录。
6. 重复撤回、重复撤销都幂等，版本只前进不后退。
7. 并发幂等：20 个独立进程写同来源、同 actor、同内容，只落一条；不同内容 20 条全部落盘、编号连续无重复。
8. 修掉了一个第四阶段没暴露的并发缺陷：Windows 上 meta 的 tmp+rename 覆盖被读端占用时偶发 `EPERM`，导致版本推进失败、写端用陈旧计数产生重复编号。改法见第五节。

未验证：

- 跨机器一致性仍只有同进程/多进程同机原型，没有第二台机器做真实分布式验证。
- 崩溃注入只覆盖进程级 `SIGKILL`（`taskkill /F`），没有覆盖断电、磁盘写缓存丢失这类掉电语义。
- 授权撤销与「进行中的外部工具调用」只能事后记 `irreversible`，无法真正中断已经在外部系统执行的动作。

失败：本阶段没有失败的验证项；修复前的复现见第五节「修复前后对比」。

阻塞：

- D4（生产 `understanding.ts` 的撤回改墓碑、去掉 100 条截断、文件加 revision）仍只有方案，需要用户点头才能动生产。
- 生产接入（把实验层接进 `packages/bot`）按本阶段边界不做。

## 二、D3：撤回事务

### 状态机

条目上的可见状态：`active → revoking → withdrawn`；失败分支 `revoking → failed`。
事务状态由事件流决定，不靠单一可变字段：

- `withdraw-intent`：意图落盘，同一次写入里把条目置 `revoking`、挂上 `txid`、推进 revision。这一步之后读端立即拒绝。
- `withdraw-done`：正文已销毁（密钥与密文都不在），条目置 `withdrawn`。
- `withdraw-failed`：清理失败，条目保持不可见并记错误，等下一次启动重试。

要求逐条对应：

1. 意图先持久化：`withdraw()` 第一步就是 append `withdraw-intent`，之后才碰密钥。
2. 生效即拒绝：读路径按 `revoking/withdrawn` 过滤，不等清理完成；密钥还在也读不出。
3. 密钥销毁可重复执行：`#destroy()` 只做「存在则删」，密钥已删、密文已删都当作成功；重放 done 不重复记账（按 `txid` 去重）。
4. 崩溃自动发现：实例启动时 `#recoverPending()` 扫 `withdraw-intent`，减去已有 `withdraw-done` 的 `txid`，剩下的就是要续做的事务。
5. 恢复继续清理：恢复不是只改状态，而是重新执行 `#destroy()`，再补 `withdraw-done`；删除本身幂等，重复执行安全。
6. revision 与状态一致：意图与完成各推进一次 revision；恢复补 done 也推进；读端按 revision 判缓存新旧。
7. 旧缓存失效：`RevisionReader` 带 `rev`，读到比缓存旧的 revision 直接抛 `StaleRead`，不会回退到旧正文；测试里把崩溃前的缓存对象塞回新实例，仍拿不到旧内容。

### 崩溃点与结果

六个注入点，全部由子进程收到 `SC_CRASH_AT` 后调用 `process.kill(process.pid, 'SIGKILL')` 自我终止（Windows 上等价于强制终止，无 finally、无 flush 机会）：

| 崩溃点 | 位置 | 重启后观察 |
| --- | --- | --- |
| before-intent | 意图写入前 | 条目仍可见、密钥仍在、无待恢复事务、revision 未变 |
| after-intent | 意图落盘后 | 条目不可见、密钥可能还在但重启后被删、无遗留事务 |
| after-rev | revision 推进后 | 同上，done 只补一条 |
| before-key-delete | 删密钥前 | 崩溃时密钥在；重启后被删 |
| after-key-delete | 删密钥后 | 崩溃时密钥已不在；重启后补 done |
| after-mat-delete | 删密文后 | 重启后 `open()` 抛 `content-destroyed` |

另有两条：崩溃后旧缓存不得复活；多实例在撤回中途同时读，都看不到正文。

## 三、D9：授权持久化

- 授权记录写成 `auth.json`（`epoch`、`revoked`、`at`）并同步追加 `auth` 事件；两者取 `epoch` 更大的那份，日志里 epoch 相同则取撤销优先。
- `epoch` 由「上一份记录的 epoch + 1」推出，单调递增；迟到的旧消息 epoch 更小，直接丢弃。
- 每次写操作前都重新读授权（不缓存进程内布尔值），撤销后同一实例的下一次操作即被拒。
- 撤销时记一条 `auth` 事件，并在审计里标注「已发出但无法撤回的外部动作」，不把「撤销成功」写成对所有副作用的保证。

四种场景实测：

| 场景 | 结果 |
| --- | --- |
| A 撤销，B 不重启继续写 | B 下一次写抛 `PermissionError` |
| C 在撤销后新建 | 读 auth.json / 日志都得到 revoked，拿不回权限 |
| D 从旧快照恢复（快照里没撤销记录） | 日志有撤销事件，重放后仍是撤销态 |
| 迟到旧授权消息（epoch 更小） | 被丢弃，撤销记录不被覆盖 |

## 四、D6：并发幂等

- 查重与写入在同一把目录锁内完成；进锁后无条件从磁盘重建状态（见第五节），`n` 取磁盘真值。
- 唯一键：`source + actor + hash(text)`；同键已存在直接返回旧记录，不追加。
- 不同来源、不同 actor 分别记录，各自拿到独立观察记录。
- 20 个并发进程压测：同内容只落一条；不同内容 20 条全落、编号 0–19 连续无重复，跑 4 轮结果一致。

## 五、修复前后对比（并发编号重复）

现象：第四阶段实现下，20 个进程并发写，偶发两条拿到同一个 `n`（例如 12 条里出现 9、9；20 条里出现 6、6），并且丢号。

定位过程：

1. 先排除锁：两个探针脚本用 20 个进程在锁内 sleep 再读写，40 行日志零冲突，锁本身互斥成立。
2. 加调试日志看到形态：进锁时 `stateRev = metaRev = 5`，但磁盘已有 7 条，于是跳过重建、用陈旧计数取 `n`，两条撞号。
3. 真因：`#writeMeta` 用「临时文件 + rename 覆盖」写 `meta.json`，Windows 下目标文件正被另一个进程 `readFileSync` 打开时，`rename` 间歇返回 `EPERM`。版本推进因此失败或滞后，meta 落后于磁盘条目。同一轮压测里能看到 1–3 个进程以 `EPERM` 退出。

修复：

- `#writeMeta` 改为直接 `writeFileSync(metaPath)`。所有写者都在锁内，不会互相覆盖；读端可能读到半截，`#meta()` 把解析失败当成「版本未知」并强制重建，不会把旧状态当最新。这样也不再触发 Windows 的 rename 占用问题。
- `#mutate` 进锁后无条件重建（`new ShardedStore` + `#buildState`），不再用「revision 相等」提前返回；写路径的编号只信磁盘。快照每 512 条一个，重建只重放一个分片，代价可控。

修复后：20 进程 × 4 轮，全部 0 退出、编号唯一 20/20；再跑一轮同样全部成功。

## 六、交付物对照

| 交付物 | 位置 |
| --- | --- |
| 第五阶段设计报告 | 本文件 |
| 修复后的实验实现 | `experiments/continuity-lab/lib/layer2.mjs`、`experiments/continuity-lab/lib/store2.mjs` |
| 故障注入测试 | `experiments/continuity-lab/test/stage5-crash.test.mjs` |
| 多进程测试结果 | 同上 + `experiments/continuity-lab/test/stage5-concurrent.test.mjs`，第四节的数字 |
| 授权持久化验证 | `experiments/continuity-lab/test/stage5-auth.test.mjs` |
| 并发幂等性验证 | `experiments/continuity-lab/test/stage5-concurrent.test.mjs` |
| 修复前后对比 | 第五节 |
| 剩余缺陷清单 | 第七节 |
| Git 提交与回退 | 第八节 |

## 七、剩余缺陷

1. `auth.json` 与日志双写不是原子事务：极端情况下 auth.json 写成功、日志没落盘，重启后取两者较大 epoch 仍能保住撤销，但审计链会缺一条，需要按 `auth.json` 回填。
2. 恢复只在本实例启动时扫一次；长期不重启的实例遇到别的进程崩溃留下的 pending，要等下一条写操作或显式调用 `#recoverPending` 才收尾。
3. 崩溃注入是进程级强杀，不覆盖掉电导致的写缓存丢失；要覆盖得靠 WAL + fsync 语义，实验层没有引入。
4. 外部工具调用只能事后记 `irreversible`，已经在外部系统产生的副作用无法回收。
5. 跨机器一致性没有真实第二台机器验证。
6. 快照仍是全量重写，写入量随总量线性增长（读已优化到常数级尾部重放），万级以上要考虑增量快照。
7. `#buildState` 每次写都全量重放事件日志（有快照时只重放尾部），十万级需要更细的分片元数据。

## 八、提交与回退

- 改动只在 `experiments/continuity-lab/`；实验目录可整体删除回退到第四阶段。
- 本轮不接生产；D4 方案在 `docs/design/2026-12-13-continuity-stage4-protocol.md`，等用户点头再动 `understanding.ts`。
- 回退步骤：`git revert <第五阶段提交>`，或删除 `experiments/continuity-lab/` 目录并恢复第四阶段文件；生产代码无引用，回退无副作用。
