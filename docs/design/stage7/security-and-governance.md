# 安全与治理设计

- 依据：第四至第六阶段实验（`experiments/continuity-lab/`）与 [`security.md`](../../review-package/identity-continuity/security.md)
- 状态：**设计**。实验层已验证的机制标「已验证」，只在设计里存在的标「未验证」

## 1. 权限模型

**三层判定**，缺一即拒：

1. **身份层**：`caller.identity_id` 是该记录 owner，或记录 `visibility.principals` 含 caller。
2. **授权层**：存在 `active` 的 authorization，`grantee` 匹配、`scope` 覆盖 `kind`、
   `instance_id` 匹配或为 null、`grant_epoch` 与 owner 级 `auth_epoch` 都严格等于调用方所见（小于拒绝、大于拒绝）。
3. **撤回层**：记录本身未被 `seal` 撤回；若被撤回，无论授权如何都不返回。

**为什么不是 RBAC**：这里的权限不是"角色能做什么"，而是"这个人授权了谁看哪些记忆"。
角色无法表达"清宁只共享关系事实、不共享私人日记"这种粒度。授权记录是可撤销、可审计的，
角色表不是。

**授权记录**

| 字段 | 语义 |
| --- | --- |
| `grantee` | 被授权主体（identity_id 或 instance_id） |
| `scope` | kind 列表；`*` 不允许，必须显式 |
| `purpose` | 授权目的；跨用途使用视为越权 |
| `grant_epoch` | grant 自身版本，单调递增；与 owner 级 `auth_epoch` 分开 |
| `state` | pending / active / revoked / expired |
| `expires_at` | 到期时间；到期后自动视同 revoked（读取时判断，不依赖后台任务） |

**撤销语义**

- 只能 `pending → active → revoked`，不可逆；重复撤销幂等（返回原记录，`grant_epoch` 不变）。
- 撤销写 `revoked_at`，并推进 `grant_epoch`；任何持有旧 epoch 的实例在下次校验时失败。
- **迟到的旧授权消息**（epoch 小于当前）直接丢弃，不覆盖撤销记录。

### 1.1 所有者读取与第三方授权是两套判定

第一轮把「本人」和「被授权人」混在一个条件里（`grants.some(g => ...)`），会出现三种边界错判：
本人没 grant 时也要求授权记录、授权被撤销后本人读自己被授权的记录被误拒、第三方凭 grant 读到 `private`。
第二轮拆成两条入口，任何读调用只走其中一条：

| 入口 | 判定 | 适用 |
| --- | --- | --- |
| `readAsOwner(caller, record)` | `caller.identity_id === record.owner`，再叠加撤回层与 `visibility.scope !== 'system-restricted'` | 本人（及本人实例）读自己的记录 |
| `readAsGrantee(caller, record, grantRef)` | `visibility.scope ∈ {shared, system}`；`principals` 含 caller 或 `scope === 'shared'`；存在 `active` grant，`scope` 覆盖 `kind`，`purpose` 匹配，`expires_at > now`，`grant_epoch === presented.grant_epoch` | 第三方、其他实例、外部客户端 |

**规则**

1. 所有者读取**不需要** authorization 记录；有记录也不额外放宽 `private` 之外的可见性。
2. `private` 记录对第三方恒不可读，即使有人手工写了 grant；写入端拒绝为 `private` 记录建 grant。
3. 第三方读取必须同时满足 visibility 与 grant，缺一即拒；拒绝原因写 `audit.result = denied`，不区分「不存在」与「无权」，防探测。
4. 撤回层在两条入口之后统一执行：被 `seal` 撤回的记录，所有者与第三方都读不到正文，只读到撤回记录本身。

### 1.2 epoch 比较规则（统一）

第一轮存在两种比较：授权检查用 `epoch ≥ caller.epoch`，同步丢弃用 `epoch < stored`，方向相反且都允许「等于」，
导致同一个 epoch 既能写又能被撤销。第二轮统一为**版本单调 + 严格小于即陈旧**：

