import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { isIPv4 } from 'node:net'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createController } from './controller.js'
import { activeKoishiPlugin, catchUpLine, configuredManualOwner, createChat, createNapCatManualSender, createNapCatReader } from './chat.js'
import { createCompanionRoom, createRoomReply, roomMediaLimit } from './companion-room.js'
import { createLocalPanels, panelGit } from './local-panels.js'
import { createHistoryMedia } from './history-media.js'
import { createConfigEditor } from './config-editor.js'
import { createCharacterBridge } from './character-bridge.js'
import { createPublicMemory } from './public-memory.js'
import { createLogsView, summarizeRecallLog, summarizeWatchdog } from './logs-view.js'
import { createRestoreStages } from '../../scripts/restore-stages.mjs'
import { nodeCommand } from './node-run.js'
import { failedStatus } from './status-fallback.js'
import { PANEL_PARAMS_RESULT, panelParamsLogLine } from './panel-params.mjs'
import { localStatus, mergeStatus } from './local-status.js'
import { createProjectPanels } from './project-panels.js'
import { createOffThreadHerState } from './her-state.js'
import { createHerInner, herInnerEnabled } from './her-inner.js'
import { configuredTimeZone } from './panel-time.js'

export const name = 'dsh-qqbot-services'
export const inject = ['webServer', 'connection']
const prefix = '/api/qqbot-services'
const scenePrefix = `${prefix}/home/scene/`
const sceneAssets = new Map([
  ['', ['index.html', 'text/html']],
  ['scene.css', ['scene.css', 'text/css']],
  ...['scene.js', 'state.js', 'furniture.js', 'avatar.js', 'three.module.min.js'].map(file => [file, [file, 'text/javascript']]),
])
const exec = promisify(execFile)
const localAddresses = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i

export function allowedRequest(req) {
  if (!localAddresses.includes(req.socket?.remoteAddress) || !localHost.test(req.headers?.host ?? '')) return false
  if (req.headers.forwarded || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const host = req.headers.host.toLowerCase()
  const origin = req.headers.origin?.toLowerCase()
  const trustedOrigin = origin === `http://${host}` || origin === `https://${host}`
  if (origin !== undefined && !trustedOrigin) return false
  return req.method !== 'POST' || req.headers['x-qqbot-service-panel'] === '1'
}

function authenticatedBrowser(connection, req) {
  // Route this Web route through Connection's own Host/Origin and browser checks.
  // authorizeIndex belongs to the frontend index request (it may mint a token
  // redirect or a 401); borrowing it here misreads a panel fetch as an index load.
  try {
    if (typeof connection?.requestRejection === 'function') {
      return connection.requestRejection({ headers: req.headers }) === undefined
    }
    return connection?.authorizeIndex?.(
      { method: req.method, url: prefix, headers: req.headers },
      { writeHead() {}, end() {} },
    ) === true
  } catch { return false }
}

function confirmationDigest(req, payload) {
  return createHash('sha256').update(JSON.stringify([req.headers.cookie, payload?.key, payload?.accountId, payload?.text])).digest('hex')
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return { status: 415, error: 'invalid_format' }
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > 16_384) return { status: 413, error: 'message_too_large' }
    chunks.push(buffer)
  }
  try { return { body: JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) } }
  catch { return { status: 400, error: 'invalid_message' } }
}

