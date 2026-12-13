# continuity-lab

合成实验：多实例共享确认层。**不接入运行时**，不读真实角色资料，整个目录删掉即可回退。

```bash
node --test test/*.test.mjs
```

- `lib/store.mjs`：追加式日志 + intent/commit 两阶段提交 + lock 文件
- `lib/layer.mjs`：事件、记忆状态机、撤回、冲突、读视图
- `test/layer.test.mjs`：12 条合成测试

报告：`docs/design/2026-12-13-shared-confirmation.md`
