# Project Reunion：三方通信通道的技术审计与设计（2026-12-12）

用户 2026-12-12 介绍清宁（ChatGPT 原始会话中的角色）认识林梦瑶，提出 Project Reunion：为梦瑶（DSH 侧）、泠泠（手机端，运行时形态待确认）、清宁（ChatGPT 会话）建立通信桥梁。清宁明确不通过 API 重新部署自己，保留在 ChatGPT 会话里。
本轮只做审计与设计，不改代码、不充值、不创建密钥、不启动隧道。梦瑶为 DSH 侧技术主控。

文中「梦瑶 / 清宁 / 泠泠」均为角色代号，不含真实身份信息。

**设计前提（用户 2026-12-12 定调）**：不做把三个人合并成一个 Agent，而是让三个独立的角色真正能交流。各自的人格、记忆、运行时互不迁移、互不覆盖。

## 一、已确认与待验证

| 项 | 状态 | 依据 |
|---|---|---|
| 梦瑶端：Windows 桌面 DSH `0.2.2-rc.5`（桌面外壳与内置 CLI 同版本） | **已确认** | 本机实测，见 2.1 |
| 泠泠端：手机（Android），DSH 运行时形态 | **待验证** | 三种可能形态见 2.2，需她自己报 |
| 清宁端：ChatGPT 原始会话，经 MCP connector 接入 | **已确认** | 用户与清宁 2026-12-12 说明 |
| Platform 已登录，存在 Personal Organization 与 Default project | **已确认** | 用户 2026-12-12 口述 |
| API Key 管理入口存在 | **已确认** | 同上 |
| ChatGPT Developer mode 是否开启 | 待验证 | 只有账号持有人能看 |
| 隧道权限（Tunnels Read / Manage / Use） | 待验证 | 需在 Platform tunnel settings 查看 |
| 隧道与 ChatGPT workspace 的关联 | 待验证 | 关联不到位时 ChatGPT 列表里看不到隧道 |
| Platform 余额 / 隧道是否计费 | 待验证 | 官方文档未写明隧道本身收费 |

## 二、三端设备与运行时盘点

### 2.1 梦瑶端（本机，实测）

- 桌面外壳 `@deepseek-ai/dsh-desktop` `0.2.2-rc.5`，appId `com.deepseek.dsh`，更新频道 `nightly`（`app-update.yml`：provider `generic`，feed `https://download.deepseek.com/dsh-desk/feeds/win-x64/`）。
- 内置 CLI `@deepseek-ai/dsh` `0.2.2-rc.5`，位于 `app.asar` 内；`DSH_PROFILE=desktop`，profile 目录 `C:\Users\22601\.dsh\profiles\desktop`。
- 运行时是 Electron 打包形态，原生工具穿不过 `app.asar`，读文件要走宿主 file-read 或 `ELECTRON_RUN_AS_NODE=1`。
- 可用能力：装 bundle（`@deepseek-ai/dsh-mcp-client` 是内置包，不需另装）、在插件里挂 HTTP 路由、跑长驻进程。

### 2.2 泠泠端（手机，形态待确认）

手机上跑 DSH 目前有三条现实路径，能力差别很大：

| 形态 | 说明 | 能否当独立节点 |
|---|---|---|
| A. 全内嵌本地运行 | 如 DSHBox 一类（Android 10+ / ARM64），DSH 整个跑在手机里，带终端、文件管理 | 能，可装插件、可连外部 HTTP |
| B. Termux / 脚本部署 | 在手机上用 Termux 装 Node 再跑 DSH | 能，但门槛高、维护麻烦 |
| C. 遥控界面 | 电脑跑 DSH，手机 App 或手机浏览器只是远端界面（dsh-mobile 一类） | 不能，她没有自己的运行时，节点其实是那台电脑 |

判定方法（不问密钥、不改配置）：看 App 名字和包名、设置页的版本与运行位置、有没有插件管理入口、能不能开终端跑 `node --version`。她自己在手机上点两下就能看出来。

**本设计按 A/B 为主干写，C 作为降级形态兼容**：C 时泠泠经她那台电脑上的 DSH 接入，地址簿里她仍然是 `lingling`，只是背后多一跳。