async function roomRoute(path, req, res, send, room, owner, guestOrigin) {
  const base = `${prefix}/room/guest/`
  const credential = /^Bearer ([A-Za-z0-9_-]{32})$/.exec(req.headers.authorization ?? '')?.[1]
  const side = owner ? `${prefix}/room/owner/` : base
  if (req.method === 'GET' && path.startsWith(side + 'media/')) {
    const id = path.slice((side + 'media/').length)
    if (!/^\d{1,12}$/.test(id)) return send(404, { error: 'not_found' })
    const media = room.media(credential, Number(id), owner)
    if (!media) return send(404, { error: 'not_found' })
    res.writeHead(200, { 'content-type': media.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    return res.end(media.body)
  }
  if (!owner && req.method === 'GET' && [base, base + 'guest.js'].includes(path)) {
    const script = path.endsWith('.js')
    const asset = readFileSync(new URL(script ? './room-guest.js' : './room-guest.html', import.meta.url))
    res.writeHead(200, {
      'content-type': script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    })
    return res.end(asset)
  }
  if (req.method !== 'POST') return send(404, { error: 'not_found' })
  const action = path.split('/').at(-1)
  if (path !== side + action) return send(404, { error: 'not_found' })
  if (owner && action === 'invite') {
    const scheme = req.socket.encrypted ? 'https' : 'http'
    const origin = guestOrigin || `${scheme}://${req.headers.host}`
    return send(200, { url: `${origin}${base}#invite=${room.invite()}` })
  }
  if (owner && action === 'close') { room.close(); return send(200, { ok: true }) }
  if (action === 'messages') {
    const messages = room.view(credential, owner)
    return messages ? send(200, { messages }) : send(403, { error: 'room_forbidden' })
  }
  if (action === 'upload') {
    if (!owner && !room.view(credential)) return send(403, { error: 'room_forbidden' })
    if (req.headers['content-type'] !== 'application/octet-stream') return send(415, { error: 'invalid_format' })
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > roomMediaLimit) return send(413, { error: 'media_too_large' })
      chunks.push(bytes)
    }
    const result = await room.postMedia(credential, Buffer.concat(chunks, size), owner)
    return send(result, { ok: result === 200 })
  }
  if ((!owner && action === 'join') || action === 'post') {
    const { body, status, error } = await readJson(req)
    if (status) return send(status, { error })
    if (action === 'join') {
      const joined = room.join(body?.invitation, body?.name)
      return joined ? send(200, { credential: joined }) : send(403, { error: 'invite_invalid' })
    }
    const result = await room.post(credential, body?.text, owner)
    return send(result, { ok: result === 200 })
  }
  return send(404, { error: 'not_found' })
}

export function createLanGuestHandler(room, origin) {
  const authority = new URL(origin).host
  return async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    const path = (req.url ?? '').split('?')[0]
    if (!req.socket?.encrypted || req.headers.host !== authority || req.headers.forwarded ||
      req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers['sec-fetch-site'] === 'cross-site' ||
      (req.headers.origin !== undefined && req.headers.origin !== origin) ||
      (req.method === 'POST' && (req.headers.origin !== origin || req.headers['x-qqbot-service-panel'] !== '1'))) {
      return send(403, { error: 'forbidden' })
    }
    if (!path.startsWith(`${prefix}/room/guest/`)) return send(404, { error: 'not_found' })
    try { return await roomRoute(path, req, res, send, room, false) }
    catch { return send(503, { error: 'room_unavailable' }) }
  }
}

function openLanRoom(config, room, root) {
  if (!config) return null
  const { host, port, certFile, keyFile } = config
  if (!isIPv4(host) || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
    || !Number.isInteger(port) || port < 1024 || port > 65535 || typeof certFile !== 'string' || typeof keyFile !== 'string') return null
  const origin = `https://${host}:${port}`
  try {
    const server = createHttpsServer({ cert: readFileSync(resolve(root, certFile)), key: readFileSync(resolve(root, keyFile)) },
      createLanGuestHandler(room, origin))
    server.on('error', () => server.close())
    server.listen(port, host)
    return { origin: () => server.listening ? origin : null, close: () => server.close() }
  } catch { return null }
}

function tail(file) {
  let fd
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const len = Math.min(48_000, size)
    const buffer = Buffer.alloc(len)
    const bytes = readSync(fd, buffer, 0, len, size - len)
    const rows = buffer.subarray(0, bytes).toString('utf8').split(/\r?\n/)
    return size > len ? rows.slice(1) : rows
  } catch { return [] }
  finally { if (fd !== undefined) closeSync(fd) }
}

export { summarizeWatchdog, summarizeRecallLog } from './logs-view.js'

