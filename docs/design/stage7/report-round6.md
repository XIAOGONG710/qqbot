# 第七阶段第六轮：G3 独立审查与加固报告

- 日期：2026-12-14
- 分支：`stage7-g3-review-fixes`（从 `stage7-g3` 的 `aa655fbb` 创建；`main` 保持在 `38a13296`，未改）
- 范围：只动 `docs/design/stage7/g3/`；未改生产代码、`life/understanding.ts`、角色资料、长期记忆、原始聊天档案、生产配置
- 第五轮成果完整保留：`test-output-round5.txt`、`report-round5.md` 未修改；`stage7-g3` 分支未改

## 1. 基线冻结（P0）

开工前核对：

| 检查 | 结果 |
| --- | --- |
| `main` | `38a13296`（未动） |
| `stage7-g3` | `aa655fbb`（第五轮成果，未动） |
| 新分支 | `stage7-g3-review-fixes`，HEAD 为 `aa655fbb` |
| 第五轮 29 项测试 | 开工前重跑：auth 2、external 3、faults 6、keys.multiprocess 2、keys 4、multiprocess 7、robustness 5，29 pass / 0 fail |

## 2. P1：密钥文件损坏后的错误初始化

### 修复前的问题

`Authority` 与 `Replica` 构造时把「keys.json 不存在」和「keys.json 存在但损坏、校验和不符」当成同一种情况，直接生成一套新身份（A 生成 `kA-1`/`dk-1`，B 生成 `kB-1`）。结果是密钥文件损坏会被静默重置成新身份，账本还在但旧身份密钥丢了，这正是要防止的失败模式。`FakeTool` 状态文件损坏时也会回落成空状态（`{ calls: [], effects: 0, byKey: {} }`），等于清空幂等缓存、可能重复产生副作用。

### 修复（`lib/authority.mjs`、`lib/replica.mjs`、`lib/fake-tool.mjs`、`lib/keys.mjs`）

- 只有真正首次启动才生成新身份：`keys.json` 缺失且没有任何已有状态文件（A：`ledger.jsonl`、`stream.json` 都不存在；B：`inbox.jsonl`、`state.json` 都不存在）。
- 已有 `keys.json` 但 JSON 损坏或校验和不符（`readJsonSnapshot` 返回 `error`，坏文件由它隔离为 `.corrupt-*`）：拒绝启动，抛 `key_store_corrupt:<原因>`，不覆盖坏文件。
- 已有账本/状态但 `keys.json` 缺失：拒绝启动，抛 `key_store_missing`，不生成新 keys.json。
- 恢复时逐项校验：签名私钥与公钥能互相验证（`verifyKeyPairMatch`：私钥签探针、公钥验签）、`activeKeyId` 存在且 active、未销毁的数据密钥长度 32 字节、`activeId` 若存在必须指向 active 密钥；任何一项不满足即抛 `key_store_invalid`。
- `FakeTool` 构造与 `readState()`：状态文件损坏或结构不合法时抛 `fake_tool_state_corrupt` / `fake_tool_state_invalid`，不回落初始值。
- 恢复备份后能正常启动且仍是原身份（测试覆盖）。

### 测试：`test/keystore.failclosed.test.mjs`（7 项，全过）

1. A `keys.json` JSON 损坏 → 拒绝启动、不重置身份；恢复备份后可起且仍是 `kA-1`。
2. A `keys.json` 校验和不符（公钥被换）→ 拒绝启动且不覆盖。
3. A `keys.json` 缺失但账本还在 → `key_store_missing`，不生成新 `keys.json`。
4. B `keys.json` 损坏 → 拒绝启动；恢复备份后重启仍能读已同步记录。
5. B `keys.json` 校验和不符 → 拒绝启动；缺失但已有状态 → `key_store_missing`。
6. 假工具状态损坏 → Authority 拒绝启动、不清空幂等缓存；恢复后工具状态还在。
7. 全新目录仍可首次启动（不受 fail closed 影响）。

## 3. P2：首次身份绑定与信任锚