| 编号 | 规则 |
| --- | --- |
| E1 | 每个 owner 有 `auth_epoch`，任何 grant 的增删改撤销都让它 +1；这是身份级撤销水位。 |
| E2 | 每条 grant 有 `grant_epoch`，该 grant 自身每次变更 +1；只用于防重放，不参与跨 grant 比较。 |
| E3 | 调用方必须携带 `presented = {auth_epoch, grant_epoch}`；`presented.auth_epoch < stored.auth_epoch` 一律拒绝（陈旧），`>` 视为伪造，拒绝并审计。 |
| E4 | 撤销生效后，所有 `presented.auth_epoch === stored.auth_epoch` 的旧请求都失败，因为撤销本身已把水位 +1。 |
| E5 | 同步层收到 `authorization` 消息：`msg.auth_epoch < local.auth_epoch` 丢弃；`>` 应用并提升本地水位；相等且内容不同视为分叉，不覆盖，记冲突。 |
| E6 | 任务结果提交、外部动作提交都必须重新读盘取最新 `auth_epoch`，不使用进程内缓存副本（实验层第六阶段已验证锁内重读）。 |

> 未验证：E5 的「相等且内容不同」分支只在合成测试里覆盖（[`protocol-tests/sync-cursor.test.mjs`](protocol-tests/sync-cursor.test.mjs)），没有真实两台机器分叉过。

## 2. 撤回与密钥销毁

状态机与不变量见 [`module-specifications.md`](module-specifications.md) M8。

**关键点**

- 意图先持久化，再动任何数据；崩溃后重启能发现并继续。
- 内容用 AES-256-GCM 加密，密钥单独存放；撤回 = 删除密钥 + 删除密文 + 删除可重建的副本。
- 删除幂等：重复执行不报错，不因文件已不存在而失败。
- **已验证**（实验层，真子进程 SIGKILL）：六个崩溃点均能恢复；100 次随机崩溃点无遗留；撤回后重启/复制目录/换模型身份均无法恢复正文。
- **未验证**：fsync 语义；删除是否在掉电后真正落盘（NTFS 日志会重放，但未做掉电注入）。

**撤回的分类**

| 模式 | 效果 | 适用 |
| --- | --- | --- |
| soft | 记录保留，`visibility.scope = private`，标记 `retracted` | 用户不想再被提起，但需要审计 |
| seal | 加密正文销毁，仅留 `audit` 中的 sha256 | 用户要求"彻底删除" |

## 3. 并发与写入

**单主写入**：每份记录库同一时刻只有一个写者（进程内互斥 + 跨进程文件锁 + OS 级排他锁两层）。
已验证：20 进程并发同内容只落一条；不同内容全部落盘，编号连续。

**授权检查位置**：**持锁内，紧邻写操作**。第六阶段修的就是"先检查后加锁"的窗口。

**幂等**：所有写接口接受 `idempotency_key`（由调用方给出稳定键，如"事件 id + 动作"），
重复调用返回首次结果。

**栅栏**：任务租约与实例注册各有一套单调计数器；旧持有者提交被拒并记审计。

## 4. revision 与缓存

- `rev` 由存储服务在锁内分配，调用方自带的一律忽略（防伪造）。
- `raw_event` 的修改走 `revision` 补丁，不原地改；`episode`/`claim` 允许原地改但必须带 `rev`。
- 缓存键 = `(记录 id, asOfRev, authEpoch)`；`rev` 或 `epoch` 落后即失效。
- **已验证**：撤回后旧缓存塞回新实例拿不到正文；并发写入无重复编号。
- **未验证**：跨进程共享缓存的失效时序（当前缓存是每实例内存，不共享，因此这条风险被结构消除而不是被测掉）。

## 5. 五项已知限制与修复方案

### L1 auth.json 与日志双写不是原子事务

- 现状：先写 `auth.json` 再追加 `auth.log`，崩溃可能只写其一。
- 修复：改为 **日志先行**（append-only 日志是权威源），`auth.json` 降级为可重建快照，带 `log_offset`。
  启动或每次读时比较 offset，落后就重放尾部。日志记录带 `checksum`，截断时能定位最后一条完整记录。
- 验收：`kill` 在两次写之间，重启后 `epoch` 不倒退、不重复、撤销不复活；连续 100 次随机位置不变量成立。