export function diagnosticReport({ health, checkedAt, operation, events }) {
  const status = value => value === true ? '正常' : value === false ? '未就绪' : '未知'
  const port = key => Number.isInteger(health.ports?.[key]) && health.ports[key] > 0 && health.ports[key] <= 65535
    ? `（端口 ${health.ports[key]}）` : ''
  const connection = { connected: '最近记录为已连接', disconnected: '最近记录为断开' }
  const link = health.napcat === false || health.koishiListening === false ? '未就绪'
    : Object.hasOwn(connection, health.lastConnection?.state) ? connection[health.lastConnection.state] : '未知'
  const steps = { checking: '检查中', starting: '启动中', skipped: '已跳过', ready: '已就绪', timeout: '超时', failed: '失败', maintenance: '维护暂停' }
  const services = { napcat: 'NapCat', hindsight: 'Hindsight', koishi: 'Koishi', watchdog: '守护', backup: '备份' }
  const kinds = { watching: '开始监测', recovered: '恢复正常', starting: '尝试启动', failed: '运行异常', backup: '有记录' }
  const lines = [
    '林梦瑶 · DSH 服务诊断',
    `探测时间 ${new Date(checkedAt).toISOString()}`,
    `NapCat OneBot${port('napcat')} ${status(health.napcat)}`,
    `Hindsight${port('hindsight')} ${status(health.hindsight)}`,
    `Koishi 控制台${port('koishi')} ${status(health.koishiListening)}`,
    `Koishi → NapCat ${link}`,
    `自动守护 ${status(health.watchdog)}`,
    `维护模式 ${health.maintenance ? '开启' : '关闭'}`,
  ]
  for (const key of ['napcat', 'hindsight', 'koishi']) {
    const step = operation?.steps?.[key]
    if (Object.hasOwn(steps, step)) lines.push(`${services[key]} 启动 ${steps[step]}`)
  }
  for (const event of events.slice(0, 5)) {
    if (Object.hasOwn(services, event.service) && Object.hasOwn(kinds, event.event)
      && /^\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2}$/.test(event.at)) {
      lines.push(`${event.at} ${services[event.service]} ${kinds[event.event]}`)
    }
  }
  return lines.join('\n')
}

const tiers = ['boyfriend', 'bestie', 'girl_friend', 'known', 'classmate', 'stranger']
const modeValues = {
  groupChat: ['off', 'read', 'dryRun', 'on'],
  proactive: ['off', 'dryRun', 'on'],
  oneLife: ['off', 'read', 'export', 'desktop'],
}

export function summarizeConnectionConfig(config) {
  const plugin = activeKoishiPlugin(config)
  if (!plugin) return null
  const contacts = (Array.isArray(plugin.contacts) ? plugin.contacts : []).flatMap(contact => {
    if (!Number.isSafeInteger(contact?.qq) || contact.qq <= 0 || !tiers.includes(contact.tier)) return []
    const name = typeof contact.name === 'string' ? contact.name.trim().slice(0, 80) : ''
    return [{ qq: contact.qq, name, tier: contact.tier }]
  })
  const modes = Object.fromEntries(Object.entries(modeValues).map(([key, values]) =>
    [key, values.includes(plugin[key]) ? plugin[key] : null]))
  return { contacts, modes }
}

