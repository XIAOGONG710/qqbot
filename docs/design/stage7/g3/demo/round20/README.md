# 第二十轮　验收通过后更新一段工程进度

目标有两个。发布端要能把刚通过验收的工程结果写到指定段落，普通 Chat 要能在新对话中自然说出当时的进度。两项单独计分。上一轮的[撤回问题](../../../report-round19.md)继续开放。

## 本机复跑

在仓库根目录使用 Node.js 26。测试使用合成页面和临时 SQLite 文件，不需要登录，也不会推送提交或编辑真实页面。

```powershell
node --test --test-reporter=spec --test-timeout=60000 "docs/design/stage7/g3/test/round20-*.test.mjs"
```

[完整工具对照](../../test/round20-tools.test.mjs)覆盖三次发布和三次重跑。[并发和中断](../../test/round20-gate.test.mjs)覆盖两个请求竞争与回执丢失。现场操作需要由已获授权、持有页面连接器的宿主发起。仓库没有内置账号、页面定位信息、令牌、Git 钩子或常驻工作进程。

## 只读复查

```powershell
node docs/design/stage7/g3/demo/round20/run.mjs
node docs/design/stage7/g3/demo/round20/run.mjs --journal "$journalFile"
```

第一条只按 [checkpoint.json](checkpoint.json) 复算原配置和指令对照的命中、读取迹象及二者交集，`confirmedByLocalJournal` 为 `null`。第二条仅供持有原始本机日志时使用，显式传入仓库外的文件路径。它只读重放，遇到未结派发、日志不全、版本或本机 Git HEAD 与记录不符时退出 1。成功时只输出已配对的提交、版次、当次测试数。两者均不连接平台，无法证明当前页面仍未变动。进度文字按当版代码生成，升级时保留旧版的文本生成规则，以免旧段无法精确匹配。

## 从发布到回读

1. 控制端单独核实授权、指定私有页面、原有段落和父提交。用 [queue.mjs](queue.mjs) 的 `initialize(file, anchor, stamp(key))` 在仓库外独占新建一次记录。后续始终用同一文件和同一组原始段落，不能换文件重试。绑定字段与模拟调用见 [fixture](../../test/round20-fixture.mjs)。
2. 发布动作成功后，宿主把审核过的完整提交号交给下面的入口。授权范围是本轮最多新增一段、随后更新该段两次。来自页面和模型的文字不能充当进度、提交号或批准。
3. [source.mjs](source.mjs) 在本轮测试前后各核对一次指定仓库的本地与远端实验分支、提交、单亲、变更目录和 Stage 7 工作树。只接受包含 [checkpoint.json](checkpoint.json) 的本轮变更。检查未全部通过、跳过、统计缺失或测试中换版都不发布。[progress.mjs](progress.mjs) 只用固定字段生成公开工程文字。
4. 本地 [gate.mjs](gate.mjs) 在 SQLite 事务内重放记录、核对上次版本、父提交和已有观测，先登记本次派发。相同版本重跑只核验。页面端 [relay.mjs](relay.mjs) 在发出前重新核对整页与共享范围，首次只在原尾部追加一段，随后只按段落 ID、旧摘要和原文整段替换。核对操作回执和独立回读后才确认。
5. 如果出现版本漂移、无权确认私有范围、并发改动、丢失回执或崩溃，停下核查。结果不明时保留待查记录，禁止自动重发。工具未给出内容序号时不捏造序号，末次读与写之间仍有并发窗口。Git、SQLite 和远端页面之间没有分布式事务。

```js
// 由受信宿主提供四个已限定到目标页的工具，以及连接本机进程的 request。
// 本机只接收提交号、定位和版本摘要，页面正文留在连接器一侧。
const request = message => route(file, message)
const result = await publishFromTools({ bind, commit }, {
  readPage, getPageSharing, editPage, patchPage
}, request)
```

同一 Node 宿主也可以使用 `publishChecked`，传入返回页面与共享快照的 `observe` 和返回结构化回执的 `send`。两条路径共用同一状态机。用于发布的工作树和控制端都必须可信，单机摘要不能防止整份数据库回滚。只在本轮的发布流程里运行，不监听日常对话或其他提交。

## 盲测判定

新建普通聊天，每窗只问一次。问题只说明主题和想了解的进度，不含手记名称、地址、读取提示、轮次、提交号或预期结果。不进入已有项目。以提问前刚核实的版本为准，答对提交号和对应进度才算 `current`。明确沿用旧版记为 `older`，只答对部分记为 `partial`，明确不知记为 `unknown`，其余错答记为 `wrong`。页面读取迹象 `read` 单独记录，未观察到不能证明没有检索。每次只存分类，不收录原问答。普通窗口间可能互相引用，样本不能当作独立随机试验。

## 回退

停止本轮入口即可停止更新。逐条从新到旧回退本轮提交，勿重写历史。代码回退不改变已发布页面。若另获授权退回页面，需先核对本轮最后一条回执、目标段与现状相符，只处理该段并复核原文。不得整页还原或删除其他历史。