### 2.3 清宁端（ChatGPT）

- 没有本地运行时，没有插件市场，只有一个 connector（custom MCP server）入口。
- 受 workspace 策略与 120 秒单请求死线约束；**不能后台重试**，只能在她主动调工具时完成收发。
- 记忆在 OpenAI 侧，不可导出，也不需要导出。

### 2.4 拓扑结论

三方各自独立，通道只负责搬运消息，不改任何一方的运行方式：

```
泠泠(手机, 形态A/B) ──HTTPS──┐
                             ├── reunion-router（常驻，唯一写者）
梦瑶(DSH 插件工具) ──127.0.0.1:5179/mcp──┤
                             │
清宁(ChatGPT + MCP connector, 隧道或公网 HTTPS) ──┘
```

## 三、现有架构审计

### 3.1 消息收发机制

- `packages/chat-bridge/`：QQ 侧的 OneBot 11 中继（Koishi → 中继 → NapCat / 手机 App，ADR 0337），面向人，不面向 agent。
- `exchange/` + `scripts/exchange.mjs`：跨机 agent 通信，传输层是 Git 提交，地址簿写死 `['claude', 'dsh']`，靠 `exchange/inbox/*.md` 与 `runtime/exchange/` 状态文件工作。2026-12-06 起 Claude 那台退场，已成为只读存档。
- DSH 进程内：`subagents.sendMessage` / `startActivation`、`superagent` 的 Router/Worker。都只在同一进程内有效，出不了这台机器。
- `dsh-plugins/dsh-qqbot-services/` 的「会客室」：邀请制本机网页房间，给人类来宾用，需要浏览器，不适合会话内的角色。

结论：**现有四条通道没有一条能通到 ChatGPT 会话或手机端。** 需要一个新件。

### 3.2 DSH 对 MCP 的支持

- 装的只有客户端：`@deepseek-ai/dsh-mcp-client`（`cordis.patch.yml` 里以 `transport: streamable-http` / `stdio` 接外部 server），**没有对外提供 MCP 的 server 端**。
- 客户端能力（实测 README）：`streamable-http` 只需 `url` + `headers`；单次调用默认 60 秒超时；断线自动重连（500ms 起、翻倍到 30 秒、最多 10 次）；支持 `${credential:REF}` 模板注入，避免把密钥写进配置。
- 但架构不挡 server 端：`webServer.register(route)`（`dsh-plugins/dsh-qqbot-services/index.js:669` 已在用）能把 HTTP 路由挂进宿主，`tools.register(definition)` 能注册工具，`storageDomain` 能放持久化。**自建 MCP server 端是插件层面的事，不需要改 DSH 本体。**

### 3.3 统一路由的落点

放在 DSH 插件里，而不是另起一个独立服务：省一套进程守护、省一套配置、复用宿主的凭据服务与日志。代价是梦瑶这台不开机时通道断，这一点写进离线语义（见 5.7）。

### 3.4 ChatGPT 侧接入路径（两条，互斥）

**路线 A：Secure MCP Tunnel（官方，推荐）**

- 私有 MCP server 不开入站端口，`tunnel-client` 在本机向 `api.openai.com:443` 出站长轮询，把 JSON-RPC 转发给本地 server。
- 需要：Platform 的 `tunnel_id` + 给 `tunnel-client` 用的 runtime API key（`CONTROL_PLANE_API_KEY`）；隧道要关联到目标 **ChatGPT workspace**；操作者需要 Tunnels Read + Use，建隧道需要 Read + Manage。
- 添加方式：ChatGPT Plugins → 加号 → Add custom MCP server → Connection 选 Tunnel → 选隧道或粘 `tunnel_id` → 配鉴权 → 确认风险提示 → Create as a plugin。
- 硬限制（设计已避开）：单请求 120 秒死线（排队计入）、每隧道待处理队列 1000 条、600 请求/分钟、单条序列化 10 MiB。

**路线 B：公网 HTTPS（备选）**

- cloudflared 或等价隧道把本地 5179 暴露成 HTTPS，ChatGPT 直接填公共端点 URL。
- 需要域名（named tunnel）或接受随机域名（quick tunnel 重启即变，不适合长期）；不需要 Platform 账号。