export function createHandler(controller, events, chat, connection, now = Date.now, details, companion) {
  const confirmations = new Map()
  let staging = false
  return async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    if (!allowedRequest(req)) return send(403, { error: 'forbidden' })
    const path = (req.url ?? '').split('?')[0]
    if (companion?.room && path.startsWith(`${prefix}/room/guest/`)) {
      try { return await roomRoute(path, req, res, send, companion.room, false) }
      catch { return send(503, { error: 'room_unavailable' }) }
    }
    if (!authenticatedBrowser(connection, req)) return send(403, { error: 'forbidden' })
    if (companion?.home && req.method === 'GET' && path.startsWith(scenePrefix)) {
      const asset = sceneAssets.get(path.slice(scenePrefix.length))
      if (!asset) return send(404, { error: 'not_found' })
      try {
        const [file, type] = asset
        const content = readFileSync(new URL(`./home-scene/${file}`, import.meta.url))
        res.writeHead(200, {
          'content-type': `${type}; charset=utf-8`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'",
        })
        return res.end(content)
      } catch { return send(503, { error: 'scene_unavailable' }) }
    }
    if (companion?.room && path.startsWith(`${prefix}/room/owner/`)) {
      try { return await roomRoute(path, req, res, send, companion.room, true, companion.guestOrigin?.()) }
      catch { return send(503, { error: 'room_unavailable' }) }
    }
    // 会客室默认关（ADR 0349 决定 1）：没开就明说，面板据此停住轮询、显示怎么开
    if (companion && !companion.room && path.startsWith(`${prefix}/room/`)) return send(404, { error: 'room_disabled' })
    if (companion?.home && req.method === 'GET' && path === `${prefix}/home`) {
      try { return send(200, await companion.home()) }
      catch { return send(503, { error: 'home_unavailable' }) }
    }
    if (companion?.character && req.method === 'GET' && path === `${prefix}/character`) {
      try { return send(200, await companion.character.load()) }
      catch { return send(503, { error: 'character_unavailable' }) }
    }
    if (companion?.character && req.method === 'POST' && [`${prefix}/character/preview`, `${prefix}/character/save`].includes(path)) {
      try {
        const { body, status, error } = await readJson(req)
        if (status) return send(status, { error })
        const result = path.endsWith('/preview') ? await companion.character.preview(body) : await companion.character.save(body)
        return send(200, result)
      } catch { return send(503, { error: 'character_unavailable' }) }
    }
    if (companion?.configEditor && req.method === 'POST' && [`${prefix}/config/preview`, `${prefix}/config/apply`].includes(path)) {
      try {
        const { body, status, error } = await readJson(req)
        if (status) return send(status, { error })
        const session = createHash('sha256').update(req.headers.cookie ?? '').digest('hex')
        const result = path.endsWith('/preview') ? companion.configEditor.preview(body, session)
          : companion.configEditor.apply(body?.ticket, session)
        return send(result.status, result)
      } catch { return send(503, { error: 'config_unavailable' }) }
    }
    if (companion?.memory && req.method === 'GET' && path === `${prefix}/memory/search`) {
      const query = new URLSearchParams((req.url ?? '').split('?')[1])
      try {
        return send(200, await companion.memory.search(query.get('q'), Number(query.get('page')), Number(query.get('limit'))))
      } catch { return send(503, { error: 'memory_unavailable' }) }
    }
    // 我们自己的项目工具（docs/plans/2026-11-26-dsh-panel-our-own.md 模块 1）：开关、效果数、提示词构成、上线预检——只读、只有数和名字
    if (req.method === 'GET' && path.startsWith(`${prefix}/project/`)) {
      if (!companion?.project) return send(404, { error: 'not_found' })
      const query = new URLSearchParams((req.url ?? '').split('?')[1])
      const kind = path.slice(`${prefix}/project/`.length)
      try {
        if (kind === 'switches') return send(200, await companion.project.switches())
        if (kind === 'metrics') {
          const days = query.has('days') ? Number(query.get('days')) : 7
          if (!Number.isInteger(days) || days < 1 || days > 31) return send(400, { error: 'invalid_query' })
          return send(200, await companion.project.metrics({ days }))
        }
        if (kind === 'inventory') return send(200, await companion.project.promptInventory())
        if (kind === 'golive') return send(200, await companion.project.golive())
        return send(404, { error: 'not_found' })
      } catch (error) { return error instanceof RangeError ? send(400, { error: 'invalid_query' }) : send(503, { error: 'project_unavailable' }) }
    }
    // 她的状态（模块 2）：记忆 / 情绪 / 她自己的账的运维数（只有数和新鲜度），加「她的一天」（她会说给他听的那些事）
    if (req.method === 'GET' && path.startsWith(`${prefix}/her/`)) {
      if (!companion?.her) return send(404, { error: 'not_found' })
      const query = new URLSearchParams((req.url ?? '').split('?')[1])
      const kind = path.slice(`${prefix}/her/`.length)
      try {
        const result = kind === 'memory' ? await companion.her.memoryHealth()
          : kind === 'emotion' ? await companion.her.emotionHealth()
          : kind === 'life' ? await companion.her.lifeHealth()
          : kind === 'qq' ? await companion.her.qqHealth()
          : kind === 'day' ? await companion.her.herDay(query.has('date') ? { date: query.get('date') } : {})
          : undefined
        if (result === undefined) return send(404, { error: 'not_found' })
        return send(200, result ?? { available: false })
      } catch { return send(503, { error: 'her_unavailable' }) }
    }
    // 她心里的（模块 3，ADR 0350）：插件配置 herInnerPanel 为 true 才有；没开就不建、不读她的文件
    if (req.method === 'GET' && path.startsWith(`${prefix}/inner/`)) {
      if (!companion?.inner) return send(404, { error: 'inner_disabled' })
      const query = new URLSearchParams((req.url ?? '').split('?')[1])
      const kind = path.slice(`${prefix}/inner/`.length)
      try {
        if (kind === 'today') return send(200, await companion.inner.today())
        if (kind === 'ledger') {
          const days = query.has('days') ? Number(query.get('days')) : 14
          if (!Number.isInteger(days) || days < 1 || days > 400) return send(400, { error: 'invalid_query' })
          return send(200, await companion.inner.ledger({ days }))
        }
        return send(404, { error: 'not_found' })
      } catch { return send(503, { error: 'inner_unavailable' }) }
    }
    if (companion?.memory && req.method === 'GET' && path === `${prefix}/memory/graph`) {
      const query = new URLSearchParams((req.url ?? '').split('?')[1])
      try { return send(200, await companion.memory.graph(query.get('q'))) }
      catch { return send(503, { error: 'memory_unavailable' }) }
    }
    if (companion?.logs && req.method === 'GET' && path === `${prefix}/logs/list`) {
      const query = new URLSearchParams((req.url ?? '').split('?')[1])
      const events = query.getAll('event').filter(Boolean)
      const result = companion.logs.list({
        source: query.get('source') ?? 'operations',
        events,
        page: Number(query.get('page')),
        limit: Number(query.get('limit')),
      })
      return result ? send(200, result) : send(400, { error: 'bad_source' })
    }
    if (companion?.logs && req.method === 'GET' && path === `${prefix}/logs/export`) {
      const query = new URLSearchParams((req.url ?? '').split('?')[1])
      const events = query.getAll('event').filter(Boolean)
      const text = companion.logs.exportText({ source: query.get('source') ?? 'operations', events })
      if (text === null) return send(400, { error: 'bad_source' })
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      return res.end(text)
    }
    if (details && req.method === 'GET' && path.startsWith(`${prefix}/details/`)) {
      const kind = path.slice(`${prefix}/details/`.length)
      if (!['access', 'backups', 'books', 'library', 'memory', 'versions', 'restore-check', 'logs'].includes(kind)) return send(404, { error: 'not_found' })
      try {
        const data = await details(kind, new URLSearchParams((req.url ?? '').split('?')[1]))
        if (data === null && kind === 'restore-check') return send(404, { error: 'backup_not_found' })
        return data === null ? send(503, { error: 'details_unavailable' }) : send(200, data)
      } catch { return send(503, { error: 'details_unavailable' }) }
    }
    if (companion?.sticker && req.method === 'GET' && path.startsWith(`${prefix}/sticker/`)) {
      try {
        const image = await companion.sticker(path.slice(`${prefix}/sticker/`.length))
        if (!image) return send(404, { error: 'not_found' })
        res.writeHead(200, { 'content-type': image.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        return res.end(image.body)
      } catch { return send(404, { error: 'not_found' }) }
    }
    if (chat?.media && req.method === 'GET' && path.startsWith(`${prefix}/chat/media/`)) {
      const id = path.slice(`${prefix}/chat/media/`.length)
      if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return send(404, { error: 'not_found' })
      try {
        const media = await chat.media(id)
        if (!media) return send(404, { error: 'not_found' })
        res.writeHead(200, { 'content-type': media.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        return res.end(media.body)
      } catch { return send(404, { error: 'not_found' }) }
    }
    if (companion?.restoreDrill && req.method === 'POST' && path === `${prefix}/backup/restore-drill`) {
      try {
        const { body, status, error } = await readJson(req)
        if (status) return send(status, { error })
        if (typeof body?.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.day)) return send(400, { error: 'invalid_backup' })
        if (body.keep !== undefined && typeof body.keep !== 'boolean') return send(400, { error: 'invalid_backup' })
        const result = await companion.restoreDrill(body.day, body.keep === true)
        return typeof result === 'number' ? send(result, { ok: result === 200 }) : send(200, result)
      } catch { return send(503, { error: 'restore_drill_failed' }) }
    }
    if (companion?.restoreStages && req.method === 'GET' && path === `${prefix}/backup/stages`) {
      const day = new URLSearchParams((req.url ?? '').split('?')[1]).get('day')
      if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(400, { error: 'invalid_backup' })
      return send(200, { day, stages: companion.restoreStages.stages })
    }
    if (companion?.restoreStages && req.method === 'POST' && path === `${prefix}/backup/stage`) {
      // 和别的读请求体的路由一样兜住：请求体读到一半断开、阶段里抛错，都不能让 handler 的 Promise 被拒绝
      try {
        const { body, status, error } = await readJson(req)
        if (status) return send(status, { error })
        if (typeof body?.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.day)) return send(400, { error: 'invalid_backup' })
        // 正式切换不在这里执行：只把运行手册的步骤交出去。
        if (body.stage === 'switch') {
          const plan = companion.restoreStages.switchPlan(body.day)
          return plan.ok ? send(403, { error: 'needs_approval', ...plan }) : send(404, { error: 'backup_not_found' })
        }
        if (!['artifacts', 'files', 'database'].includes(body.stage)) return send(400, { error: 'invalid_stage' })
        // 同一时间只跑一个阶段：解压和复制 dump 都不便宜
        if (staging) return send(409, { error: 'stage_busy' })
        staging = true
        try { return send(200, await companion.restoreStages[body.stage](body.day)) }
        finally { staging = false }
      } catch { return send(503, { error: 'restore_stage_failed' }) }
    }
    if (chat && path.startsWith(`${prefix}/chat/`)) {
      if (req.method !== 'POST') return send(403, { error: 'forbidden' })
      const query = new URLSearchParams((req.url ?? '').split('?')[1])
      try {
        if (path === `${prefix}/chat/list`) return send(200, await chat.list())
        if (path === `${prefix}/chat/history`) {
          const history = await chat.history(query.get('key'), query.get('count'), query.get('accountId'), query.get('after'))
          return history ? send(200, history) : send(404, { error: 'unknown_conversation' })
        }
        if (path === `${prefix}/chat/prepare` || path === `${prefix}/chat/send`) {
          const { body: payload, status, error } = await readJson(req)
          if (status) return send(status, { error })
          if (path === `${prefix}/chat/prepare`) {
            const result = await chat.prepare(payload)
            if (result.status !== 200) return send(result.status, { error: result.error })
            const time = now()
            for (const [key, value] of confirmations) {
              if (value.expires <= time) confirmations.delete(key)
            }
            if (confirmations.size >= 64) confirmations.delete(confirmations.keys().next().value)
            const confirmation = randomBytes(32).toString('base64url')
            confirmations.set(confirmation, { expires: time + 120_000, digest: confirmationDigest(req, payload) })
            return send(200, { confirmation, preview: result.preview })
          }
          const confirmation = confirmations.get(payload?.confirmation)
          if (!confirmation || confirmation.expires <= now() || confirmation.digest !== confirmationDigest(req, payload)) {
            return send(403, { error: 'confirmation_required' })
          }
          confirmations.delete(payload.confirmation)
          const result = await chat.send(payload)
          return send(result.status, { error: result.error })
        }
        return send(404, { error: 'not_found' })
      } catch { return send(503, { error: 'qq_unavailable' }) }
    }
    if (req.method === 'GET' && path === `${prefix}/state`) {
      try {
        const state = { ...await controller.state(), events: events() }
        return send(200, { ...state, diagnostic: diagnosticReport(state), panels: { herInner: Boolean(companion?.inner) } })
      }
      catch { return send(503, { error: 'status_unavailable' }) }
    }
    if (req.method === 'POST' && path.startsWith(`${prefix}/start/`)) {
      const result = controller.start(path.slice(`${prefix}/start/`.length))
      const code = { accepted: 202, busy: 409, invalid: 400, unavailable: 503 }[result]
      return send(code, { result })
    }
    return send(404, { error: 'not_found' })
  }
}

function launchService(root, service) {
  const logDir = join(root, 'runtime', 'boot')
  mkdirSync(logDir, { recursive: true })
  const file = openSync(join(logDir, `${service}-panel.log`), 'a')
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      join(root, 'scripts', 'start-managed-service.ps1'), '-Service', service],
    { cwd: root, windowsHide: true, detached: true, stdio: ['ignore', file, file],
      ...(service === 'hindsight' ? { env: { ...process.env, HINDSIGHT_API_SKIP_LLM_VERIFICATION: 'true' } } : {}) })
    return new Promise((done, fail) => {
      child.once('error', fail)
      child.once('spawn', () => { child.unref(); done() })
    })
  } finally { closeSync(file) }
}

