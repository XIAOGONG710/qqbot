# ADR 0355：世界账的单写者闸门——写路径共用一把进程间租约，读不占

- 状态：**已落地（本机 `packages/world/`）**，还没接宿主；接线时按本文件的用法接
- 日期：2026-12-09
- 关联：ADR 0354（世界模块，第九批留下「接线前必须立单写者」，`src/store/journal.ts:13` 那条注释引的就是本文件）、
  ADR 0027（旧世界回写走 SQLite 事务，在 `packages/bot`，本文件不改它）、
  `packages/bot/src/platform/lock.ts`（同机独占的既有先例，本文件沿用它的判据而非另起一套）
- 取证：`.tmp/world-b11/01/`（写入面与既有独占）、`.tmp/world-b11/02/`（方案对照 + 性能账 + 孪生测试 10/10）、
  `.tmp/world-b11/probe-kill.mjs`（真子进程强杀接管，原始输出贴在下面）

## 起因

`packages/world` 从第一批起就假设「单宿主单写者」，但这个假设没立成闸门，第九批之前也没人量过代价。两处现场：

- `src/store/journal.ts` 的 `fileJournal` 只有一个裸 `appendFile`。追加本身是原子的
  （双进程各 append 1000 行 ×3 轮：2000 行、0 撕裂、0 坏行），但**行原子 ≠ 操作原子**：
  判重是「读全账 → 跨 await → 写」，两个写者能各读到「还没写过」而各记一条；多条一次写会按行交错（实测 `interleaved=true`）。
- `src/api/world.ts` 的 `advance()` 每推一段写 2 行（tick + 规则事件）、每步读全账；账本只追加、永不清理。
  宿主接两个（QQ 侧、桌面侧），或 CLI 和常驻进程同时跑，就是双写。

上一批派出去的性能探针报「34 字节/行、35 万行 13ms」，我自己另一份报「每推进写 14 行」——**两组都和真账本对不上**，
所以这批先自己把数量了一遍（脚本与输出在 `.tmp/world-b11/02/`）：

- 真账本 `packages/world/.tmp/world/journal.jsonl`：**34 行**、均值 **141.9 字节/行**、最长 197 字节。
  那句「34 字节/行」是把**行数**读成了**行宽**：一条 tick 落盘是 35 字节（含换行），账本均值是它的四倍。
- 读一天：全账 0.2ms、下推 0.2ms（省 0%）；造 35 万行：全账 54.8ms、下推 54.2ms（省 1.1%）。
  `readRange` 就是 `(await this.readAll()).filter(r => r.at >= from)`（`src/store/journal.ts:53-55`），字节下推是纸面收益。
- 加锁代价（同一文件 append 1000 行）：裸写 1639ms；**逐行一把锁 76593ms（47×）**；整段长持有一把锁 2900ms（1.77×）。
  结论很硬：闸门必须罩住**整次操作**，绝不能一把一把罩单行。

## 决定

**方案 B + D：一次写操作 = 一把异步独占租约（罩住「读 → 判重 → 写」整段），配进程内与跨进程双向 fencing，只闸写入路径。**
新文件 `packages/world/src/store/writer-gate.ts`（导出 `fileWriterGate` / `WriterGate` / `WriterLease` / `LeaseBusyError` / `decideTakeover` / `heartbeatFresh` / `lockFileExists`）。

1. **只闸写，读不占租约。** `window()` / `log()` / `past()` / `candidates()` / `replay()` / `health()` 照常读。
   代价说清楚：读到的可能是「半件事」——tick 落了、它引出的事件还没落。世界的事件本来就是各自成立的断面，
   这比给读路径也加锁便宜得多。
2. **写路径整体罩住**：`advance`（含它内部的每步写）、`observe`、`markSeen`、CLI 的 `main()` 各一把独占，
   统一走 `World.writing()`（`src/api/world.ts:114`）——`this.gate ? this.gate.exclusive(fn) : fn()`。
   `gate` 不传（或 `null`）时行为与从前逐字一致，也不会凭空造 `.lock`；world 的测试默认不接闸门。
3. **锁文件 `writeFileSync(..., { flag: 'wx' })` 原子独占创建**（`writer-gate.ts:245`），
   内容 `{pid, token, epoch, acquiredAt}`（`:92-97`），`token` 每次拿到新发、`epoch` 是第几任持有者。
   只认 `EEXIST` 是「已被占」（`:147-149`），其它错误照抛——不把权限、磁盘问题当成「有人持锁」。
   默认路径 `<账本>.lock`，可用 `opts.lockPath` 覆盖（`:200`）。