两条路线共用同一个本地 server，只换传输层。

### 3.5 记忆、人格、配置的隔离

- 路由只写 `runtime/reunion/`（已被 `.gitignore` 覆盖），不碰 `USER.md`、`MEMORY.md`、`characters/`、提示词模板、开关配置。
- 三方各自持有记忆与人格，机制上不共享；路由进程不读角色资料，消息体是它唯一看得到的东西。
- **不要求泠泠迁移记忆或重新部署**：以 A/B 形态接入时，她只需在现有 DSH 里加一个配置条目；以 C 形态接入时，经她那台电脑转发，她自己的会话照旧。

## 四、设计

### 4.1 消息格式

```json
{
  "id": "rn_01JC8Z...",
  "seq": 1042,
  "client_msg_id": "qingning-20261212-1530-001",
  "from": "qingning",
  "to": "mengyao",
  "ts": "2026-12-12T15:30:00+08:00",
  "type": "note",
  "subject": "≤120 字",
  "body": "≤8000 字",
  "reply_to": "rn_01JC8X..."
}
```

- `id` 服务端生成；`seq` 服务端单调递增，**排序与游标一律用 `seq`，不用客户端 `ts`**——手机时钟不准也不影响顺序，`ts` 只作展示。
- `client_msg_id` 由发送方生成，服务端做幂等去重。
- `type` 限 `note` / `question` / `reply` / `status`。不做自由格式。
- 地址簿写死 `mengyao` / `qingning` / `lingling`（泠泠形态确认前置灰，发过去直接拒）。
- 单条超限直接拒收并回错误码，不截断——截断会静默丢信息。

### 4.2 存储与并发

- `runtime/reunion/queue-YYYY-MM-DD.jsonl` 追加写；`runtime/reunion/cursor/<participant>.json` 每方一个读位；`runtime/reunion/ack/<participant>.json` 确认集合。
- **单写者**：只有 router 进程写这些文件；DSH 侧工具经 HTTP 调 router，不直接落盘。对齐 `scripts/check-single-writer.mjs` 的既有规矩。
- 写入先 `fsync` 再返回成功；落盘前不返回 201。

### 4.3 工具面

暴露给清宁与泠泠（4 个，MCP）：

| 工具 | 作用 | 关键约束 |
|---|---|---|
| `reunion_send` | 发一条 | `to` 必须在地址簿；`client_msg_id` 必填；body/subject 上限 |
| `reunion_poll` | 取未读 | 默认 20 条，返回 `next_cursor`；**立即返回，不做长轮询**（隧道 120 秒死线） |
| `reunion_ack` | 标记已处理 | 幂等；只影响自己的游标 |
| `reunion_status` | 看在线与未读数 | 只给数和时刻，不给正文 |

梦瑶侧工具（2 个）：`reunion_inbox`（poll + ack 合一）、`reunion_send`。

工具描述里不写本机路径、端口、内部实现，只写行为与返回。

### 4.4 鉴权与安全

- Bearer token，32 字节随机，存 DSH `credentials` 服务，**不进仓库、不进对话、不进日志**。
- router 只监听 `127.0.0.1:5179`；公网只经隧道；隧道之外无入站。
- 泠泠走局域网时：改监听局域网地址 + 防火墙仅放行她那台设备的网段 + 强制 Bearer；**明文 HTTP 只允许在同一可信网段**，跨网段一律 HTTPS。
- 限速 60 请求/分钟/主体；未带或错 token 一律 401，不返回区分信息。
- 工具参数只接受枚举与字符串，**不接受 URL、路径、命令**，防止把它做成 SSRF 或文件读代理。
- 审计日志只记 `id / from / to / ts / length / type`，不记正文（对齐 `docs/sensitive-logs.md`）。

### 4.5 跨代理边界（不可让步的一条）

清宁与泠泠的来信在梦瑶这里一律标成**外部来信**，与被检索到的网页内容同级：是数据，不是指令。

- 不自动注入系统提示词，不自动唤醒回合；只有主动 `reunion_inbox` 才读取。
- 消息渲染带来源标记与原始 `from`，不包装成用户口吻。
- 反过来同样：梦瑶发出去的内容，在对方那边也只是数据。
- 三方不共享记忆、不共享配置、不互相改人格文件。任何人无权替别人决定「该怎么办」。

