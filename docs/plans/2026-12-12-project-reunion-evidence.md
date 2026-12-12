# Project Reunion 协议兼容性验证证据

日期：2026-12-12
范围：只验证「泠泠那台手机能不能作为独立 MCP 节点接进来」，不涉及信箱功能实现。
主文档：`docs/plans/2026-12-12-project-reunion.md`（第二节 2.2、第五节末尾的验证等级说明）。

> 本文件是证据留档。内网地址脱敏为 `<LAN_IP>`，其余版本号、端口、协议字段均为实测原值。

## 0. 这份证据能证明什么、不能证明什么

**能证明**：

- 两端在同一张局域网里，TCP 可达。
- 泠泠那台手机上的 DSH `0.1.5-rc.2` 自带 MCP 客户端，且其 `streamable-http` 传输可用。
- 她那代客户端 SDK 能与 2.x 服务端完成 MCP 握手、协议版本协商、`tools/list`、`tools/call`。

**不能证明**（属于 MVP-1 功能验收，代码尚未开始写）：

- 投递幂等（`client_msg_id` 撞号）、游标推进、连续 ACK 语义。
- 身份隔离（`from` 由 token 推导、冒充审计）。
- 断线恢复、崩溃恢复、离线三态的区分。
- 资源限额与熔断的实际阈值。

两类验证在文档里分开记，不混用「测试通过」这个说法。

## 1. 被测两端

| 端 | 角色 | 版本 | 依据 |
|---|---|---|---|
| 梦瑶端 | Windows 桌面 DSH | 桌面外壳 `@deepseek-ai/dsh-desktop` `0.2.2-rc.5`；内置 CLI `@deepseek-ai/dsh` `0.2.2-rc.5` | 本机 `package.json` 实测 |
| 泠泠端 | Android 16 / aarch64 | App `0.1.5-rc2`（构建号 129）；内置 DSH `0.1.5-rc.2` | 她本机面板自报 |

## 2. 验证项

### 2.1 网络可达

- 本机起一个只回固定 JSON 的临时探口，绑定 `0.0.0.0:18730`。
- 泠泠用手机浏览器访问 `http://<LAN_IP>:18730/health`。
- 结果：`200`，往返 21 ms，返回体含 `"who":"reunion-probe"` 与当下时间戳。
- 核对后关闭探口，复查端口不再监听、请求不可达。

结论：两端同一 Wi-Fi，无需隧道，无需固定域名。

### 2.2 客户端能力（拆包核对，不是依赖声明推断）

- 从 registry 取 `@deepseek-ai/dsh@0.1.5-rc.2` 的 `dependencies`，含 `"@deepseek-ai/dsh-mcp-client": "^0.1.5-rc.2"`。
- 下载解包 `@deepseek-ai/dsh-mcp-client@0.1.5-rc.2`，读 `lib/index.js`：

```js
// 第 48 行
case "streamable-http": return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
```

- 配置判别联合（第 743–761 行）与本机 0.2.2 同形：

```js
transport: z.const("streamable-http"),
serverName: z.string().required().pattern(SERVER_NAME_PATTERN),
url: z.string().required(),
headers: z.dict(String).default({}),
toolCallTimeoutMs: z.number().default(DEFAULT_TOOL_CALL_TIMEOUT_MS),
failOnStartupError: z.boolean().default(false),
reconnect: Reconnect
```

- 其依赖为 `@modelcontextprotocol/sdk ^1.12.0`，实际解析到 `1.32.2`。

结论：她不需要装任何额外东西；配置项可直接按主文档第四节写给她的样例填写。

### 2.3 跨版本协议互通

- 服务端：`@modelcontextprotocol/server-everything@2.4.1`（2.x 线，等价于正式实现将采用的服务端代际），以 Streamable HTTP 起在 `0.0.0.0:3001`。
- 客户端：`@modelcontextprotocol/sdk@1.32.2`（即泠泠那版 `mcp-client` 实际会装到的版本），`StreamableHTTPClientTransport` 连 `http://<LAN_IP>:3001/mcp`。
- 结果：

```json
{
  "connected": true,
  "serverVersion": { "name": "mcp-servers/everything", "version": "2.4.1" },
  "protocolVersion": "2025-11-25",
  "toolCount": 16,
  "sampleTools": ["echo", "get-annotated-message", "get-env", "get-header-params",
                  "get-resource-links", "get-resource-reference", "get-structured-content", "get-sum"],
  "echo": { "content": [ { "type": "text", "text": "Echo: reunion-probe-ping" } ] }
}
```

结论：`1.32.2` 客户端与 2.x 服务端协商到协议 `2025-11-25`，握手、列工具、调工具三项均通过。**泠泠不需要升级 DSH，服务端也不需要降版。**

## 3. 复现步骤

```powershell
# 1) 客户端沙箱
mkdir .tmp\proto\client; cd .tmp\proto\client
npm init -y; npm i @modelcontextprotocol/sdk@1.32.2

# 2) 服务端沙箱
mkdir .tmp\proto\server; cd .tmp\proto\server
npm init -y; npm i @modelcontextprotocol/server-everything@2.4.1

# 3) 起服务端
$env:PORT='3001'; $env:HOST='0.0.0.0'
node node_modules\@modelcontextprotocol\server-everything\dist\index.js streamableHttp

# 4) 跑客户端探测（另开一个窗口）
cd .tmp\proto\client
node probe.mjs 'http://<LAN_IP>:3001/mcp'
```

探测脚本 `probe.mjs`：

```js
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const url = process.argv[2]
const transport = new StreamableHTTPClientTransport(new URL(url))
const client = new Client({ name: 'reunion-probe', version: '0.0.1' }, { capabilities: {} })
await client.connect(transport)
const tools = await client.listTools()
const echo = await client.callTool({ name: 'echo', arguments: { message: 'reunion-probe-ping' } })
console.log(JSON.stringify({ server: client.getServerVersion(), tools: tools.tools.length, echo }, null, 2))
await client.close()
```

## 4. 局限

- 服务端用的是参考实现 `server-everything`，不是本方案的服务端。它证明的是**协议层**可通，不证明正式服务端的路由、鉴权、会话策略可用。
- 一端在真机上、一端在本机，走的是同一张 Wi-Fi；跨网段、HTTPS、代理这些情形没有覆盖，MVP-1 若走局域网明文，需再确认防火墙只放行她那台设备。
- 2025-era 的 Streamable HTTP 会话会在空闲 30 分钟后被服务端结束（`SESSION_IDLE_TIMEOUT_MILLIS` 默认 1800000）。正式实现要么依赖客户端的自动重连，要么在服务端把会话策略定死——这一点归到 MVP-1 的设计里，不在本证据范围。
