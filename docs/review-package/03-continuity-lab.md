# 连续性实验室（第六阶段最终版）

目录：`experiments/continuity-lab/`，基线提交 `6c87675b`。实验层，不接入运行时；删掉整个目录即可回退。

## 1. 文件清单

```
experiments/continuity-lab/
├── README.md                    实验说明（早期版，仍可用）
├── package.json                 type: module，无依赖
├── lib/
│   ├── store2.mjs               分片追加日志 + 文件锁 + 快照（第六阶段）
│   ├── layer2.mjs               事件/确认/撤回/授权/租约/外部动作（第六阶段主实现）
│   ├── remote-fence.mjs         跨机 fencing 哈希链原型
│   ├── store.mjs                第二阶段旧存储（对照，保留）
│   └── layer.mjs                第二阶段旧确认层（对照，保留）
├── test/
│   ├── layer.test.mjs                 12 项（旧实现）
│   ├── adversarial.test.mjs           12 项（旧实现对抗）
│   ├── remote-fence.test.mjs          4 项
│   ├── stage4-adversarial.test.mjs    16 项（撤回/缓存/副本）
│   ├── stage5-crash.test.mjs          崩溃点 + 100 次随机
│   ├── stage5-auth.test.mjs           8 项
│   ├── stage5-concurrent.test.mjs     20 进程并发
│   ├── stage6-d9.test.mjs             6 项（确定性竞争）
│   ├── stage6-meta.test.mjs           5 组（meta 崩溃恢复）
│   ├── stage6-external.test.mjs       5 项
│   ├── stage6-audit.test.mjs          9 项（安全审计）
│   └── helpers/worker.mjs             子进程 worker（11 种 action）
└── bench/
    ├── stage6-perf.mjs          1万/3万/10万 基准
    ├── perf.mjs、perf2.mjs      第四阶段基准（对照）
    └── results-stage4.json      第四阶段原始结果
```

## 2. 运行

在仓库根目录：

```bash
node --test experiments/continuity-lab/test/*.test.mjs
node experiments/continuity-lab/bench/stage6-perf.mjs 10000,30000,100000
```

要求 Node ≥ 22（项目环境 Node 26），无第三方依赖，不需要 API key、网络或模型额度。

## 3. 本次运行结果（2026-12-13，本机）

- 测试：`tests 93 / pass 93 / fail 0`，耗时约 28s。原始输出：`assets/continuity-lab-test-results.txt`。
- 性能：原始输出：`assets/stage6-perf-results.json`。

| n | 首载 | 读 p50 | 单写 p50 | 快照 | 磁盘 | RSS |
| --- | --- | --- | --- | --- | --- | --- |
| 10000 | 170 ms | 1.68 ms | 6.55 ms | 48 ms | 2.55 MB | 74.7 MB |
| 30000 | 480 ms | 1.65 ms | 5.43 ms | 141 ms | 7.67 MB | 127.6 MB |
| 100000 | 1943 ms | 2.29 ms | 6.77 ms | 580 ms | 25.6 MB | 231.6 MB |

造数直写账本（跳过加密），写入测完整 `appendEvent`（含 AES-256-GCM）。

## 4. 故障注入怎么做的

- `SC_CRASH_AT=<point>`：子进程在指定点 `process.kill(process.pid,'SIGKILL')`，父进程用 `spawnSync` 等退出码，再起新实例检查文件、密钥、缓存、读结果。点包括：`before-intent`、`before-destroy`、`after-destroy`、`before-meta-write`、`during-meta-write`、`after-meta-write` 等。
- `SC_TX_PAUSE=<prefix>`：子进程取锁前写 `<prefix>.ready` 并等待 `<prefix>.go`；主进程完成撤销后写 go，用来制造确定性的「已通过检查、尚未写」窗口，不靠随机压力。
- 20 进程并发用 `spawnSync` 逐个启动，成功/失败与落盘事件逐条核对。

## 5. 怎样独立复现某个结论

| 想核对 | 跑什么 |
| --- | --- |
| 撤回不可复活 | `node --test experiments/continuity-lab/test/stage4-adversarial.test.mjs` |
| 撤回事务崩溃恢复 | `… test/stage5-crash.test.mjs` |
| 授权撤销四场景 | `… test/stage5-auth.test.mjs` |
| 20 进程幂等 | `… test/stage5-concurrent.test.mjs` |
| 授权竞争窗口 | `… test/stage6-d9.test.mjs` |
| meta 损坏恢复 | `… test/stage6-meta.test.mjs` |
| 外部动作事务 | `… test/stage6-external.test.mjs` |
| 审计清单 15 项 | `… test/stage6-audit.test.mjs` |

## 6. 复现时可能遇到的平台差异

- 文件锁依赖 Windows 语义（`wx` 创建、`EEXIST` 判占用）；Linux 下 `pid` 存活检查用 `process.kill(pid,0)`，Windows 用同样的调用，语义略有差异。
- 测试里用了 `spawnSync(process.execPath)`，Windows 下路径含空格时由参数数组处理，不经过 shell。
- 30s 超龄锁回收是兜底，正常测试不会触发。

## 7. 边界

- 不读 `characters/`、不读 `runtime/`、不连接 QQ/NapCat、不调用模型。
- 所有数据在 `os.tmpdir()` 下创建，测试结束清理。
- 生产代码零引用，`git grep continuity-lab -- packages/` 为空。