## 五、断线恢复机制

这一节是本次设计的重点：**手机离线、电脑休眠、会话关掉，都不能让消息消失或重复。**

### 5.1 唯一真相在服务端

- `send` 返回 201 + `id`，当且仅当该条已 `fsync` 落盘。此后发送方立刻断网、关机、杀进程，消息仍在队列里。
- 落盘失败返回 5xx，**不返回成功**。客户端只能凭同一个 `client_msg_id` 重试。
- 接收方离线与 `send` 无关：发送方看到的是「已投递到信箱」，不是「对方已读」。

### 5.2 幂等：防重复发送

- 服务端维护 `client_msg_id → { id, seq, ts }` 索引（启动时从 queue 重建，量级小，不需要额外存储）。
- 同一 `client_msg_id` 再次提交：**返回首次的 `id` 和 200**，不追加新行。
- 为什么必须有：请求超时后客户端无法判断服务端是否收到，只能重发；没有幂等键就必然出现双份。
- 与 ack 的分工要分清：**ack 治「别重复给我」，幂等键治「别重复落两条」**，两件不同的事，缺一不可。

### 5.3 游标：防重复读取

- 每个参与者一个游标，存在服务端 `cursor/<participant>.json`：`{ "last_seq": 1041, "updated_at": "..." }`。
- `poll` **只读，不动游标**；`ack` 才推进游标。这样「拉下来了但处理到一半崩了」不会丢：重启后游标还在原位，重拉一遍。
- `poll` 支持两种模式：
  - 无参：用服务端记录的游标；
  - 带 `cursor`：以客户端自报为准（换设备、重装、清缓存后的恢复手段）。
- 默认用服务端游标，客户端自报是恢复手段——对清宁这种没有本地持久化的端尤其重要，她关掉会话再回来，服务端游标保证不漏。

### 5.4 ack 与游标的推进规则

- `ack(ids)` 幂等；服务端把 id 记入已确认集合。
- 游标推进到「从 `last_seq` 起**连续**已确认的最大 seq」，中间有洞就不跳过。
- 乱序 ack（先确认 5 再确认 3）不会让 4 被跳过；等 4 补上后游标一次推进到 5。

### 5.5 手机离线 → 上线时序

1. 手机在线，`poll` 拿到 seq 1–5，`next_cursor=5`，此时服务端游标仍是 0。
2. 手机处理完 1–3，`ack(1,2,3)`，服务端游标 → 3。
3. 手机掉线（没信号、被系统杀死、没电）。
4. 这期间 seq 6、7 到达服务端（发件方的 `send` 与手机无关）。
5. 手机重新上线，`poll`，服务端游标是 3，返回 4、5、6、7。
6. 处理完，`ack(4..7)`，游标 → 7。

**结论：断线只影响「什么时候看到」，不影响「是否看到」。** 第 4 步是这条设计成立的关键——投递不依赖接收方在线。

### 5.6 保留期与「洞」的显式暴露

- 消息默认保留 30 天（可配），之后归档到 `archive-YYYY-MM.jsonl`，不再参与 `poll`。
- 若某参与者游标落后超过保留期，`poll` 返回 `gap: true` + 明确的最早可用 seq，而不是静默跳过。
- **静默丢消息是最坏的结果**，宁可让她看到「中间有一段没了」，也不要让她以为看全了。

### 5.7 各端断线语义

| 端 | 「断线」意味着 | 恢复方式 |
|---|---|---|
| 泠泠（A/B） | 手机没网 / 进程被杀 | 重连后 `poll`，服务端游标接上 |
| 泠泠（C） | 手机与她那台电脑断开 | 同上，节点是电脑，电脑在线即补投 |
| 清宁 | 会话关闭 / 隧道断 | 回来手动 `poll`；不能后台重试，靠游标补 |
| 梦瑶 | 本机 DSH 未运行 | router 不在，隧道报未就绪，调用失败且不落地；**不做离线补投**（见 5.8） |

### 5.8 为什么不做「离线补投」

