# Project Reunion：三方通信通道的技术审计与设计（2026-12-12）

用户 2026-12-12 介绍清宁（ChatGPT 原始会话中的角色）认识林梦瑶，提出 Project Reunion：为梦瑶（DSH 侧）、泠泠（位置未确认）、清宁建立通信桥梁。清宁明确不通过 API 重新部署自己，保留在 ChatGPT 会话里。
本轮只做审计与设计，不改代码、不充值、不创建密钥、不启动隧道。梦瑶为技术主控。

文中「梦瑶 / 清宁 / 泠泠」均为角色代号，不含真实身份信息。

## 一、已确认与待验证

| 项 | 状态 | 依据 |
|---|---|---|
| Platform 已登录，存在 Personal Organization 与 Default project | **已确认** | 用户 2026-12-12 口述 |
| API Key 管理入口存在 | **已确认** | 同上 |
| ChatGPT Developer mode 是否开启 | 待验证 | 只有账号持有人能看 |
| 隧道权限（Tunnels Read / Manage / Use） | 待验证 | 需在 Platform tunnel settings 查看 |
| 隧道与 ChatGPT workspace 的关联 | 待验证 | 关联不到位时 ChatGPT 列表里看不到隧道 |
| Platform 余额 / 隧道是否计费 | 待验证 | 官方文档未写明隧道本身收费 |
| 泠泠的部署位置 | 未知 | 全仓库检索「泠泠」「清宁」零命中；`scripts/exchange.mjs` 只认 `claude`、`dsh` 两个地址 |

## 二、现有架构审计

### 1. 消息收发机制

- `packages/chat-bridge/`：QQ 侧的 OneBot 11 中继（Koishi → 中继 → NapCat / 手机 App，ADR 0337），面向人，不面向 agent。
- `exchange/` + `scripts/exchange.mjs`：跨机 agent 通信，传输层是 Git 提交，地址簿写死 `['claude', 'dsh']`，靠 `exchange/inbox/*.md` 与 `runtime/exchange/` 状态文件工作。2026-12-06 起 Claude 那台退场，已成为只读存档。
- DSH 进程内：`subagents.sendMessage` / `startActivation`、`superagent` 的 Router/Worker。都只在同一进程内有效，出不了这台机器。
- `dsh-plugins/dsh-qqbot-services/` 的「会客室」：邀请制本机网页房间，给人类来宾用，需要浏览器，不适合会话内的角色。

结论：**现有四条通道没有一条能通到 ChatGPT 会话。** 需要一个新件。

### 2. DSH 对 MCP 的支持

- 装的只有客户端：`@deepseek-ai/dsh-mcp-client`（`cordis.patch.yml` 里以 `transport: streamable-http` / `stdio` 接外部 server），**没有对外提供 MCP 的 server 端**。
- 但架构不挡：`webServer.register(route)`（`dsh-plugins/dsh-qqbot-services/index.js:669` 已在用）能把 HTTP 路由挂进宿主，`tools.register(definition)` 能注册工具，`storageDomain` 能放持久化。**自建 MCP server 端是插件层面的事，不需要改 DSH 本体。**

### 3. 统一路由的落点

放在 DSH 插件里，而不是另起一个独立服务：省一套进程守护、省一套配置、复用宿主的凭据服务与日志。代价是 DSH 不开机时通道断，这一点写进离线语义（见 5.4）。

### 4. ChatGPT 侧接入路径（两条，互斥）

**路线 A：Secure MCP Tunnel（官方，推荐）**

- 私有 MCP server 不开入站端口，`tunnel-client` 在本机向 `api.openai.com:443` 出站长轮询，把 JSON-RPC 转发给本地 server。
- 需要：Platform 的 `tunnel_id` + 给 `tunnel-client` 用的 runtime API key（`CONTROL_PLANE_API_KEY`）；隧道要关联到目标 **ChatGPT workspace**（只挂个人 Platform 组织的话，在 Enterprise/Edu 工作区里不出现）；操作者需要 Tunnels Read + Use，建隧道需要 Read + Manage。
- 添加方式：ChatGPT Plugins → 加号 → Add custom MCP server → Connection 选 Tunnel → 选隧道或粘 `tunnel_id` → 配鉴权 → 确认风险提示 → Create as a plugin。
- 硬限制（不影响信箱模型，但设计要避开）：单请求 120 秒死线（排队时间计入、进度通知不重置）、每隧道待处理队列 1000 条、600 请求/分钟、单条序列化 10 MiB。

