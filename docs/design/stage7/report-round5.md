# 第七阶段 · 第五轮报告（G3 独立进程实验 + C08/C09/C10）

- 日期：2026-12-14
- 分支：`stage7-g3`（从 `main` 的 `38a13296` 切开；不合并回 main，等清宁独立审查）
- 范围：新增 `docs/design/stage7/g3/`；更新本目录 `README.md`、`risk-register.md`；生产代码、`life/understanding.ts`、角色资料、长期记忆、聊天档案、既有报告和实验材料均未改动
- 停在哪一级：**G0、G1 完成；G2 单进程部分完成；G3 独立进程实验完成；G4 未开始；生产环境未验证、未接入**

## 0. 本轮做了什么

第四轮遗留的 C08（密钥轮换）、C09（授权完整验证）、C10（外部动作幂等）都要求在独立进程里验证。本轮新建 `docs/design/stage7/g3/` 实验目录，启动真正独立的 Node 进程对（authority A + replica B），各自使用独立数据目录，经本机 TCP 交换 ed25519 签名的批与回执，做了密钥轮换、授权签名与撤销、假外部工具幂等、进程崩溃注入和重启恢复。测试全部真实执行，结果 **7 个文件 29 项全部通过**（其中 25 项是多进程，4 项是同进程加解密单元测试）。

先说清边界：G3 是实验层证据，不等于生产环境验证。假工具通过 ≠ 真实外部服务接入；进程强杀通过 ≠ 掉电持久性；本机 loopback 两个进程 ≠ 跨机网络分区；协议版本不一致只验了「拒收异构版本」，没有第二个真实旧版本程序。

## 1. 复核与状态表

复核对象：`report-round4.md`、`protocol-tests/v4/`、`README.md`、`protocols.md`、`security-and-governance.md`、`test-plan.md`、`risk-register.md`。

**发现的文档不一致（已在本轮修正）**：`README.md` 的「完成情况」还停在第一、二轮口径（正例 16/16、负例 9/9、同步协议 9/9、未提第四轮与 G3），与 `report-round4.md` 的实际数字（正例 17、负例 21、v4 测试 38 项、G3 未启动）不一致。本轮已更新总览表。

当前状态表：

| 项 | 状态 | 依据 |
| --- | --- | --- |
| A01–A14 | 第四轮已逐项处理；A07/A10/A11 仅到文档与 Schema，无运行时装配 | `report-round4.md` §3 |
| C01–C07 | 单进程已实测 | `protocol-tests/v4/` 38 项 |
| C08 | 本轮多进程实测 | `g3/test/keys.multiprocess.test.mjs` 2 项、`faults.test.mjs` F4/F5 |
| C09 | 单进程 + 本轮多进程实测（真实 ed25519 签名与验签） | `g3/test/auth.test.mjs` 2 项 |
| C10 | 本轮假工具环境实测（仅假工具） | `g3/test/external.test.mjs` 3 项 |
| G0 | 完成 | `protocol-tests/v4/contract.md` |
| G1（单进程） | 完成 | Schema 17 正例 / 21 负例 / ajv 8.20.0 结论一致 / 一致性检查 OK |
| G2 | 单进程部分完成 | `v4/*.test.mjs` 38 pass、`checker-mutations.test.mjs` 9 pass |
| G3 | **本轮完成（实验层，待独立审查）** | 本报告 §4–§6；`g3/test/` 29 pass / 0 fail |
| G4 | 未开始 | — |
| 生产接入 | 阻塞，需用户批准 | `risk-register.md` Q-1…Q-6 |

三种序号仍严格区分：`revision`（单条记录版本，单写权威分配）、`sync_seq`（批的流序号，断档只看它）、`ack.applied_rev`（续传依据）。`authEpoch` 是 owner 级水位（identity 记录承载），`grantEpoch` 是单个授权对象自己的版本，两者分开保存与比较。SHA-256 承诺覆盖规范化后的全部安全相关字段。

## 2. G3 实验设计