### 修复前的问题

- A 的 `#onHello` 无条件把任何 hello 的 `public_key` 记成可信 peer。
- A 此前发出的 `identified` 是明文、无签名；B 不验证来源。
- B 接受 `key_update` 时没有固定的信任根、没有设备表回滚防护，也没有对端撤销状态。
- 设备轮换没有证书，旧钥失效后无法判断新钥来历。

### 修复

- **信任锚**：A 的 `trustAnchor()` 取最早创建的签名钥（持久化的 keys.json 内），根包含 `key_id`、`public_key`、`instance`。测试里通过带外把锚写入 B 的 `trust.json`（`--trust-file` 引入，仅首次写入；已有 `trust.json` 与传入锚不一致时拒绝启动并报 `trust_anchor_mismatch`，原锚不变）。B 不在 trust 文件里时保持 fail closed。
- **配对**：A 只把 owner 显式配对登记过的对端公钥当可信（`approvePeer` / `pair_peer` 命令）；同一 key_id 公钥或 instance 不一致直接拒绝（`peer_key_mismatch`）；已 revoked 的对端重新登记仍是 revoked。`startPair` 的测试流程是：B 先连上拿到公开设备表、owner 在本机把 B 公钥登记进 A。
- **hello**：必须由声称公钥自签（`openMessage` 用消息内公钥验签），否则 `bad_signature`；未配对设备的 hello 只得到公开的签名 identified，不被记入 A 的 peers；后续任何签名消息即便验签通过，也因 `unknown_key` 被拒。
- **identified**：A 用当前签名钥 `sealMessage`；B 要求字段齐全（key_id、sig、devices 数组），签名钥必须在 devices 表中且公钥一致，验签通过、验设备表、验 instance、验 auth_epoch 不回退、验设备表不回滚，才接受并更新 `peerDevices` / `peerAuthEpoch`；任何一项失败都只记 `lastError`，不覆盖已有状态。
- **轮换证书**：`rotateSigningKey` 生成 `certificate`（旧钥对「from_key_id → to_key_id, public_key, valid_from」规范化字节签名）；`verifyDeviceChain` 从固定锚出发逐级验签，拒绝缺证书、断链、成环、重复 key_id、自签新钥。B 只持旧锚也能沿证书链验证新钥。
- **设备表只进不退**：`devicesRegressed` 拒绝 key_id 消失、公钥变化、状态从 retired/revoked 回到 active；B 收到旧 identified/key_update 时记 `devices_rollback`，不覆盖表。
- **对端撤销**：A `revoke_peer` 持久化到 keys.json；撤销后 B 的 hello 被拒 `peer_revoked`；B 重连后 pull/propose 失败（`key_revoked` 等），A 不落账；A 重启后撤销状态仍在；B 重连后由 B 主动重试的提案同样被拒。
- **签名一致性**：`sealMessage` 签名时同时排除 `sig` 与 `key_id`（key_id 决定验签用哪把钥，不参与被签内容），修复调用方带 key_id 时签验不一致。
- **证书可见性**：`status()` 的 peerDevices 附带 certificate，便于测试核对。

### 测试：`test/identity.binding.test.mjs`（6 项，全过）

1. 未配对设备：能收到公开的签名设备表，但 pull/propose 一律被拒，A 不把它记为可信 peer。
2. 冒充设备：自签 identified 或篡改真实 identified 都被固定锚拒绝。
3. 重放旧 identified：B 已见过轮换后的设备表，再收到旧表必须按回滚拒绝。
4. 撤销对端：撤销后 B 不能提交；再登记同一公钥仍保持 revoked；A 重启后撤销仍有效；B 重连后仍被拒。
5. 轮换后新副本：只持旧锚也能沿证书链验证新钥，配对后正常同步；新钥证书 `from_key_id` 指回旧钥。
6. 重新绑定：已有 `trust.json` 的副本被换锚启动 → `trust_anchor_mismatch`，原锚不变。

### 边界（未验证，必须写明）