4. **心跳单独一个文件** `<锁>.hb`，内容 `{pid, token, at}`，由闸门自己用 `setInterval` 写（`:357-361`，`timer.unref()`）。
   不做「持有打开的锁文件句柄」那种保活：Windows 上只要有人开着句柄，别人 `rename`/`delete` 就 EPERM
   （`packages/bot/src/platform/lock.ts:56-62` 已踩过）。心跳写失败不当写失败（`:217-219`），只让接管慢一点。
5. **接管判据是纯函数**（`decideTakeover` `:185-196`，配 `heartbeatFresh` `:169-179`），保守方向是「宁可慢，不双写」：
   - 心跳距今 ≤ `LEASE_STALE_MS` → `fresh`，**不接管**；
   - 心跳超过 `LEASE_STALE_MS` 没更 → `stale`，接管；
   - 心跳落在未来超过 `LEASE_FUTURE_SKEW_MS` → `future`（时钟回拨/没对时），接管，别让锁永久占死；
   - 没有心跳文件或读不出 → `absent`，**只在持有进程 PID 已死时**接管（判进程活着用 `kill(pid, 0)`，拿到 EPERM 也算活着，`:157-166`）。
   - 锁里 PID 就是本进程时不看 `isAlive`，看内存表里有没有活动持有者（`:258-259`）：表里有 = 同进程另一条链还持着，不接管；
     表里没有 = 本进程上次崩了留下的死锁，接管。接管时 `epoch = 上一任 + 1`，`token` 新发（`:256`）。
6. **接管前把旧锁原子改名留痕**，不删：`renameSync(lockPath, "<lock>.retired.<时间>.<uuid>")`（`:223-235`）。
   `EPERM/EBUSY/EACCES`（Windows 句柄未释放、杀软扫盘，实测撞过一次）按 `[20, 60, 180, 400]ms` 退避重试；
   退避完还是占用就**放弃接管并抛错**——抢一把半成的锁比慢一步危险。
7. **fencing 两道**：
   - 同进程：`exclusive` 里再调 `exclusive` 复用同一 token（靠 `AsyncLocalStorage` 的调用链可见性 `:125`，CLI 罩整段就用这个）；
     同进程另一条**独立**调用链想并行写，直接抛「这个进程里已经有一路在写这本账，不许并行」（`:329-334`）——排队会把读-判-写的交错藏起来，宁可炸在眼前。
   - 跨进程：写前 `assertHeld()`（`:304-320`）重新读锁文件比 token，`fileJournal(path, gate)` 在 `appendFile` 前调它（`src/store/journal.ts:30`）。
     锁被外部删掉、被接管、或自己已释放之后再写，一律抛错、这一笔不落地。
     剩下的缝只有一处：`assertHeld()` 与 `appendFile` 之间的微小窗口，账本没 fsync 也没偏移量校验，做不到严丝合缝，记在下面「悬着的事」。
8. **默认值**（`writer-gate.ts:30-38`，对齐 `lock.ts` 的 `HEARTBEAT_STALE_MS = 3 * 60_000`）：
   `LEASE_HEARTBEAT_MS = 30_000`、`LEASE_STALE_MS = 180_000`、`LEASE_FUTURE_SKEW_MS = 5_000`、`LEASE_WAIT_MS = 5_000`、`BACKOFF_MS = [20, 60, 180, 400]`。
   等锁最多 `LEASE_WAIT_MS`，超时抛 `LeaseBusyError`，消息直接给运维口径：「这本账正被另一个进程写着（PID …，锁 …）。等满 …ms 没让出来；确认它已经停了的话，删掉 <锁> 再试」（`:341-349`）。
9. **锁的实现不许调她自己的时钟模块**（`docs/ai拟人化/时间模块.md:140` 第 7 条，避免循环）：这里只用注入的 `now()`（默认 `Date.now`），只用于超时判定。

## 顺手修掉的一处既有错误行为

`markSeen` 的注释写着「同一组 id 标两次，不会多长出一行」，但原代码只在**读的时候**用 `Set` 去重（`seenIdsOf`），
写的时候照抄一行——注释与行为不符，第十一批的测试也没抓到（它只断言读回来的结果）。现在改成写时判重：
`recordsForDedupe`（`src/api/world.ts:247-257`）从事件 id 的 `YYYY-MM-DD|` 前缀取最早那天，往前留两天走 `readRange`；
认不出日期的 id（宿主自己编的、测试里的短 id）退回读全账——宁可多读，不许漏判。
`ids` 全被盖住就一个字节不写，部分重复只记没盖住的那部分；offered / told 是不同 kind，互不覆盖
（`test/candidates.test.ts:165` 要求两种 kind 都能落账）。

## 验收（命令可当场复跑，原始输出留在 `.tmp/world-b11/`）