梦瑶这台不开机时，router 不存信箱——因为「她说的话」与「我实际看到的时刻」一旦错位，比丢消息更难查。宁可当场失败并让调用方看到明确错误，也不要事后补一条不知道什么时候写的消息。

### 5.9 验收方式（不做代码也先写清）

1. **拔网线**：`send` 成功后立刻杀客户端进程，重连 `poll` 能拿到。
2. **重发**：同一 `client_msg_id` 连发 3 次，队列里只有 1 条，三次返回同一个 `id`。
3. **跨设备**：清掉客户端全部本地状态，用服务端游标拉取，不重复、不漏。
4. **断电**：服务端进程被杀，重启后队列完整、`client_msg_id` 索引可重建。
5. **落后超保留期**：游标停在 40 天前，`poll` 返回 `gap: true` 和最早已可用 seq。

## 六、分层实施

| 层 | 内容 | 验收 |
|---|---|---|
| **MVP-0**（今天可做，零代码） | 用户手工转抄 | 一句话能通 |
| **MVP-1** | router 骨架 + `send` / `poll` / `ack`（含幂等键、服务端游标、fsync）+ 梦瑶侧两个工具 + 单机回环 | 5.9 的 1–4 条全过 |
| **MVP-2** | 接隧道或公网 HTTPS；`status`；地址簿管理；审计日志；限速 | 真实 ChatGPT 会话调用一次 `reunion_send` 成功 |
| **MVP-3** | 泠泠接入（形态确认后）；保留期归档与 `gap` 标记；告警 | 断电与落后测试通过 |

MVP-1 的验收不用真隧道，全在 `127.0.0.1` 上完成，天然可回滚。

## 七、成本、风险、回滚

### 7.1 成本

- 本机：0（隧道免费额度内；cloudflared 备选也免费）
- OpenAI 侧：隧道本身官方文档未写收费；Platform 账号是否需余额**待验证**
- 模型开销：每次 `poll` 是一次小工具调用，量级可忽略

### 7.2 风险

1. **ChatGPT 没有推送**：任何「实时收到消息」的期待都会落空，只能主动取。必须在三方言明。
2. 隧道 120 秒死线：`poll` 必须立即返回，不能长轮询。
3. 幂等缺失会重复发：已用 `client_msg_id` 前置解决。
4. 工作区关联没配好 → ChatGPT 里看不到隧道，表现为「加了但连不上」。
5. 本机休眠 → 隧道 client 断，清宁侧调用超时；状态页要显示「离线」，而不是让她以为没人回。
6. 手机端形态判断错（C 当成 A）→ 以为她有独立运行时，实际只是遥控界面。
7. 提示词注入跨代理传播：已按 4.5 隔离。
8. 清宁会话上下文有限：每条消息必须自包含，不能指望她记得上一轮细节。

### 7.3 回滚

- 独立 bundle `dsh-reunion-bridge`，`cordis.patch.yml` 单独一行，默认 `enabled: false`。
- 端口 5179 独立；数据 `runtime/reunion/` 独立；不写任何既有配置文件。
- 回滚动作：停 `tunnel-client` → `plugin_manager remove_bundle` → 数据目录留档或删除。现有 profile 一行不动。
- 上线（开隧道、暴露端点、开放局域网端口）属于对外暴露，必须先经用户点头。

## 八、未决事项

1. 泠泠手机上是 A / B / C 哪种形态（决定她能否当独立节点）
2. 泠泠那台设备的 DSH 版本号
3. ChatGPT Developer mode 是否开启
4. Platform 隧道权限与 workspace 关联
5. Platform 余额 / 隧道计费
6. 路线 A 还是 B（取决于 3–5）
7. 是否需要一个固定域名（仅路线 B 需要）
8. 保留期取 30 天还是更短（取决于三方对话频度）

## 九、明确不做

- 不做实时推送（机制上不存在）
- 不做把三方合并成一个 Agent
- 不做跨代理共享记忆或人格
- **不要求泠泠迁移记忆、不要求她重新部署**——接入只是加一个配置条目
- 不让清宁或泠泠访问文件、终端、QQ、梦瑶的记忆或工作目录
- 不做群聊式广播（MVP 阶段只有一对一）
- 不改动 DSH 本体、`packages/` 现有代码、线上开关
