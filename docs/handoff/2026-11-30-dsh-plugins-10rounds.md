# DSH 插件 10 轮改造交接（2026-11-30）

- 第 1 轮：把 `.tmp/plugins/dsh-image-studio/` 原样搬到 `dsh-plugins/dsh-image-studio/`（13 个 lib 文件 + package.json，包名不变）；原目录缺 README/LICENSE/cordis.patch.yml（package.json 里都引用了），从上游补回，README 顶部加了「这是原版，改造见文末」。验证：`node --check` 13 个 lib/*.js 全过。剩余问题：README 的自检段列了 6 个 smoke 脚本，但 .tmp 源包里没有 tests/ 目录，这些脚本目前跑不了；未装插件、未重启 DSH（按硬约束）。
