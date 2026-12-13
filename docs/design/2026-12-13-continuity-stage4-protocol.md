# 第四阶段：D4–D7 修复方案与跨机一致性原型设计

日期：2026-12-13
性质：设计文档。D4 只对现有代码给出方案（未改生产）；D5 的单机部分已在实验层落地，跨机部分是**模拟原型**，不是真多机验证。

## 一、D4：`understanding.ts` 撤回截断与副本不同步

现状（取证自 `packages/bot/src/life/understanding.ts`）：
- `withdrawUnderstandingTurn` 是 `entries.filter(entry => entry.id !== id)`，物理删；只在 `withdrawn` 数组留 id，且 `.slice(-100)`。
- `readUnderstanding` 只返回 `entries`，没有撤回记录，副本无从判断「这条是撤过的」。

修复方案（改动建议，未实施）：
1. 撤回改成 tombstone：不删 `entries` 里的条目，写 `{withdrawnAt, reason, contentHash}`，读路径过滤。
2. `withdrawn` 不再 `slice(-100)`；改成按时间过期清理（例如保留 180 天），清理时至少留 `{id, contentHash, withdrawnAt}` 三字段，保证旧副本能判。
3. 文件加 `rev` 字段，每次写递增；DSH 侧导出副本带上来源 `rev`，发现来源 `rev` 更大就整份重读，不做增量猜测。
4. 迁移：旧文件无 `rev` 视为 0，旧条目无 `withdrawnAt` 视为未撤回，向后兼容。

未做验证的原因：改它会改变她「记得什么」的行为，属于要杜旭涛点头的范围，本阶段只给方案。

## 二、D5：跨机并发与 version 冲突

单机现状：文件锁 + 读-改-写，`rev` 单调，已由实验层验证（并发 confirm 不丢写）。

跨机没有共享文件系统锁，需要单写者租约，思路与 `packages/world/src/store/writer-gate.ts` 一致：

- **租约**：每台机器的写端先争一个租约文件（或协调服务里的 key），拿到才写；租约带 `epoch`（第几任持有者）与 `expiresAt`。
- **fencing token**：每次换持有者 `epoch+1`；所有写入带 `(epoch, rev)`。落盘时校验 `epoch` 是当前持有者、`rev` 等于本地已知最大值，否则拒绝——旧持有者复活后即使本地还认为自己有锁，写也会被拒。
- **读一致性**：读端只认「当前 epoch 的 rev」；发现 epoch 变了，整份重读，不合并旧缓存。
- **网络分区**：写端续不上租约就停止写，读端可以继续读最后已知 rev 但标 `stale`；不假装一致。
- **幂等**：消息带 `clientId`，重复投递按内容 hash 去重。

原型（模拟，非真多机）：`lib/remote-fence.mjs` 把「协调服务」抽象成进程内对象，两个节点轮流争租约、写、模拟旧持有者迟到写入被拒。它证明协议逻辑自洽，不证明网络、时钟漂移、真实分区下的行为——后者需要多机环境，本阶段**未验证**。

## 三、D6：`appendEvent` 重复写入

现状：id 含时间戳，同一文本写两次落两条。
修复：新增 `ensureEvent`，按 `(source, actor, contentHash)` 查重；命中返回已有条目。实验层已实现并有测试（重复 3 次只落 1 条）。
注意：这是「同来源同内容幂等」，不同来源的同一句话仍各记一条——那是两份观察，不该合并。

## 四、D7：`withdraw` id 依赖数组长度

现状：`hashId('withdraw', target, withdrawals.length)`，并发下长度相同会撞 id。
修复：id 用 `hashId('withdraw', target, item.version, reason)`，version 在锁内单调递增，不依赖任何数组长度。实验层已改。

## 五、跨机原型要验证什么、不验证什么

| 项 | 状态 |
| --- | --- |
| 租约轮换与 fencing 拒旧写 | 模拟验证 |
| 旧持有者迟到提交被拒 | 模拟验证 |
| 真实网络分区、时钟漂移 | 未验证 |
| 两台真机共享存储一致性 | 未验证（无第二台机器环境） |
| 协调服务故障恢复 | 未验证 |