目录 `docs/design/stage7/g3/`：

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `lib/authority.mjs` | 662 | 权威实例：单写账本提交、授权校验（epoch/签名/过期）、签名钥与数据钥轮换、外部动作状态机、同步发送端（批构建/重发/ack 处理） |
| `lib/replica.mjs` | 201 | 副本实例：验签 → `verifyBatch` → `Receiver` 应用 → 链式 inbox 持久化 → 签名 ack；快照/日志重建 |
| `lib/worker.mjs` | 322 | 子进程入口：`--role authority|replica`，stdin/stdout NDJSON 控制通道，role=authority 监听本机 TCP，role=replica 连接对端 |
| `lib/durable.mjs` | 167 | 链式日志（fsync 追加、尾部截断），带校验和快照（损坏隔离 `.corrupt-<ts>`），原子写 |
| `lib/keys.mjs` | 143 | ed25519 签名/验签与密钥轮换窗口；AES-256-GCM 数据密钥环与原地销毁 |
| `lib/fake-tool.mjs` | 52 | 独立状态的假外部工具（调用次数、幂等键、副作用计数），不触网 |
| `test/helpers.mjs` | 134 | 真实启动/停止 `worker.mjs` 子进程，stdin/stdout 收发控制命令，`SIGKILL` 强杀 |
| `test/*.test.mjs` | 7 个文件 | 29 项测试，见 §4 |

关键实现点：

- **两个真正独立的 Node 进程**：`spawn(process.execPath, [workerPath, '--role', ...])`，每个进程自己的临时数据目录；进程间只走本机 TCP（127.0.0.1，换行分隔 JSON），全部协议消息 ed25519 签名，不共享内存对象。
- **持久化**：账本 `ledger.jsonl` 链式校验（seq/prev/hash），启动读尾部截断并另存损坏副本；快照带 `_checksum`，坏快照隔离后从日志重放；副本 inbox 同样链式日志，快照缺失/损坏/落后都以 inbox 重放追平。
- **故障注入**：只在真实子进程里 `process.kill(process.pid, 'SIGKILL')` 强杀自己（`arm_crash`/`arm_fault` 指定注入点），父进程用真正的进程退出与重启恢复验证，不在同进程里抛异常模拟。
- **加解密**：签名钥 ed25519；数据密钥 AES-256-GCM；轮换后旧钥保留验证窗口（`windowMs`），过期旧钥签的批被拒后触发 `fetch_keys` 补钥并重发；数据钥销毁后旧密文报 `key_destroyed`，副本没有数据钥时报 `unrecoverable_no_key`（不报「不存在」）。
- **授权**：授权记录由 owner 签名；`auth_epoch` 与 `grant_epoch` 严格三者判定（小于、等于、大于），撤销推进 grant 版本与 owner 水位；过期、签名被改、旧 epoch、撤销后的提案在 A 端被拒且不落账；B 不重启也立即被拒。
- **外部动作（假工具）**：`external_action` 状态机（proposed → sent → succeeded/failed/irreversible），幂等键、执行前与完成时两次授权校验、超时/撤权记 `irreversible` 并写明原因；重复调用返回缓存，不重复调工具；重启后仍不重复。
- **测试控制通道**：子进程 stdin/stdout NDJSON 指令（`sync`、`build_next`、`send_with_key`、`rotate_signing`、`rotate_data`、`destroy_key`、`execute_external`、`arm_crash` 等）只给测试辅助用，不属于协议通道。

## 3. 尚未解决的已知问题（在实验层看到的）

本轮发现并已在本分支修复的问题：

1. **worker 回复关联 id 被业务 id 覆盖**：`reply(id, obj)` 原来写 `out({ id, ...obj })`，外部动作返回的 `id:'xa-1'` 覆盖了测试通道的 `cid`，导致 `execute_external` 调用一直等到超时。已改为 `out({ ...obj, id })`，外部动作测试随之通过。
2. **日志尾部截断偏移算错**：`readChainLog` 用 `Buffer.byteLength(line)`（UTF-8 字节）作为切分偏移，却对字符串 `raw.slice()` 操作；内容含中文时偏移超过字符串长度，`slice(0, badAt)` 返回整段原文，损坏尾巴没被截掉（`robustness` 的 R4 先失败）。已改为 `line.length`（与 `slice` 的 UTF-16 单位一致），R4 随后通过。
3. **撤销授权未推进 epoch**：撤销时只改了 `state`，没推进 `grant_epoch`，也没推进 owner 的 `auth_epoch` 水位，导致跨进程撤销后的旧授权提案在部分路径仍被当成「等于当前版本」。已在撤销提交里推进 `grant_epoch`、写入 `revoked_at`，并提交带 `auth_epoch` 的 identity 记录推进水位；`auth.test.mjs` 的撤销/迟到旧 epoch 用例通过。