- 本轮信任锚是测试内的带外文件（`trust-input.json` → `trust.json`），模拟「配对时拿到的那一份」。**没有实现 UI 上的公钥指纹人工核对流程，也没有真实设备注册/账号认证**；anchor 在测试里由 helper 从 A 的 `trust_anchor` 命令取得后写入 B，攻击者若能改 B 的 trust 文件则仍可换锚（写入权限是信任边界）。
- 没有验证跨机网络、NAT/重放中间人、Windows 之外平台。
- 对端（B）没有自己的签名钥轮换流程；轮换只覆盖 A 的签名钥。
- 名字/称呼/账号绑定没有进入协议：信任只基于公钥。

## 4. P3：六个模块的安全审查

逐文件审查结论与遗留问题见 [`risk-register.md`](../risk-register.md) 新增的 R-32 至 R-42；以下只列本轮发现与定性，没有扩大范围去改协议架构。

| 编号 | 位置 | 发现 | 级别 | 状态 |
| --- | --- | --- | --- | --- |
| R-32 | `worker.mjs:60-63` | 任何 TCP 连接都会把 `auth.socket`/`peerSocket` 指向新连接（覆盖上一个）。未认证连接可顶掉 A 与 B 的活动发送槽，导致 key_update / ack / resend 丢失（签名验签仍有效，不能伪造内容，但可 DoS/错乱时序） | 中 | 开放（未修，需按连接身份绑定） |
| R-33 | `authority.mjs:369-393` | `rotateSigningKey` 先写 keys.json（旧钥 retired、新钥 active），再提交账本 identity update；两步之间崩溃会让 keys.json 领先于账本身份记录，重启后内存设备表恢复但账本身份记录可能落后（下次轮换/补写才对齐） | 中 | 开放（未修，跨文件非原子） |
| R-34 | `authority.mjs:668-731` | `executeExternal` 的 auth 为可选：不传 auth 时 `#checkAuth(null)` 返回 ok；本地控制通道的 `commit_external` 测试也常不带授权。跨进程 propose 强制 grant，但外部动作若由本地控制面发起没有授权校验 | 中 | 开放（实验控制通道视为可信；未扩协议） |
| R-35 | `authority.mjs:686-730` | 外部动作在 `sent` 后、结果提交前进程崩溃：重启后记录停在 `sent`，没有自动对账/收尾（只能人工/后续修复）；`tool.invoke` 在账本事务外执行 | 中 | 开放（未修，需对账协议） |
| R-36 | `fake-tool.mjs:37-56` | 同一幂等键并发调用在 in-flight 窗口会重复产生副作用：两个调用都在 `byKey[key].status === 'ok'` 之前进入，sleep 后各 `effects += 1` | 中 | 开放（未修，实验工具顺序调用靠账本状态挡住） |
| R-37 | `authority.mjs:300-310` | 授权撤销时派生提交 identity 水位更新（`auth_epoch`）用 try/catch 吞掉失败；若失败，撤销已落账但副本没有新水位，后续同步/提交会得到 `stale-auth-epoch` | 低 | 开放（未修，水位最终由下一次轮换/同步补） |
| R-38 | `authority.mjs:204-216` | `#applyLogRecord` 在 A 自己提交时也增加 `authEpoch`；若本地账本重放与持久化 keys.json 中的 peers/auth 数据不一致，水位/peer 状态可能分叉；工具计费/操作审计未记录 `issuer` 之外的链路 | 低 | 开放（记录） |
| R-39 | `replica.mjs` | `gapBuffer` 只在内存、不持久化；乱序批到达后崩溃会丢缓冲，需要 A 重发补齐；同一 seq 的冲突批入缓冲前只按 seq 覆盖，不比较 hash | 低 | 开放（记录） |
| R-40 | `worker.mjs:39-45` | 测试控制通道（stdin/stdout NDJSON）无鉴权，暴露即等于本地命令执行；仅属于实验测试面 | 中 | 已接受（边界说明，见 R-30） |
| R-41 | `durable.mjs` | 快照写入是 tmp+rename，没有目录 fsync；掉电持久性未验证，只能证明进程级 SIGKILL 下的完整性 | 中 | 开放（与 R-10/R-27 同） |
| R-42 | `replica.mjs:140-169` | 设备表 `peerDevices` 不入快照/信任文件，只留在内存；B 重启后第一次 identified/key_update 之前旧表无法用于回滚判断。第一次信任建立依赖 trust 锚本身，尚无旧表可比 | 低 | 开放（记录） |