### L2 没有 fsync，掉电持久性未验证

- 现状：全部用 `writeFileSync`，没有 `fsync`；崩溃安全只覆盖进程终止。
- 修复：写入路径加显式 `fsync`（文件 + 目录项）；批量提交用"写临时文件 → fsync → rename → fsync 目录"。
  代价是写延迟上升，用批量合并抵消（同一锁内的多条写合并成一次 fsync）。
- 验收：需要真实掉电注入设备（或虚拟机断电），当前**无设备，标为未验证**；进程级崩溃已覆盖。
- 诚实边界：Windows 上 `fsync` 语义与 Linux 不同，NTFS 的元数据日志可能让"已 fsync 的文件丢失"。

### L3 跨机器一致性没有真实多机验证

- 现状：同机多进程覆盖锁与栅栏；跨机只有设计。
- 修复：同步协议（[`protocols.md`](protocols.md)）+ 每份记录库单写者；跨机只做增量同步，不做分布式共识。
- 验收：两台真机（或两台虚拟机 + 独立磁盘）跑 1000 次并发写/撤销/同步，不出现双写、不出现撤销复活。
  当前**没有第二台机器**，标为未验证。

### L4 长期不写入的实例不会主动完成撤回收尾

- 现状：收尾只在启动时扫一次；空闲实例会一直留着 `pending`。
- 修复：写入路径顺带检查（每次写前扫未完成事务，代价是 O(未完成数)，正常为 0）；
  再加一个低频定时器（默认 60s）兜底；两者都幂等。
- 验收：写一条后立刻崩溃 → 重启后收尾；不写只空闲 → 定时器收尾；收尾不重复执行。

### L5 外部动作已经产生的副作用无法真正撤销

- 现状：`audit.result = irreversible` 如实记录，不伪装成已取消。
- 修复：**不修复**（这是物理限制）。改为限制"可撤销窗口"：外部动作分两段，
  提交意图 → 执行 → 提交结果；授权撤销发生在"执行"期间时，结果仍记录但标记
  `irreversible`，并在 UI 与审计里显式提示用户该动作可能已发生。
- 验收：撤销与外部调用并发 100 次，不出现"记成已取消但实际执行"的情况；所有不确定结果都有 `irreversible` 记录。

## 6. 备份与恢复

**备份内容**：记录库（rev 链）、加密后的正文与密钥目录（**分开保管**）、授权日志、审计日志。

**恢复顺序**：记录库 → 重放授权日志 → 重放撤回记录 → 校验 rev 连续 → 运行不变量检查。

**不允许的恢复**：只恢复记录库不恢复授权日志（会导致已撤销权限复活）；恢复旧快照后不重放
较新的撤回记录（会导致已删内容重现）。

**验收**：从旧快照恢复 + 重放较新撤回，已撤回内容不可读；恢复后 `rev` 不回退；
密钥目录与数据目录分开恢复时，缺密钥的正文不可读且不报成"不存在"（报 `unrecoverable`）。

## 7. 审计

- 每次拒绝、降级、裁决、撤回、授权变更都写 `audit`；sha256 哈希，不存原文。
- 审计不可修改，只能追加；审计链带 `prev_hash`，断链即报告。
- 审计本身不加密（不含正文），但 `target_ref` 指向的正文可能已销毁——此时审计仍可证明"发生过什么"。

## 8. 与实验层的对应

| 设计要素 | 实验层证据 | 验证程度 |
| --- | --- | --- |
| 撤回事务状态机 | `stage5-crash.test.mjs`、`stage6-crash.test.mjs` | 进程崩溃已验证 |
| 授权持久化与撤销 | `stage5-auth`、`stage6-race` | 同机多进程已验证 |
| 并发幂等 | `stage5-concurrent`、`stage6-race` | 20 进程已验证 |
| meta 崩溃恢复 | `stage6-crash`（101 次随机 kill） | 进程崩溃已验证 |
| 外部动作幂等 | `stage6-external` | 同机已验证 |
| 跨机同步 | 无 | 未验证 |
| 掉电持久性 | 无 | 未验证 |
