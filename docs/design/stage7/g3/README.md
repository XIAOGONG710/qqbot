# G3 独立进程实验环境

本轮（第七阶段第五轮）在 `stage7-g3` 分支新增的实验层实现与测试；只用于实验，不接生产。
成果说明与 C08/C09/C10、故障注入记录见 [`../report-round5.md`](../report-round5.md)。

## 结构

- `lib/authority.mjs`：权威实例 A（单写账本、授权校验、密钥轮换、外部动作事务、同步发送端）
- `lib/replica.mjs`：副本实例 B（验签、批次校验、持久化、ack、快照/日志重建）
- `lib/worker.mjs`：子进程入口，`--role authority|replica --dir <数据目录>`，跨进程走本机 TCP
- `lib/durable.mjs`：链式日志（fsync 追加、尾部截断）与带校验和快照（损坏隔离）
- `lib/keys.mjs`：ed25519 签名/验签、AES-256-GCM 数据密钥环
- `lib/fake-tool.mjs`：本地假外部工具（独立状态文件，不触网）

## 运行测试

Windows 上 `node --test` 传目录会报 `MODULE_NOT_FOUND`，需逐文件运行：

```powershell
node --test --test-force-exit docs/design/stage7/g3/test/auth.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/external.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/faults.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keys.multiprocess.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/keys.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/multiprocess.test.mjs
node --test --test-force-exit docs/design/stage7/g3/test/robustness.test.mjs
```

实测环境 Node v26.4.0：7 个文件 29 项，29 pass / 0 fail；完整原始输出见 [`test-output-round5.txt`](test-output-round5.txt)。

## 边界

本机 loopback 两进程、进程级 SIGKILL 故障注入、假外部工具，均不等于跨机/掉电/真实外部服务验证。