审查通过的部分：授权撤销后的 propose 一律拒绝；过期/签名被改的 grant 拒绝；数据密钥销毁后旧密文不可读；inbox/账本尾部损坏能截回并另存损坏副本；旧快照/篡改快照从 inbox 重放恢复；乱序/重复/半帧批处理不重复应用。均为既有 29 项和本轮新增测试实际执行覆盖。

## 5. P4：回归与故障注入

完整原始输出见 [`test-output-round6.txt`](test-output-round6.txt)。命令为逐文件：

```powershell
node --test --test-force-exit docs/design/stage7/g3/test/auth.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/external.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/faults.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/identity.binding.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keys.multiprocess.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keys.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keystore.failclosed.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/multiprocess.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/robustness.test.mjs
```

结果：**42 pass / 0 fail**。其中原有 7 个文件 29 项全部保持通过（没有删改既有断言），新增 `keystore.failclosed.test.mjs` 7 项、`identity.binding.test.mjs` 6 项，共 13 项新测试。

故障注入均为**真实独立子进程**（`worker.mjs` 通过 `process.kill(process.pid, 'SIGKILL')` 终止自己，由测试重启），不是同进程抛异常：

- faults：F1 发送前崩溃、F2 接收后确认前崩溃、F3 已应用 ack 未送达前崩溃、F4 轮换期间断线、F5 重放旧签名消息、F6 协议版本不一致拒收（6 项）。
- multiprocess：G3-5 发送后崩溃、G3-6 半帧崩溃、G3-7 消息篡改等（7 项）。
- keystore：A/B 密钥 JSON 损坏、校验和错、文件缺失等 fail closed 场景（7 项）。

## 6. 结论分类（按验收要求）

- **已修复且验证通过**：
  - 密钥文件损坏/缺失不再静默重置身份；首次启动与已有密钥损坏明确区分（P1，7 项）。
  - A 首次身份绑定改为带外信任锚 + 证书链验证；未配对/冒充/篡改/重放旧表/换锚均拒绝；撤销对端持久化并跨重启生效（P2，6 项）。
  - 既有 29 项全部通过；新增 13 项全部通过；原始输出落盘。
- **已实现但验证不足**：
  - 信任锚仅测试内带外写入，真实人工核对指纹/设备注册 UX 未做。
  - 轮换证书链只在同机内存/TCP 校验，没有真实多机、时钟偏差、证书过期窗口切换测试。
- **尚未实现**：
  - R-32 到 R-39、R-41、R-42 的加固（连接槽绑定、轮换与账本原子、外部动作对账、假工具并发幂等、gap 持久化、目录 fsync 等）。
- **已知限制**：
  - 单机 127.0.0.1 两进程，不是跨机验证；故障注入是 SIGKILL 不是掉电；真实外部服务未接入；本地控制通道（stdin/stdout）是测试面、不鉴权；`auth` 可选的本地 external 调用边界已在 R-34 记录。
- **生产接入阻塞项**：
  - 本轮没有动生产代码，也不应接入；G3 仍是实验层。

## 7. 提交与回退

- 分支：`stage7-g3-review-fixes`（基于 `stage7-g3` `aa655fbb`，`main` `38a13296` 未变）。
- 回退：`git revert <本轮提交号>` 即可回到第五轮状态；或 `git checkout stage7-g3` 分支留在旧状态；第五轮报告和输出文件未改。
- 若需完全丢弃：删除本地/远端 `stage7-g3-review-fixes` 分支即可，`main` 与 `stage7-g3` 不受影响。