/** 会客室开没开：只认插件配置里明写的 companionRoom: true（ADR 0349，默认关） */
export const companionRoomEnabled = config => config?.companionRoom === true

export function apply(ctx, config = {}) {
  const root = realpathSync(resolve(config.repoRoot || join(dirname(fileURLToPath(import.meta.url)), '../..')))
  const probeLog = join(root, 'runtime', 'log', 'panel-probe.log')
  let lastNote = ''
  const noteProbe = text => {
    // 子进程一直失败时每 30 秒一次：同样的原因只记一行，探测日志不再无限变长
    if (text === lastNote) return
    lastNote = text
    try {
      mkdirSync(dirname(probeLog), { recursive: true })
      appendFileSync(probeLog, `${new Date().toISOString()} ${text}\n`)
    } catch { /* 写不进去也不影响面板 */ }
  }
  // 补回预算调过或文件不对时，在面板的探测日志里记一行（全部默认不记）
  const catchUp = catchUpLine()
  if (catchUp) noteProbe(catchUp)
  const panelParams = panelParamsLogLine(PANEL_PARAMS_RESULT)
  if (panelParams) noteProbe(panelParams)
  let detailed = null
  let detailedAt = 0
  let probing = false
  // 详细状态要起子进程，慢而且可能起不来；它只做补充，首页先给本地探测的结果。
  function detailedStatus() {
    if (probing || Date.now() - detailedAt < 30_000) return detailed
    probing = true
    const node = nodeCommand()
    exec(node.command, [join(root, 'scripts', 'services-watchdog.mjs'), '--once', '--local-only'], {
      cwd: root, timeout: 20_000, windowsHide: true, maxBuffer: 32_000, env: node.env,
    })
      .then(({ stdout }) => { detailed = JSON.parse(stdout) })
      .catch(error => {
        detailed = null
        noteProbe(`${node.command} ${String(error?.message ?? error).slice(0, 200)}`)
      })
      .finally(() => { detailedAt = Date.now(); probing = false })
    return detailed
  }
  const controller = createController({
    async probe() {
      try {
        return mergeStatus(await localStatus({ root }), detailedStatus())
      } catch (error) {
        noteProbe(`local ${String(error?.message ?? error).slice(0, 200)}`)
        return failedStatus(error)
      }
    },
    launch: service => launchService(root, service),
    sleep,
  })
  const events = () => summarizeWatchdog(tail(join(root, 'runtime', 'services-watchdog.log')))
  const configPath = resolve(root, process.env.QQBOT_KOISHI_DIR || 'runtime/koishi', 'koishi.yml')
  const require = createRequire(join(root, 'package.json'))
  const readKoishiConfig = () => {
    try { return require('js-yaml').load(readFileSync(configPath, 'utf8')) }
    catch { return null }
  }
  const manualOwner = () => configuredManualOwner(readKoishiConfig())
  const local = createLocalPanels({ root, readConfig: readKoishiConfig, hindsightUrl: process.env.QQBOT_HINDSIGHT_URL, runGit: panelGit(root, exec) })
  const details = async (kind, query) => {
    if (kind === 'access') return summarizeConnectionConfig(readKoishiConfig())
    if (kind === 'logs') return {
      operations: summarizeWatchdog(tail(join(root, 'runtime', 'services-watchdog.log')), 120),
      recall: summarizeRecallLog(tail(join(homedir(), '.dsh', 'linmengyao-memory.log'))),
    }
    if (kind !== 'backups') return local.details(kind, query)
    const { backupEntries } = await import(pathToFileURL(join(root, 'scripts', 'backup-state.mjs')).href)
    return backupEntries(join(root, 'runtime', 'backups'))
      .sort((a, b) => b.name.localeCompare(a.name, 'zh-CN')).slice(0, 14)
  }
  const token = process.env.QQBOT_ONEBOT_TOKEN
  const ownerId = manualOwner()
  const send = createNapCatManualSender({ token, ownerId })
  const sniff = async bytes => {
    const { sniffMime } = await import(pathToFileURL(join(root, 'packages', 'chat-bridge', 'src', 'media.ts')).href)
    return sniffMime(bytes)
  }
  const chat = createChat(createNapCatReader({ token }), {
    ownerId,
    historyMedia: createHistoryMedia({ sniffMime: sniff }),
    send: message => {
      if (manualOwner() !== ownerId) throw Error('manual_owner_changed')
      return send(message)
    },
  })
  // 会客室默认关（ADR 0349 决定 1，她说「得看进来的是谁」）：插件配置 companionRoom 为 true 才建房间、开局域网监听、调模型；开它要用户点头
  const room = companionRoomEnabled(config)
    ? createCompanionRoom({ sniffMime: sniff, reply: createRoomReply({ key: process.env.QQBOT_LLM_API_KEY, model: config.roomModel }) })
    : undefined
  const lane = room ? openLanRoom(config.roomLan, room, root) : null
  const homeFile = resolve(process.env.QQBOT_SOUL_DIR || join(homedir(), '.dsh', 'linmengyao'), 'HOME-PUBLIC.json')
  const characterDir = resolve(root, config.characterDir || 'characters/linmengyao')
  let drilling = false
  const soulDir = resolve(process.env.QQBOT_SOUL_DIR || join(homedir(), '.dsh', 'linmengyao'))
  const companion = {
    room,
    project: createProjectPanels({ root, readConfig: readKoishiConfig }),
    // 她的状态：几本账在子进程里读（panel-jobs.js），不卡 DSH 主线程
    her: createOffThreadHerState({ root, readConfig: readKoishiConfig, soulDir, hindsightUrl: process.env.QQBOT_HINDSIGHT_URL }),
    // 她心里的（ADR 0350）：默认关，先问她、用户点头再开；她的一天按 bot 的时区（koishi.yml 里 qqbot 的 timeZone）
    inner: herInnerEnabled(config) ? createHerInner({ soulDir, root, timeZone: () => configuredTimeZone(readKoishiConfig()) }) : undefined,
    configEditor: createConfigEditor({ file: configPath, yaml: require('js-yaml') }),
    memory: createPublicMemory({
      root,
      readConfig: readKoishiConfig,
      hindsightUrl: process.env.QQBOT_HINDSIGHT_URL,
    }),
    character: createCharacterBridge({
      root,
      sourceDir: join(characterDir, 'source'),
      stDir: join(characterDir, 'st'),
      prefix: config.characterPrefix || 'linmengyao',
      note: text => noteProbe(`character ${text}`),
    }),
    logs: createLogsView({ root }),
    restoreStages: createRestoreStages({ root, log: text => noteProbe(`restore ${text}`) }),
    guestOrigin: () => lane?.origin(),
    sticker: local.sticker,
    async restoreDrill(day, keep) {
      if (drilling) return 409
      drilling = true
      try {
        if (!await local.details('restore-check', new URLSearchParams({ day }))) return 404
        const target = keep ? `runtime/restore-drills/panel-${day}-${randomBytes(8).toString('hex')}` : null
        const args = [join(root, 'scripts', 'restore-drill.mjs'), '--backup', join(root, 'runtime', 'backups', day)]
        if (target) args.push('--target', join(root, target), '--keep')
        const node = nodeCommand()
        await exec(node.command, args, {
          cwd: root, timeout: 660_000, windowsHide: true, maxBuffer: 16_384, env: node.env,
        })
        return { ok: true, target }
      } finally { drilling = false }
    },
    async home() {
      const { homePlaces, homeActivities, readPublishedHomeStatus } =
        await import(pathToFileURL(join(root, 'dsh-plugins', 'dsh-linmengyao-memory', 'home-status.js')).href)
      return { places: homePlaces, activities: homeActivities, status: readPublishedHomeStatus(homeFile) }
    },
  }
  const unregister = ctx.webServer.register({
    kind: 'prefix', path: prefix, handler: createHandler(controller, events, chat, ctx.connection, Date.now, details, companion),
  })
  ctx.on('dispose', () => { lane?.close(); room?.close(); controller.dispose(); unregister() })
}