未解决、明确列为限制或风险的事项见 §7、§8 与 `risk-register.md` 的 R-26…R-31。

## 4. 测试矩阵与结果

环境：Windows（`OSVersion` 见 `test-output-round5.txt` 首部），Node v26.4.0，npm 11.17.0；全部在本机直接跑。完整命令与原始输出见 `g3/test-output-round5.txt`。

汇总（7 个文件，**29 pass / 0 fail**）：

| 文件 | 项数 | 真实多进程？ | 覆盖内容 |
| --- | --- | --- | --- |
| `keys.test.mjs` | 4 | 否（同进程单元测试） | 数据钥轮换/旧密文可用、销毁旧钥后报 `key_destroyed`、GCM 改一字节认证失败、ed25519 改消息/换钥验签失败 |
| `keys.multiprocess.test.mjs` | 2 | 是 | 签名钥轮换跨进程（新钥同步、旧钥窗口内仍可验、过期拒收并补钥后重发）；数据钥轮换/销毁跨进程（副本无钥报不可解、A 真实重启后销毁状态仍在） |
| `auth.test.mjs` | 2 | 是 | C09 跨进程：签名授权可提交、撤销后不重启的 B 被拒、B 重启后仍拒、迟到旧 epoch 被拒；过期授权与签名被改的授权提案均被拒且不落账 |
| `external.test.mjs` | 3 | 是 | C10：幂等与重启只执行一次；失败重试最终成功、超时记 `irreversible` 且不伪装取消；并发重复调用只生效一次、执行期间撤权记 `irreversible` |
| `multiprocess.test.mjs` | 7 | 是 | G3-1 基本同步与双方重启恢复；G3-2 重复批只回 duplicate；G3-3 乱序/缺口后连续应用；G3-4 同 seq 异内容冲突不覆盖；G3-5 发送后崩溃重发不重复；G3-6 半帧崩溃不把半帧当消息；G3-7 消息篡改被拒、重发真批后应用 |
| `robustness.test.mjs` | 5 | 是 | 副本快照损坏/落后/被篡改都从 inbox 重放；副本 inbox 尾部截断；权威账本尾部损坏截回最后有效记录、seq 不倒退 |
| `faults.test.mjs` | 6 | 是 | 发送前崩溃；副本接收后崩溃；副本应用后 ack 前崩溃；轮换期间断线；重放旧签名消息；两端协议版本不一致 |

怎么跑（Windows 上 `node --test` 传目录会报 `MODULE_NOT_FOUND`，逐个文件跑，且 `--test-force-exit` 防止残留句柄卡住）：

```powershell
node --test --test-force-exit docs/design/stage7/g3/test/auth.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/external.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/faults.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keys.multiprocess.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keys.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/multiprocess.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/robustness.test.mjs
```

## 5. C08 / C09 / C10 验证结果

### C08 密钥轮换

- 签名钥轮换跨进程：A 轮换后（`kA-1` retired、`kA-2` active，旧钥保留 900ms 窗口）；新钥批同步被 B 接受；窗口内用旧钥 `send_with_key` 签的下一批 B 仍接受（`lastAppliedSeq` 到 4）；窗口过期后旧钥签的批被拒，`lastError.code === 'key_expired'`，B 自动 `fetch_keys` 补钥、重新 pull，A 用 `kA-2` 重发同一 seq(5)，B 应用成功且记录 `lastError` 仍为 `key_expired`（确认走了「先拒旧钥再补钥」而非旧钥仍有效）。
- 数据钥轮换与销毁：轮换后新密文用 `dk-2`，旧密文 `ev1` 仍可用 `dk-1` 读；销毁 `dk-1` 后 `ev1` 报 `key_destroyed`，`ev2` 不受影响；同步到副本后副本无数据钥，`ev2` 报 `unrecoverable_no_key` 而不是不存在；A 真实停止重启后销毁状态仍生效。
- 轮换期间断线（F4）：B 断线时 A 轮换签名钥且窗口过期；B 重连后通过 `identified`/`pull` 拿到新钥批，`lastAppliedSeq=2`，`peerDevices` 显示 `kA-2` active。
- 重放攻击（F5）：同一签名批原样重放，B 只回 duplicate ack，不新增 inbox 记录；重放不产生第二次效果。
- 旧授权请求：见 C09（迟到旧 epoch 被拒、过期与伪造签名被拒）。
- 重启后密钥状态恢复：keys.json 带校验和持久化，重启加载签名钥/数据钥环/peer 公钥；A 重启后数据钥销毁状态仍在。

