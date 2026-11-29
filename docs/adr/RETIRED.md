# 已退场（生成的，别手改）

> 由 `node scripts/adr-map.mjs --out docs/adr/MAP.md` 生成（和 MAP.md 一起写出）。
> 原件仍在 `docs/adr/` 里保留——ADR 不可变，这份只是"别再照它改代码"的提示。

## 状态写着已删的

| ADR | 标题 | 为什么 |
|---|---|---|
| [0110](0110-photo-shares.md) | 她主动发照片——喂完土豆拍了一张（配置 `photoShares`，默认关） | 2026-11-24 用户拍板（减法单子 二.2）：从没上过线，开关 `photoShares` 和代码一起删了 |
| [0117](0117-his-hours.md) | 按他平时在线的钟头排（配置 `hisHours`，默认关） | 2026-11-24 用户拍板（减法单子 二.2）：从没上过线，开关 `hisHours` 和代码一起删了 |
| [0128](0128-food-photos.md) | 吃的照片（配置 `foodPhotos`，默认关，要 `photos` 和 `menu` 开着） | 2026-11-24 用户拍板（减法单子 二.2）：从没上过线，开关 `foodPhotos` 和代码一起删了 |
| [0209](0209-strangers.md) | 陌生人私聊——签名写明是 AI、每天上限、只打招呼先不回、未成年人不陪 | 2026-11-24 用户拍板（减法单子 二.2）：从没上过线，开关 `unlistedFriends` 和代码一起删了 |

## 状态写着分支、但分支早就不存在、也没有任何开关的

| ADR | 标题 | 为什么 |
|---|---|---|
| [0078](0078-wake-jitter.md) | 起床时刻每天不一样 | 状态写「已实现，未上线」，分支 `claude/wake-jitter` 已不存在；该 ADR 没有任何开关 |
| [0080](0080-share-cards.md) | 他分享的链接、转发的聊天记录、发的文件，她看得懂 | 状态写「已实现，未上线」，分支 `claude/share-cards` 已不存在；该 ADR 没有任何开关 |
| [0081](0081-quote-reply-read.md) | 他引用她的某句话再回，她看得到被引用的是哪句 | 状态写「已实现，未上线」，分支 `claude/quote-read` 已不存在；该 ADR 没有任何开关 |
| [0085](0085-napcat-probe.md) | NapCat 探针——在你在场时一次验完「没在真 QQ 上试过」的那些动作 | 状态写「已实现，2026-10-19 在线上跑过两次」，分支 `claude/napcat-probe` 已不存在；该 ADR 没有任何开关 |
| [0088](0088-her-temper-with-him.md) | 她对他的脾气——先傲娇、再软；被冷落会生气（男朋友档） | 状态写「草稿，未上线」，分支 `claude/her-temper` 已不存在；该 ADR 没有任何开关 |
| [0091](0091-reply-shape.md) | 形状控制——按他说的长短定她每条最多几个字；加上一把「像不像真人」的尺子 | 状态写「已实现，未合并、未上线、未开启」，分支 `claude/bilibili-account` 已不存在；该 ADR 没有任何开关 |
| [0165](0165-net-alert-helpers.md) | 断网时也用她的号告诉能动虚拟机的人（net-alert helpers） | 状态写「已实现，未上线」，分支 `claude/net-alert-helpers` 已不存在；该 ADR 没有任何开关 |
| [0167](0167-selfcheck.md) | 人格自检（只读报告）+ 四条外部做法的取舍 | 状态写「已实现」，分支 `dsh/qq-control` 已不存在；该 ADR 没有任何开关 |

## 被后来者取代的

| ADR | 标题 | 为什么 |
|---|---|---|
| [0001](0001-repository-structure.md) | 仓库结构——上游以子模块引入，自有代码独立存放 | 状态写明「已被 [ADR 0002](0002-standalone-runtime.md) 取代」 |
| [0143](0143-qzone-peek.md) | 她看好友的 QQ 空间（用她自己的登录态） | 状态写明「已被 [ADR 0145](0145-qzone-friends-feed.md) 取代」 |
