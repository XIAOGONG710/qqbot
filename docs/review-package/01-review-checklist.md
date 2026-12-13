# 审查清单

基线 `6c87675b`。每条都给出证据位置，可以直接在仓库里核对；「已验证」指有真跑的输出或真进程强杀，不是代码里存在对应函数。

## 1. 已经验证的功能

| 功能 | 证据 |
| --- | --- |
| 事件/记忆状态机、确认、争议、撤回 | `test/layer.test.mjs`（12 项） |
| 撤回后重启、复制目录、换模型身份均不可见 | `test/stage4-adversarial.test.mjs`（16 项） |
| 六层撤回清理（视图/实例/正文/密钥/密文/副本） | 同上；报告 §二 |
| revision 单调，缓存按版本失效 | `test/adversarial.test.mjs`、`stage4-adversarial` |
| 崩溃点恢复（撤回事务） | `test/stage5-crash.test.mjs`（5 组，六点 + 100 次随机） |
| 授权持久化四场景（A/B/C/D） | `test/stage5-auth.test.mjs`（8 项） |
| 20 进程并发幂等写入 | `test/stage5-concurrent.test.mjs`、`stage6-d9.test.mjs` |
| 授权检查与写同锁、确定性竞争窗口 | `test/stage6-d9.test.mjs`（`SC_TX_PAUSE` 屏障） |
| meta 崩溃恢复与损坏重建 | `test/stage6-meta.test.mjs`（5 组，7 个崩溃点） |
| 外部动作持久化、幂等、irreversible | `test/stage6-external.test.mjs`（5 项） |
| 锁回收、密钥丢失、重复撤回、缓存复活、租约/fencing、部分恢复 | `test/stage6-audit.test.mjs`（9 项） |
| 新记忆架构独立包（不在 `node --test` 里） | `identity-continuity/verify/run.js` 50/0，`schema-check.js` 73 条 / 14 分支，本轮本机复跑，输出在 `assets/identity-*.txt` |

一次运行：`node --test experiments/continuity-lab/test/*.test.mjs` → 93 tests / 93 pass / 0 fail（原始输出在 `assets/continuity-lab-test-results.txt`）。

## 2. 只经过合成测试的功能

- 全部实现都只跑合成数据：事件文本是 `text-i` 一类生成串，角色是虚构的，不读 `characters/`。
- 跨进程一致性、撤回、授权、外部动作的结论都来自同机多进程（`child_process.spawn`），没有第二台机器。

## 3. 尚未进行真实多机验证的功能

- 多机共享账本：没有共享存储/同步通道，`lib/remote-fence.mjs` 只是哈希链 + fencing 算法原型（4 项测试）。
- 跨机时钟、网络分区、脑裂均未验证。
- 第三阶段审计已明确：真正多环境需要事件层同步，仓库没有这条通道。

## 4. 尚未验证掉电持久性的功能

- 所有写路径没有 `fsync`/`fdatasync`。验证的都是 SIGKILL，依赖 OS 页缓存。
- 掉电可能丢最后若干条写（meta/rev.log/分片顺序不一致），恢复以 `rev.log` 最后有效记录为准：可能出现 revision 空号，不会倒退。
- 结论：**进程崩溃已验证，掉电持久性未验证**，两者不混为一谈。

## 5. 已知安全风险

1. 短文本 `sha256` 内容哈希可被字典反推（第四阶段已记录，未解决）。
2. `auth.json` 与日志双写非原子，极端崩溃下审计链可能缺一条授权事件（auth.json 更权威，重启合并后语义仍正确）。
3. 撤回依赖密钥销毁；备份若同时含密钥与密文，恢复后可重现（设计限制，靠密钥分离备份策略）。
4. 外部动作 irreversible 只能记录，没法撤销已发生副作用。
5. 30s 超龄锁回收可能误抢长事务。
6. 实验层无鉴权/网络暴露面（纯本地文件），不构成线上风险；接入前需重新评估。

## 6. 已知性能瓶颈

数据来自 `assets/stage6-perf-results.json`（1 万 / 3 万 / 10 万）：

| 指标 | 1 万 | 3 万 | 10 万 |
| --- | --- | --- | --- |
| 首载 | 170 ms | 480 ms | 1943 ms |
| 读 p50 | 1.68 ms | 1.65 ms | 2.29 ms |
| 单写 p50 | 6.55 ms | 5.43 ms | 6.77 ms |
| 快照 | 48 ms | 141 ms | 580 ms |
| 磁盘 | 2.55 MB | 7.67 MB | 25.6 MB |
| RSS | 74.7 MB | 127.6 MB | 231.6 MB |

瓶颈：首载全量重放且读两遍求稳；快照全量 `JSON.stringify`；条目全驻留内存。优化方案（分片增量快照、只驻留索引）见第六阶段报告 §6，未实现。

## 7. 生产接入阻塞项

- D4：`understanding.ts` 撤回改墓碑、去掉 100 条截断、文件加 revision — 只有方案（`docs/design/2026-12-13-continuity-stage4-protocol.md`），未动生产代码。
- 生产接线（把实验层替换/桥接 `packages/bot/src/memory/`）需设计评审与灰度方案，未开始。
- 真实角色资料迁移、线上双写、回滚演练均未做。

## 8. 需要杜旭涛批准的修改

- 任何改变她说话/行为/记忆的改动（含 D4、生产接入、线上开关）。
- 删除或迁移真实记忆数据。
- 对外发送与上线重启。
- 本资料包与第六阶段均未触发以上任何一项。