### C09 授权完整验证

- 真实签名/验签：ed25519 对授权载荷签名，B 端验 true；改消息或换钥验签失败（`keys.test.mjs`）。
- 伪造签名：签名后再改 scope（扩权）的授权提案，A 端 `grant_bad_signature` 拒绝且 `raw_event` 不落账。
- 过期授权：`expires_at` 已过的真实签名授权，A 端 `grant-expired` 拒绝且不落账。
- 撤销授权：A 撤销后 B 不重启，下一次 B 的 propose 直接 `stale-auth-epoch`；B 重启后仍拒（持久化 epoch）；重复撤销幂等（`grant_epoch` 单调）。
- 旧 epoch：B 带撤销前的旧 `grant_epoch` 提案被 `stale-grant-epoch` 拒；`auth_epoch` 与 `grant_epoch` 分开校验。

### C10 外部动作验证

- 假工具独立状态文件：`calls`、`effects`、`byKey`（按幂等键缓存结果），不触网、无真实外部服务。
- 幂等与重复调用：第一次 `execute_external` 成功（`effects=1`、`calls=1`），重复调用返回 `cached=true`、`state='succeeded'`，不再调工具；A 真实重启后再调用仍返回缓存。
- 失败重试：`failOnce` 第一次 `tool_failed:fake-tool-failed`、状态 `failed`；第二次成功，`calls=2`、`effects` 按幂等键仍为 1。
- 超时：`timeoutMs=50`、工具 `delayMs=300`，记录状态 `irreversible`、原因 `timeout: call may have executed`，不伪装成已取消；工具实际超时后完成了一次副作用，按 key 记为 `ok`；再调用返回缓存、不再调工具。
- 并发重复：并发两次 execute 只生效一次（`calls=1`、按 key `effects=1`），另一次返回缓存/已受理状态。
- 执行期间撤权：调用进行中撤销授权，结果状态记 `irreversible`、原因 `auth revoked during execution; outcome may have taken effect`，不报成功、不伪装取消。

## 6. 故障注入记录（输入 → 预期 → 实际 → 恢复）

