# 连续性系统第五阶段评估报告

**提交**：`16f53342`（`origin/main`）
**日期**：2026-12-13
**范围**：仅在 `experiments/continuity-lab/` 内；生产运行代码、角色资料、长期记忆、原始聊天档案、生产配置均未改动，整个目录删除即可回退。
**测试**：`node --test experiments/continuity-lab/test/*.test.mjs`，66 项全过（第四阶段 44 项未被破坏，本阶段新增 22 项），全量约 68 秒。

---

## 一、结论

| 项 | 状态 |
| --- | --- |
| D3 撤回事务崩溃安全 | 已证实：6 个崩溃点 × 真进程强杀，重启自动续做清理 |
| D9 授权状态持久化 | 已证实：A/B/C/D 四种场景均无法恢复已撤销权限 |
| D6 并发幂等写入 | 已证实：20 进程同内容只落一条，不同内容 20 条全落且编号唯一 |
| 连续 100 次随机崩溃 | 已证实：全部收尾，无遗留事务，revision 不倒退 |
| 跨机器一致性 | 未验证：只有同机多进程原型 |
| 掉电语义（写缓存丢失） | 未验证：只覆盖进程级强杀 |
| 外部动作中断 | 失败于「不可中断」：已发出的外部调用只能事后记 irreversible |
| 生产接入 / D4 记忆行为改动 | 阻塞：需用户批准 |

本阶段没有「测试失败」项；修复前复现的缺陷见第五节。

---

## 二、D3：撤回事务

### 2.1 状态机

条目可见状态：`active → revoking → withdrawn`，失败分支 `revoking → failed`。
事务状态由事件流推导，不依赖单一可变字段：

- `withdraw-intent`：意图落盘，原子地置条目 `revoking`、挂 `txid`、推进 revision。此步之后读端立即拒绝返回正文。
- `withdraw-done`：正文已销毁（密钥与密文均不存在），条目置 `withdrawn`。
- `withdraw-failed`：清理失败，条目保持不可见并记错误，等下次启动重试。

### 2.2 逐条对照

| 要求 | 实现 | 证据 |
| --- | --- | --- |
| 意图先可靠持久化 | `withdraw()` 第一步即 append intent，之后才碰密钥 | `stage5-crash` 全部崩溃点 |
| 生效后读接口立即拒绝 | 读端按 `revoking/withdrawn` 过滤，与密钥是否还在无关 | after-intent / before-key-delete |
| 密钥销毁可重复执行 | `#destroy()` 只做「存在则删」，已删即视为成功；done 按 `txid` 去重 | 六点崩溃重放 |
| 崩溃后自动发现未完成撤回 | 构造时 `#recoverPending()`：intent 集合减去 done 集合 | 同上，`pendingWithdrawals() === []` |
| 恢复继续执行清理 | 恢复时重新执行 `#destroy()` 再补 done，而非只改状态 | before-key-delete 点：重启后密钥文件消失 |
| revision 与状态一致 | intent 与 done 各推进一次；恢复补 done 也推进 | 100 次循环断言 revision 不倒退 |
| 旧缓存不因崩溃复活 | `RevisionReader` 缓存带 `rev`，遇到更旧 revision 抛 `StaleRead` | 旧缓存对象塞回新实例仍读不到正文 |

### 2.3 崩溃注入

每个崩溃点由子进程收到 `SC_CRASH_AT` 后执行 `process.kill(process.pid, 'SIGKILL')`，无 `finally`、无 flush 机会；父进程断言子进程非零退出，再新建实例检查磁盘。

| 崩溃点 | 崩溃后立即观察 | 重启恢复后 |
| --- | --- | --- |
| before-intent | 条目可见、密钥在、无 pending、revision 未变 | 同左（没有意图就不该有动作） |
| after-intent | 条目不可见、密钥可能还在 | 密钥被删、补 done、无 pending |
| after-rev | 不可见 | 同上，done 仅一条 |
| before-key-delete | 密钥在 | 密钥被删、补 done |
| after-key-delete | 密钥已不在 | 补 done |
| after-mat-delete | 密文已不在 | `open()` 抛 `content-destroyed` |

补充：撤回中途多实例同时读，两个实例都看不到正文。

### 2.4 100 次随机崩溃

同一目录连续 100 轮「提议 → 确认 → 在随机点强杀 → 重启」，六个点轮转。每轮断言：条目不可见、无 pending、revision 不倒退。最终断言：无遗留事务、可见条目为 0。

---

## 三、D9：授权持久化

- 记录落在 `auth.json`（`epoch`、`revoked`、`at`），同时追加 `auth` 事件；读取时取两者中 epoch 更大者，同 epoch 以「已撤销」为准。
- `epoch` 由「上一份记录 + 1」推出，严格单调；`acceptGrant` 对 epoch ≤ 当前值的消息直接丢弃。
- 每次写操作前重新读授权，不缓存进程内布尔值；撤销后同一实例下一次操作即被拒。
- 撤销时把已发出、无法撤回的外部动作标记为 `irreversible` 并记审计，不宣称撤销能回滚副作用。