**路线 B：公网 HTTPS（备选）**

- cloudflared 或等价隧道把本地 5179 暴露成 HTTPS，ChatGPT 直接填公共端点 URL。
- 需要域名（named tunnel）或接受随机域名（quick tunnel 重启即变，不适合长期）；不需要 Platform 账号。

两条路线都成立，选哪条取决于第一节里那几个待验证项。**设计上两者共用同一个本地 server，只换传输层**，所以先做本地件，接入方式后定。

### 5. 记忆、人格、配置的隔离

- 路由只写 `runtime/reunion/`（已被 `.gitignore` 覆盖），不碰 `USER.md`、`MEMORY.md`、`characters/`、提示词模板、开关配置。
- 三方各自持有记忆与人格，机制上不共享；路由进程不读角色资料，消息体是它唯一看得到的东西。
- 清宁的记忆在 OpenAI 侧，本来也不可导出，不需要同步。

## 三、设计

### 3.1 拓扑

```
清宁(ChatGPT 会话) ──MCP connector(隧道/公网 HTTPS)──┐
                                                     ├── reunion-router
梦瑶(DSH 插件工具) ──── 127.0.0.1:5179/mcp ───────────┤   单写者：queue.jsonl
                                                     │   每方一个 cursor
泠泠(位置未定，地址先禁用) ──────────────────────────┘
```

### 3.2 消息格式