| 编号 | 注入点/输入 | 预期 | 实际（测试断言） | 恢复结果 |
| --- | --- | --- | --- | --- |
| G3-F1 | A `arm_crash: before-send` 后 `sync`（真 SIGKILL A） | 批未写出；B 进度 0 | A `exited=true`；B `lastAppliedSeq=0` | 重启 A（同端口），B 重连+`pull` → 应用一次；B 重启再 pull 仍 `records=2`、不重复效果 |
| G3-6 | A 发半帧后自杀（`mid-send` 写一半） | B 不得把半帧当消息 | B 进度不动 | 重启 A 重发完整批 → B 正常应用 |
| G3-F2 | B `arm_fault: after_receive` 后 A `sync` | 接收后未确认前崩溃：未落盘未应用 | B `exited=true`；重启后 `lastAppliedSeq=0`、`records=0`、`inboxEntries=0` | 重启 B + `pull` → `lastAppliedSeq=1`，`ev1` 可读 |
| G3-F3 | B `arm_fault: after_apply`（应用并落盘后、发 ack 前自杀） | A 未收到 ack，保留 pending；B 已持久化 | A `pending.length=1`；重启 B `lastAppliedSeq=1`、`inboxEntries=1` | B `pull` → A 重发得 duplicate ack；B `inboxEntries` 仍 1、`records` 不变；A `pending` 清空、`ackedSeq=1` |
| G3-5 | A 发出批后自杀（`after-send`） | 重启后重发；B 已应用则回 duplicate | B 应用一次；A 重启重发后 B 不重复应用 | 同步完成 |
| G3-R5 | 权威 `ledger.jsonl` 尾部截断/写坏 | 重启截回最后有效记录，已提交内容不丢，seq 不倒退 | 尾部损坏被隔离为 `.corrupt-*`，有效记录保留 | 账本/seq 与损坏前一致 |
| G3-R4 | 副本 `inbox.jsonl` 尾部截断/写坏 | 截到最后有效记录，进度与内容保留，损坏副本另存 | 恢复 `reason=bad_json`、`kept=1`；文件截回有效内容（修复 UTF-16 偏移后） | 内容仍可读；损坏副本 `.corrupt-*` 存在 |
| G3-R1 | 副本快照损坏 | 不当作空状态，从 inbox 重放重建 | 快照隔离后重放，内容仍在 | 读原内容成功，`recovered.state` 记录损坏 |
| G3-R3 | 副本快照被篡改（校验和不符） | 隔离后从 inbox 重放，读到原值 | `checksum_mismatch` → 隔离 → 重放 | 读到原值 |
| G3-R2 | 旧副本快照恢复（快照落后于 inbox） | 不直接用旧快照，从 inbox 重放追平 | 重放追平，内容正确 | 追平后可读 |
| G3-F4 | B 断线期间 A 轮换签名钥且旧钥窗口过期 | B 重连后用新钥拿批并继续 | B `lastAppliedSeq=2`，`kA-2` active | 正常同步 |
| G3-F5 | 重放旧签名消息 | 只回 duplicate，不产生第二次业务效果 | `lastAppliedSeq=1`、`records`/`inboxEntries` 不变 | 无需恢复 |
| G3-F6 | 两端版本不一致（`protocol` 改为 `stage7.wire/2`，真钥签名） | B 拒收异构版本，进度不动 | `lastAppliedSeq=0`、`records=0`、`inboxEntries=0` | 正确版本批到达后正常应用，`lastAppliedSeq=1` |
| G3-2 | 重复批（同 seq 同内容重发） | 只回 duplicate，不产生第二次业务效果 | 断言通过 | — |
| G3-3 | 乱序与缺口（先到 seq3 后补 seq2） | gap 不应用，补来 seq2 后连续应用 2、3 | 断言通过 | — |
| G3-4 | 同 seq 不同内容 | B 回 conflict 并记录冲突，旧内容不被覆盖 | 断言通过 | — |
| G3-7 | 消息篡改（签名后被改内容的批） | B 拒收、进度不动；重发真批后应用 | 断言通过 | — |
| G3-1 | 基本同步 + 双方重启后继续 | A→B 应用；B 重启内容在；A 重启可继续 | 断言通过 | — |

## 7. 未解决问题清单

1. **跨机/真实网络分区未验证**：只在本机 127.0.0.1 两个进程；没有第二台机器，也没有丢包/延迟/乱序网络模拟。
2. **掉电持久性未验证**：故障注入都是进程级 `SIGKILL`；没有断电设备，Windows 上 fsync 语义未保证；无法声称掉电不丢已确认写入。
3. **两端版本不一致只验了单一方向**：用真实密钥签了一个协议版本不同的批，B 端 `bad_protocol` 拒收；没有真实旧版本客户端、没有兼容协商与降级策略。
4. **假工具不是真实外部服务**：C10 的幂等、超时、撤权只证明账本状态机与假工具调用计数一致；真实外部接口的幂等语义、失败补偿与对账未验证。
5. **授权与授权的跨实例合并**：本轮只验证了 A 为唯一权威的来源；两个 authoritative owner 同时发授权、授权 epoch 分叉的仲裁未实现（risk R-25）。
6. **`authEpoch` 与 `grantEpoch` 的声明与实现**：权威侧校验「小于拒、等于过、大于拒」已测，但真实多实例各自的 auth 水位合并、授权签名密钥轮换后的旧签名历史保留期未定义。
7. **状态机之外的模块**：A07（席位/名单/授权结论）、A10（设备资格校验）、A11（真实外发对账）仍停在文档与 Schema；G3 没有装配完整系统。
8. **快照仍全量**：副本快照全量重写、启动全量重放日志，大规模下 O(n) 成本未优化。
9. **`worker.mjs` 控制通道**：stdin/stdout NDJSON 无鉴权，只是测试控制面，不是产品接口；误暴露会成为风险。
10. **C10 的 `sent_at`/`completed_at` 等记录**：与账本在同一进程内提交，未验证「工具状态文件与账本」跨文件的原子性；也不处理工具状态文件自身损坏（`FakeTool` 读损坏文件回落初始状态的风险未测试/未修）。

