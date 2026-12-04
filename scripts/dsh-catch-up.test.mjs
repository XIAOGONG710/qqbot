// 补回预算表（硬编码改造第八批）DSH 面板这一边：看 QQ 聊天、带着游标续读时一页几条、最多翻几页。
// 表本身的严格解析在 packages/bot/test/catch-up-params.test.ts。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { CATCH_UP_RESULT, catchUpLine, createChat } from '../dsh-plugins/dsh-qqbot-services/chat.js'
import { CATCH_UP_PARAM_DEFAULTS } from '../dsh-plugins/dsh-qqbot-services/catch-up-params.mjs'

const dir = mkdtempSync(join(tmpdir(), 'dsh-catch-up-'))
after(() => rmSync(dir, { recursive: true, force: true }))

// 和 dsh-qq-chat.test.mjs 的断线续读一样的合成记录：145 条，NapCat 按 message_seq 往回给、含边界那条
const rows = Array.from({ length: 145 }, (_, i) => ({
  message_id: i + 1, real_seq: String(i + 1), time: 1000 + Math.floor(i / 5), sender: { user_id: 200 }, message: `合成 ${i + 1}`,
}))
function napcat(available) {
  const pages = []
  const call = async (action, params) => {
    if (action === 'get_friend_list') return [{ user_id: 200 }]
    assert.equal(action, 'get_friend_msg_history')
    pages.push({ before: params.message_seq ?? null, count: params.count })
    const end = params.message_seq ? available().findIndex(row => String(row.message_id) === params.message_seq) + 1 : available().length
    return { messages: available().slice(Math.max(0, end - params.count), end) }
  }
  return { call, pages }
}
async function reconnect(budget) {
  let available = rows.slice(0, 3)
  const fake = napcat(() => available)
  const chat = createChat(fake.call, budget ? { budget } : {})
  const initial = await chat.history('private:200', 30, '100')
  available = rows
  fake.pages.length = 0
  const recovered = await chat.history('private:200', 30, '100', initial.cursor)
  return { initial, recovered, pages: fake.pages }
}

test('没设环境变量：面板用默认预算，不记日志', () => {
  assert.deepEqual({ ...CATCH_UP_RESULT.values }, { ...CATCH_UP_PARAM_DEFAULTS })
  assert.equal(catchUpLine(), undefined)
})

test('默认预算和原来一样：一页 60 条、翻三页接上游标，一条不少', async () => {
  const { recovered, pages } = await reconnect()
  assert.deepEqual(pages.map(page => page.before), [null, '86', '27'])
  assert.ok(pages.every(page => page.count === 60))
  assert.equal(recovered.incomplete, false)
  assert.deepEqual(recovered.messages.map(message => Number(message.id)), rows.slice(3).map(row => row.message_id))
})

test('最多 2 页：多页断线续读接不上，标不完整、保留旧游标', async () => {
  const { initial, recovered, pages } = await reconnect({ ...CATCH_UP_PARAM_DEFAULTS, deskHistoryPages: 2 })
  assert.equal(pages.length, 2)
  assert.equal(recovered.incomplete, true)
  assert.equal(recovered.cursor, initial.cursor)
})

test('一页 100 条：两页就接上，消息不重复', async () => {
  const { recovered, pages } = await reconnect({ ...CATCH_UP_PARAM_DEFAULTS, deskHistoryPageSize: 100 })
  assert.deepEqual(pages.map(page => page.count), [100, 100])
  assert.equal(recovered.incomplete, false)
  const ids = recovered.messages.map(message => Number(message.id))
  assert.deepEqual(ids, rows.slice(3).map(row => row.message_id))
  assert.equal(new Set(ids).size, ids.length)
})

test('原处不再留写死的数；面板启动时调过才记一行', () => {
  const source = readFileSync(new URL('../dsh-plugins/dsh-qqbot-services/chat.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /HISTORY_PAGE_SIZE = 60|HISTORY_PAGE_LIMIT = 8/)
  const index = readFileSync(new URL('../dsh-plugins/dsh-qqbot-services/index.js', import.meta.url), 'utf8')
  assert.match(index, /const catchUp = catchUpLine\(\)\s*if \(catchUp\) noteProbe\(catchUp\)/)
})

test('另开进程设 QQBOT_CATCH_UP_PARAMS：面板读到同一份；写错就全部默认', () => {
  const chat = pathToFileURL(join(import.meta.dirname, '..', 'dsh-plugins', 'dsh-qqbot-services', 'chat.js')).href
  const read = file => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(chat)}); console.log(JSON.stringify({ values: m.CATCH_UP_RESULT.values, line: m.catchUpLine() ?? null }))`],
  { encoding: 'utf8', env: { ...process.env, QQBOT_CATCH_UP_PARAMS: file } }))
  const good = join(dir, 'good.json')
  writeFileSync(good, JSON.stringify({ deskHistoryPages: 12 }))
  const tuned = read(good)
  assert.equal(tuned.values.deskHistoryPages, 12)
  assert.equal(tuned.line, '补回预算：调过 deskHistoryPages=12，其余默认')
  const bad = join(dir, 'bad.json')
  writeFileSync(bad, JSON.stringify({ deskHistoryPages: 12, deskHistoryPageSize: 10 }))
  const fallback = read(bad)
  assert.deepEqual(fallback.values, { ...CATCH_UP_PARAM_DEFAULTS })
  assert.match(fallback.line, /文件没用上（deskHistoryPageSize 超出范围/)
})