| 场景 | 行为 |
| --- | --- |
| A 撤销授权，B 不重启继续工作 | B 的下一次写抛 `PermissionError` |
| C 在撤销后新建 | 读 auth.json 与日志均为 revoked，权限拿不回 |
| D 从旧快照恢复（快照无撤销记录） | 日志有撤销事件，重放后仍是撤销态 |
| 迟到的旧授权消息 | epoch 更小，被丢弃，撤销记录不被覆盖 |
| 重复撤销 | 幂等，epoch 继续递增，不复活 |
| 授权撤销与任务提交并发 | 撤销后提交被拒 |

---

## 四、D6：并发幂等

- 查重与写入处于同一把目录锁内；进锁后无条件从磁盘重建状态，编号取磁盘真值。
- 唯一键：`source + actor + hash(text)`；同键已存在直接返回旧记录。
- 不同来源、不同 actor 的相同内容分别记录，各自持有独立观察记录。

压测结果（20 个独立进程）：

| 场景 | 结果 |
| --- | --- |
| 同来源、同 actor、同内容并发 | 只落一条 |
| 不同来源的相同内容 | 分别记录，条数正确 |
| 同来源不同 actor 的相同内容 | 分别记录（两份观察） |
| 并发写不同内容 | 20 条全部落盘，编号 0–19 连续无重复 |

---

## 五、修复前后对比（并发编号重复）

**现象**：20 进程并发写入时，偶发两条记录拿到同一编号，并伴随丢号。

**定位**：

1. 排除锁问题——20 进程在锁内 sleep 再读写，40 行日志零冲突。
2. 调试日志显示：进锁时 `stateRev = metaRev = 5`，磁盘已有 7 条，于是跳过重建、用陈旧计数取号，两条撞号。
3. 真因：`meta.json` 用「临时文件 + rename 覆盖」写入，Windows 下目标文件正被其他进程 `readFileSync` 打开时，`rename` 间歇返回 `EPERM`。版本推进失败或滞后，导致 meta 落后于磁盘。同一轮压测中 1–3 个进程因 `EPERM` 退出。

**修复**：

- meta 改为锁内直接 `writeFileSync`；读端解析失败按「版本未知」强制重建，不会把旧状态当最新。
- 进锁后无条件重建状态，写路径编号只信磁盘；快照每 512 条一个，重建只重放一个分片，代价可控。

**修复后**：20 进程 × 4 轮全部 0 退出、编号唯一 20/20。

---

## 六、十项补充验证对照

| 项 | 结果 |
| --- | --- |
| 1. 连续 100 次随机崩溃恢复 | 通过 |
| 2. 撤回期间多实例读取 | 通过，均不可见 |
| 3. 授权撤销与任务提交并发 | 通过，撤销后提交被拒 |
| 4. 授权撤销与外部工具调用并发 | 通过，已发出动作记 irreversible |
| 5. 重复撤回 | 通过，幂等 |
| 6. 重复授权撤销 | 通过，版本单调 |
| 7. 旧快照恢复 | 通过，日志撤销记录生效 |
| 8. 旧缓存恢复 | 通过，旧缓存失效 |
| 9. 并发幂等写入 | 通过，20 进程唯一 |
| 10. 重启后状态一致性 | 通过，auth 与日志不倒退 |

---

## 七、剩余缺陷

1. `auth.json` 与日志双写非原子：极端情况下 auth.json 成功、日志未落盘，重启后取较大 epoch 仍保住撤销，但审计链缺一条，需按 auth.json 回填。
2. 恢复只在实例启动时扫一次；长期不重启的实例遇到其他进程留下的 pending，要等下一条写操作才收尾。
3. 崩溃注入不覆盖掉电导致的写缓存丢失；要覆盖需 WAL + fsync 语义，实验层未引入。
4. 外部工具调用只能事后记 `irreversible`，已产生的副作用无法回收。
5. 跨机器一致性没有真实第二台机器验证。
6. 快照为全量重写，写入量随总量线性增长；万级以上需增量快照。
7. 每次写都全量重放事件日志（有快照时只重放尾部），十万级需更细的分片元数据。

---

## 八、复现

```powershell
cd E:\qqbot-dsh-control
node --test experiments/continuity-lab/test/*.test.mjs
```

单跑：`stage5-crash.test.mjs`、`stage5-auth.test.mjs`、`stage5-concurrent.test.mjs`。

---

## 九、交付物与回退

| 交付物 | 位置 |
| --- | --- |
| 设计报告（技术版） | `docs/design/2026-12-13-continuity-stage5-report.md` |
| 本报告（审阅版） | `docs/design/2026-12-13-continuity-stage5-report-for-qingning.md` |
| 实验实现 | `experiments/continuity-lab/lib/layer2.mjs`、`lib/store2.mjs` |
| 故障注入测试 | `experiments/continuity-lab/test/stage5-crash.test.mjs` + `test/helpers/worker.mjs` |
| 授权验证 | `experiments/continuity-lab/test/stage5-auth.test.mjs` |
| 并发验证 | `experiments/continuity-lab/test/stage5-concurrent.test.mjs` |
| 第四阶段协议（含 D4 方案） | `docs/design/2026-12-13-continuity-stage4-protocol.md` |

回退：`git revert 16f53342`，或删除 `experiments/continuity-lab/`；生产无引用，无副作用。