## 8. 剩余风险（对应 risk-register）

新增/更新到 `risk-register.md`：R-11 同步重放已由 G3 实测缓解；R-26 假工具≠真实服务；R-27 进程崩溃≠掉电；R-28 单机 loopback≠跨机；R-29 协议版本不一致仅拒收未协商；R-30 测试控制通道无鉴权；R-31 快照全量与日志全量重放未优化。R-03、R-10、R-16 等仍开放。

## 9. 阶段总览更新

- `README.md` 的「完成情况」更新到第三至五轮实际状态（正例 17 / 负例 21 / ajv 8.20.0 一致 / v4 38 项 / G3 29 项；G3 待独立审查、不合并 main）。
- `README.md` 增加 `g3/` 与 `report-round5.md` 文件条目与复跑命令。
- 既有 `report-round2/3/4.md`、`protocol-tests/` 原始材料未改动。

## 10. 回退说明

- 全部改动在分支 `stage7-g3`，`main` 未动（基线 `38a13296`）。
- 实验目录完全独立：删 `docs/design/stage7/g3/` 即移除本轮新增实现与测试；文档更新用 `git revert <本轮提交>` 恢复。
- 本轮提交：`aa89c507`（`docs(stage7): G3 独立进程实验、C08/C09/C10 验证与第五轮报告`），已推送 `origin/stage7-g3`；回退命令：`git revert aa89c507` 或直接删除分支 `stage7-g3`（不保留提交时）。
- 未执行任何生产代码修改、数据迁移或不可逆操作。

## 11. 四个最终回答

- **G3 是否真正完成？** G3 实验层完成：两个真正独立的 Node 进程、各自数据目录、真实 TCP 通道、发送/接收/确认/断线/恢复、进程级崩溃注入与重启恢复、重复/乱序/断档/冲突/重复提交、同一记录重试无重复效果都已实测（29 项全过，25 项多进程）。G4 与生产验证未开始，所以「G3 完成」仅限实验环境，不代表生产就绪。
- **哪些测试是真实多进程测试？** `auth.test.mjs`(2)、`external.test.mjs`(3)、`faults.test.mjs`(6)、`keys.multiprocess.test.mjs`(2)、`multiprocess.test.mjs`(7)、`robustness.test.mjs`(5)，共 25 项；通过 `spawn` 启动独立 `worker.mjs` 子进程并用真实 TCP 通信。`keys.test.mjs`(4) 是同一进程内的加解密单元测试，不计入多进程。
- **哪些问题仍然存在？** §7 的 10 项；核心是跨机与掉电未验、假工具非真实服务、版本不一致只验拒收、无真实旧版本兼容、假工具与账本跨文件原子性未验、规模性能未优化、A07/A10/A11 未装配。
- **是否具备进入下一阶段的条件？** 在 G3 实验范围内具备提交独立审查的条件；进入生产接入或 G4 真实多机/生产验证前，需要清宁独立审查本分支，并另行决定跨机环境、真实外部工具与生产接入（需用户批准）。

## 12. 交付物对照

| 要求 | 位置 |
| --- | --- |
| G3 实验实现 | `docs/design/stage7/g3/lib/`（6 个模块） |
| 独立进程测试 | `docs/design/stage7/g3/test/`（7 个文件 29 项） |
| C08/C09/C10 验证报告 | 本报告 §5；`keys*.test.mjs`、`auth.test.mjs`、`external.test.mjs` |
| 故障注入报告 | 本报告 §6；`faults.test.mjs`、`multiprocess.test.mjs`、`robustness.test.mjs` |
| 最新风险清单 | `docs/design/stage7/risk-register.md`（R-11 更新、R-26…R-31 新增） |
| 更新后的阶段总览 | `docs/design/stage7/README.md` |
| 完整测试命令与输出 | 本报告 §4；`docs/design/stage7/g3/test-output-round5.txt` |
| 回退说明 | 本报告 §10 |
| 未解决问题清单 | 本报告 §7、§8 |