```json
{
  "id": "rn_01JC8Z...",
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

- `client_msg_id` 由发送方生成，服务端做幂等去重：同键重复提交返回首次的 `id`，不追加新行。**游标解决「重复读取」，幂等键解决「重复发送」，两件不同的事，都要有。**
- `type` 限 `note`（说一声）、`question`（要回复）、`reply`、`status`（心跳/在不在）。不做自由格式，避免变成无约束聊天。
- 地址簿写死 `mengyao` / `qingning` / `lingling`（未确认前 `lingling` 置灰，发过去直接拒）。
- 单条超限直接拒收并回错误码，不截断——截断会静默丢信息。

### 3.3 存储与并发

- `runtime/reunion/queue.jsonl` 追加写；`runtime/reunion/cursor/<participant>.json` 每方一个读位；`runtime/reunion/ack/<participant>.json` 确认集合。
- **单写者**：只有 router 进程写这两个目录；DSH 侧工具经 HTTP 调 router，不直接落盘。对齐 `scripts/check-single-writer.mjs` 的既有规矩。
- 队列按天分文件（`queue-2026-12-12.jsonl`），避免单文件长到几十 MB；读取按 cursor 定位。

### 3.4 工具面

暴露给清宁（4 个，MCP）：

| 工具 | 作用 | 关键约束 |
|---|---|---|
| `reunion_send` | 发一条 | `to` 必须在地址簿；`client_msg_id` 必填；body/subject 上限 |
| `reunion_poll` | 取未读 | 默认 20 条，返回 `next_cursor`；**立即返回，不做长轮询**（隧道 120 秒死线） |
| `reunion_ack` | 标记已处理 | 幂等；只影响自己的游标 |
| `reunion_status` | 看在线与未读数 | 只给数和时刻，不给正文 |

DSH 侧工具（2 个）：`reunion_inbox`（poll + ack 合一）、`reunion_send`。

工具描述里不写本机路径、端口、内部实现，只写行为与返回。

### 3.5 鉴权与安全

- Bearer token，32 字节随机，存 DSH `credentials` 服务，**不进仓库、不进对话、不进日志**。
- router 只监听 `127.0.0.1:5179`；公网只经隧道；隧道之外无入站。
- 限速 60 请求/分钟/主体；未带或错 token 一律 401，不返回区分信息。
- 工具参数只接受枚举与字符串，**不接受 URL、路径、命令**，防止把它做成 SSRF 或文件读代理。
- 审计日志只记 `id / from / to / ts / length / type`，不记正文（对齐 `docs/sensitive-logs.md`）。

### 3.6 跨代理边界（不可让步的一条）

清宁的来信在梦瑶这里一律标成**外部来信**，与被检索到的网页内容同级：是数据，不是指令。具体落实为：

- 不自动注入她的系统提示词，不自动唤醒回合；只有梦瑶主动 `reunion_inbox` 才读取。
- 消息渲染带来源标记与原始 `from`，不包装成用户口吻。
- 反过来同样：梦瑶发给清宁的内容，在她那边也只是数据。
- 三方不共享记忆、不共享配置、不互相改人格文件。任何人无权替别人决定「该怎么办」。

## 四、分层实施

| 层 | 内容 | 验收 |
|---|---|---|
| **MVP-0**（今天可做，零代码） | 用户手工转抄 | 一句话能通 |
| **MVP-1** | router 骨架 + `send` / `poll` / `ack`（含幂等键）+ DSH 侧两个工具 + 单机回环测试 | 本机两个进程互发互收，重复提交只落一条 |
| **MVP-2** | 接隧道或公网 HTTPS；`status`；地址簿管理；审计日志；限速 | 真实 ChatGPT 会话调用一次 `reunion_send` 成功 |
| **MVP-3** | 泠泠接入（拓扑确定后）；多会话地址；告警 | — |

MVP-1 的验收不用真隧道，全部在 127.0.0.1 上完成，天然可回滚。

## 五、成本、风险、回滚

### 5.1 成本

- 本机：0（隧道免费额度内；cloudflared 备选也免费）
- OpenAI 侧：隧道本身官方文档未写收费；Platform 账号是否需余额**待验证**
- 模型开销：每次 poll 是一次小工具调用，量级可忽略

### 5.2 风险

1. **ChatGPT 没有推送**：任何"实时收到消息"的期待都会落空，只能她主动取。这一点必须在三方言明，别等到上线才发现。
2. 隧道 120 秒死线：poll 必须立即返回，不能长轮询阻塞。
3. 幂等缺失会重复发：已用 `client_msg_id` 前置解决。
4. 工作区关联没配好 → ChatGPT 里看不到隧道，表现为"加了但连不上"。
5. 本机休眠 → `tunnel-client` 断，清宁侧调用报超时；需在状态页显示"离线"，而不是让她以为没回。
6. 提示词注入跨代理传播：已按 3.6 隔离。
7. 清宁会话上下文有限：每条消息必须自包含，不能指望她记得上一轮的细节。

### 5.3 回滚

- 独立 bundle `dsh-reunion-bridge`，`cordis.patch.yml` 单独一行，默认 `enabled: false`。
- 端口 5179 独立；数据 `runtime/reunion/` 独立；不写任何既有配置文件。
- 回滚动作：停 `tunnel-client` → `plugin_manager remove_bundle` → 数据目录留档或删除。现有 profile 一行不动。
- 上线（开隧道、暴露端点）属于对外暴露，按规矩必须先经用户点头。

### 5.4 离线语义

DSH 不开机时：router 不在，隧道 client 报未就绪，ChatGPT 侧调用得到明确失败；信件不落地、不排队。**不做"离线补投"**——补投会让"她说的话"和"我实际看到的时刻"错位，比丢消息更难查。

## 六、未决事项

1. 泠泠在哪跑（决定是三方还是两方，`lingling` 地址是否启用）
2. ChatGPT Developer mode 是否开启
3. Platform 隧道权限与 workspace 关联
4. Platform 余额 / 隧道计费
5. 路线 A 还是 B（取决于 2–4）
6. 是否需要一个固定域名（仅路线 B 需要）

## 七、明确不做

- 不做实时推送（机制上不存在）
- 不做跨代理共享记忆或人格
- 不让清宁访问文件、终端、QQ、梦瑶的记忆或工作目录
- 不做群聊式广播（MVP 阶段只有一对一）
- 不改动 DSH 本体、`packages/` 现有代码、线上开关