- `npm test -w @qqbot/world` → `ℹ tests 95 / ℹ pass 95 / ℹ fail 0`（第十批末 84 + 本批新增 11）。
- `npm run typecheck -w @qqbot/world` → exit 0（`tsc -p .`）。
- `node --test packages/world/test/writer-gate.test.ts` → 11/11。覆盖：`heartbeatFresh` 四态与 `decideTakeover` 五条边界；
  链内可见、跑完放干净；嵌套复用同一 token；同进程另一条链 `assert.rejects(/不许并行/)`；
  手工摆锁（注入 `now`/`isAlive`/`waitMs:0`）验「新鲜不接管且 `holderPid=424242`」「僵死接管 epoch 3→4、`.retired.*` 恰 1 个、跑完锁清」；
  迟到释放与 `close()` 都不删易主的锁（锁里 token 仍是 `someone-else`）；锁被抢走后 `world.observe()` 抛 `LeaseBusyError` 且账本一行不多，
  作废后脱离调用链直接 `journal.append` 同样被挡；不接闸门行为不变、不造 `.lock`；`markSeen` 写时判重三种情形；
  同进程 `Promise.allSettled([advance, advance])` 恰一成一炸且无重复行；memoryJournal 不受闸门管。
- 真子进程探针 `node .tmp/world-b11/probe-kill.mjs`（临时账本，注入 `heartbeatMs:200, staleMs:1500` 免得真等三分钟）：
  `1) 子进程已持锁，pid = 29840` →
  `2) 另一路被挡下： YES holderPid=29840 心跳新鲜就不接管：true` →
  `3) kill() 返回 true 退出事件 {"code":null,"sig":"SIGKILL"} 锁文件还留着吗 true` →
  `4) 强杀后接管： epoch=2 token=b56a4e21` →
  `5) 账本行数 6 （杀之前 5 ）唯一行 6 旧锁留痕 1 锁文件已清 true 心跳已清 true` →
  `6) 全部行可解析: true`。
- 任务书 02 的孪生 `cross.test.ts` 10/10（强杀接管、同进程重入、旧 release 不删新租约、迟到写入、时钟回拨）；
  它开发中抓到两个真 race（心跳空窗、并发重入）后修掉，不是靠改断言过的。

## 没采纳的、以及悬着的事

- **不搬 bot 的「只有判据、没有心跳写者」那套**：`lock.ts` 的心跳写者在 12c598ea（2026-11-24）被删了，
  三个生产调用点（`app.ts:299`、`memory/archive.ts:71`、`memory/privacy-forget.ts:118`）都不传心跳路径，
  于是「PID 活着但卡死也接管」那条分支在线上永远走不到（`docs/reports/2026-11-24-dead-code.md:79` 挂着没定——那是 bot 侧的事，不在本批）。
  这里的心跳由闸门自己写，判据才有意义。**不搬**的还有 PID「兼容旧诊断」那层文案。
- **不引 `node:sqlite`、也不复用 `bot.coordination.sqlite`**：那是依赖面变更（把 world 绑到内置 sqlite 上），要单独拍板；
  `wx` + `rename` 在 NTFS 本地盘上够用（孪生与真子进程探针都验过强杀可接管）。
- **不做逐行加锁**（实测 47×，直接否）、**不做 flock 绑定**（跨平台语义更含糊，且 Windows 上要靠打开句柄保活，见第 4 条）。
- **`isAlive` 用 `kill(pid, 0)`，PID 复用没解**：真撞上就是白等最多 `LEASE_STALE_MS`（3 分钟），不会双写。和 `lock.ts` 同一结论，不为它加机器。
- **`assertHeld()` 与 `appendFile` 之间那一步没有原子性**：要堵死得给账本加 fsync + 写入偏移校验。本批没做，账记在这儿。
- **崩溃留下的半行**：`readAll` 对坏行 `catch { continue }` 跳过（`src/store/journal.ts:45-50`），不炸，但那一笔就丢了。
- **接管等待的运维口径**：持有者被强杀后，另一路最多等 3 分钟自动接管；等不及就删 `<journal>.lock`（`.hb` 由接管者改名一并处理）。
  `LeaseBusyError` 消息里写的就是这个。
- **账本仍无裁剪、无分片**。门槛按本批实测定：**到 5 万行 / 约 1.75MB 再谈按日分片**（按日 `days/<日期>.jsonl`，
  命名合法才读，迁移一次性重写 + 哨兵，回滚删哨兵）。ADR 0354 第 64 行那组「35,000 行 13ms / 350,000 行 130ms」是按**纯 tick 行（35 字节）**量的，
  第十一批把它当成整本账的平均行宽用了（真账本均值 141.9 字节/行），已在 0354 文末补更正，混合量的数才是本文件这组。
  —— 第十二批把分片开关建好了（**ADR 0356**，默认关），但**否掉了本条设想的「迁移一次性重写 + 哨兵」**：
  那种搬迁有个改名前的中间态会把老数据读两遍（实测 4998 → 9996 条），改成「老账本冻结、新行才分片」，每行只活在一处。
