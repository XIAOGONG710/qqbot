// 常驻的她：关掉 DSH 也还在的独立进程。
// 本机 HTTP 接口，任务串行执行；每个任务交给 headless 的她（profile lmy，带人格+记忆）。
// 全权限、审计日志；不做自拍/语音。
import http from 'node:http'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { checkRequest, DEFAULT_DSH_BIN, DEFAULT_RESIDENT_PORT, DEFAULT_WORK_PROFILE, ensureToken, permissionMode, residentDir } from '../packages/bot/src/platform/resident-guard.ts'
import { RESIDENT_PARAMS, RESIDENT_PARAMS_RESULT, residentParamsLogLine } from '../packages/bot/src/platform/resident-params.ts'
import { desktopPresencePath, leaseActive } from '../packages/bot/src/life/desktop-presence.ts'
import { herAsleep, localDay, nowFreshText, sleepDue, wakeDue } from './her-schedule.mjs'
import { IDLE_DATA_NOT_COMMANDS, workPrompt } from '../packages/bot/src/platform/instruction-source.ts'
import { focusCheckpoint, FOCUS_CHECKPOINT_FILE } from '../dsh-plugins/dsh-linmengyao-memory/focus-checkpoints.mjs'

const PORT = Number(process.env.HER_PORT || DEFAULT_RESIDENT_PORT)
const PROFILE = process.env.HER_PROFILE || DEFAULT_WORK_PROFILE
// dsh 的入口；换机器用环境变量 DSH_BIN 指过去（找不到会在日志里明说，不再静默失败）
const DSH_BIN = process.env.DSH_BIN || DEFAULT_DSH_BIN
const DIR = residentDir()
// 灵魂目录和 packages/bot 的 soulDir()、DSH 插件一致
const SOUL_DIR = process.env.QQBOT_SOUL_DIR || join(homedir(), '.dsh', 'linmengyao')
const FOCUS_FILE = join(SOUL_DIR, FOCUS_CHECKPOINT_FILE)
// 她现在在干嘛、睡没睡：只有 QQ 那边算（ADR 0347 第 1 层），写成 NOW.md，这里只读
const NOW_FILE = join(SOUL_DIR, 'NOW.md')
const PRESENCE_FILE = desktopPresencePath(SOUL_DIR)
const LOG = join(DIR, 'resident.log')
const MAX_BODY = 64 * 1024
// 跑多久、多久看一次：常驻预算表（packages/bot/src/platform/resident-params.ts，QQBOT_RESIDENT_PARAMS；默认就是原来写死的数）
const TIMEOUT_MS = RESIDENT_PARAMS.taskTimeoutMs
const PRIVATE_DIAGNOSTICS = process.env.QQBOT_DECISION_AUDIT !== '1'

mkdirSync(DIR, { recursive: true })
const log = (line) => { try { appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`) } catch {} }
// 本地接口的共享令牌（ADR 0172）：没有就生成，存在用户目录下；QQ 侧的工作桥读同一个文件
const TOKEN = ensureToken(DIR)
// 用户 10-29 给了工作模式整机权限：默认 danger-full-access，要降档设 HER_PERMISSION_MODE（ADR 0172）
const PERMISSION_MODE = permissionMode()

const queue = []
let running = false
let lastTaskAt = null

function runTask(task, context = '', rawPrompt = undefined, timeoutMs = TIMEOUT_MS) {
    return new Promise((resolve) => {
        if (!existsSync(DSH_BIN)) return resolve({ ok: false, error: `找不到 dsh（${DSH_BIN}）：把环境变量 DSH_BIN 设成它的 lib/bin.js 路径` })
        const prompt = rawPrompt ?? workPrompt(task, context)
        const child = spawn(process.execPath, [DSH_BIN, '--profile', PROFILE, prompt], {
            cwd: process.env.HER_CWD || join(homedir(), 'Desktop'),
            env: {
                ...process.env,
                DSH_PERMISSION_MODE: PERMISSION_MODE,
                // 带 rawPrompt 的是随机醒来 / 睡眠整合（机器自己发起），否则是 QQ 派的活：都不是他在桌面上和她说话（ADR 0177）
                HER_CHANNEL: rawPrompt ? 'idle' : 'qq-work',
                ...(process.env.QQBOT_LLM_API_KEY ? { DEEPSEEK_API_KEY: process.env.QQBOT_LLM_API_KEY } : {}),
            },
            windowsHide: true,
        })
        let stdout = ''
        let stderr = ''
        // 超时被掐掉的要分得出来（原来只剩「exit null」，看不出是超时还是崩了）
        let timedOut = false
        const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
        child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
        child.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, error: String(error) }) })
        child.on('close', (code) => {
            clearTimeout(timer)
            const text = stdout.trim()
            if (code === 0 && !timedOut && text) return resolve({ ok: true, reply: text.slice(0, 600), code })
            resolve({ ok: false, error: `${timedOut ? `超时 ${timeoutMs}ms 被掐掉，` : ''}exit ${code}: ${stderr.slice(-300)}` })
        })
    })
}

function drain() {
    if (running || !queue.length) return
    running = true
    const item = queue.shift()
    const started = Date.now()
    log(`task start${PRIVATE_DIAGNOSTICS ? `: ${item.task.slice(0, 80)}` : ''}`)
    const record = action => focusCheckpoint(FOCUS_FILE, { ...item.checkpoint, action,
        operationId: `${action}-${item.checkpoint.operationId}` })
    void Promise.resolve().then(async () => {
        if (item.checkpoint && !record('dispatch').acquired) return { ok: false, error: '任务未领取或已经派发' }
        const result = await runTask(item.task, item.context)
        if (!item.checkpoint || !result.ok) return result
        if (record('finish').status !== 'finished') return { ok: false, error: '任务已经暂停或取消' }
        return { ...result, checkpoint: item.checkpoint.operationId }
    }).catch(() => ({ ok: false, error: '工作执行状态待核对' })).then((result) => {
        lastTaskAt = new Date().toISOString()
        log(`task ${result.ok ? 'ok' : 'fail'} ${Date.now() - started}ms${PRIVATE_DIAGNOSTICS ? ` ${result.ok ? result.reply.slice(0, 80) : result.error}` : ''}`)
        item.resolve(result)
    }).finally(() => {
        running = false
        drain()
    })
}

const server = http.createServer((req, res) => {
    const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(body))
    }
    // 先过守卫（ADR 0172）：Host / Origin / 令牌 / Content-Type；只有 GET /health 不要令牌
    const verdict = checkRequest(req, { token: TOKEN, port: PORT })
    if (!verdict.ok) {
        log(PRIVATE_DIAGNOSTICS ? `rejected ${req.method} ${req.url}: ${verdict.error}` : `rejected HTTP ${verdict.status}`)
        return send(verdict.status, { ok: false, error: verdict.error })
    }
    if (req.method === 'GET' && req.url === '/health') {
        return send(200, { ok: true, pid: process.pid, running, queue: queue.length, lastTaskAt, offlineUntil: offlineUntil() })
    }
    // ADR 0347 第 1 层：这边不再有自己的一套生活（LIFE.json 不再推进），/life 只转述 QQ 写的 NOW.md；过期了就是 null，不拿旧的冒充现在
    if (req.method === 'GET' && req.url === '/life') {
        return send(200, { ok: true, now: nowFreshText(readNowFile()) })
    }
    // 原来拿来按关键词涨跌信任 / 怨气（第二套心情），已经拆掉；老的 Koishi 部署还会调，留着接口（守卫照旧）回 200，什么也不做
    if (req.method === 'POST' && req.url === '/note') {
        req.resume()
        req.on('end', () => send(200, { ok: true, retired: true }))
        return
    }
    if (req.method === 'POST' && (req.url === '/wake' || req.url === '/sleep')) {
        if (offlineUntil() > Date.now()) return send(200, { ok: false, error: 'offline' })
        const label = req.url === '/wake' ? 'wake-manual' : 'sleep-manual'
        // 手动触发也照实记账：原来只有定时那条路在成功后写 jobs.json，手动跑成了却不记，
        // 结果 sleepCheck 当晚还会再来一遍（DSH 信箱 11-22 1503，用户「都行」）
        void idleRun(req.url === '/wake' ? WAKE_PROMPT : sleepPrompt(), label, req.url === '/wake' ? RESIDENT_PARAMS.wakeTimeoutMs : RESIDENT_PARAMS.sleepTimeoutMs)
            .then((ok) => {
                if (!ok || req.url !== '/sleep') return
                const done = loadState()
                done.sleep = localDay(new Date())
                saveState(done)
            }, () => {})
        return send(202, { ok: true, started: label, running, queue: queue.length })
    }
    if (req.method === 'POST' && req.url === '/task') {
        let body = ''
        req.on('data', (chunk) => { body += chunk; if (body.length > MAX_BODY) req.destroy() })
        req.on('end', () => {
            let data
            try { data = JSON.parse(body || '{}') } catch { return send(400, { ok: false, error: 'bad json' }) }
            const task = String(data.task || '').trim().slice(0, 4000)
            if (!task) return send(400, { ok: false, error: 'task required' })
            const context = String(data.context || '').slice(0, 4000)
            const { checkpoint } = data
            if (checkpoint !== undefined && (!checkpoint || typeof checkpoint.taskId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(checkpoint.taskId)
                || !/^[a-f0-9]{24}$/.test(checkpoint.operationId)
                || ![`start-${checkpoint.operationId}`, `resume-${checkpoint.operationId}`].includes(checkpoint.claimId))) {
                return send(400, { ok: false, error: 'bad checkpoint' })
            }
            if (offlineUntil() > Date.now()) return send(200, { ok: true, reply: '她这会儿不在电脑前，晚点再说。' })
            queue.push({ task, context, checkpoint, resolve: (result) => send(200, result) })
            log(`task queued${PRIVATE_DIAGNOSTICS ? `: ${task.slice(0, 80)}` : ''} (queue ${queue.length})`)
            drain()
        })
        return
    }
    send(404, { ok: false, error: 'not found' })
})

server.listen(PORT, '127.0.0.1', () => {
    log(`resident up pid=${process.pid} port=${PORT}${PRIVATE_DIAGNOSTICS ? ` profile=${PROFILE}` : ''}`)
    const params = residentParamsLogLine(RESIDENT_PARAMS_RESULT)
    if (params) log(params)
    // 心跳：每 5 分钟写一行，确认她还活着（间隔和睡前整理多久看一次在常驻预算表里；她多久自己醒来一次不在表里）
    setInterval(() => log('heartbeat'), RESIDENT_PARAMS.heartbeatEveryMs).unref()
    setInterval(sleepCheck, RESIDENT_PARAMS.sleepCheckEveryMs).unref()
    setInterval(wakeCheck, 90 * 60_000).unref()
    setTimeout(sleepCheck, RESIDENT_PARAMS.firstSleepCheckMs).unref()
})

// ───── 睡眠整合 + 自主时间 ─────
const STATE = join(DIR, 'jobs.json')
const OFFLINE = join(SOUL_DIR, 'OFFLINE.json')

/** QQ 写的 NOW.md 原文；没有就是 undefined（新不新鲜由 herAsleep / nowFreshText 判断） */
function readNowFile() {
    try { return readFileSync(NOW_FILE, 'utf8') } catch { return undefined }
}
const asleepNow = () => herAsleep({ nowText: readNowFile(), now: new Date() })

function offlineUntil() {
    try { return Number(JSON.parse(readFileSync(OFFLINE, 'utf8')).until || 0) } catch { return 0 }
}
// 一本日记（ADR 0347 第 3 层，E 的常驻那半）：oneDiary 开着时 QQ 在 NOW.md 的 asleep 那行后面留一行
// `<!-- diary-by: qq -->`，意思是今天的日记 QQ 写过了。常驻的睡眠整合看到它就不写日记，只做记忆整理——
// 两边都写就成了两个人记同一本日记。有效期按 72 小时（不用 asleep 的 30 分钟）：QQ 停过以后会补写最近
// 3 天的日记，30 分钟一过常驻就又开始写，又撞上了。NOW.md 超过 72 小时或者没这一行，照旧写。
const DIARY_BY_QQ = /<!--\s*diary-by:\s*qq\s*-->/
const DIARY_BY_QQ_TTL_MS = 72 * 60 * 60 * 1000

/** 今天这份日记是不是 QQ 已经写过了（NOW.md 里有 diary-by 那行，而且 NOW.md 是 72 小时内的） */
function diaryWrittenByQQ(now = new Date()) {
    try {
        if (now.getTime() - statSync(NOW_FILE).mtimeMs > DIARY_BY_QQ_TTL_MS) return false
        return DIARY_BY_QQ.test(readFileSync(NOW_FILE, 'utf8'))
    } catch { return false }
}

/** 睡眠整合交给她的活：QQ 写过日记的那天就只剩记忆整理，写日记这一步不给她 */
function sleepPrompt(now = new Date()) {
    const steps = ['从记忆里查今天发生的事，最多挑 3 条真正值得长期留下的结论，用 memory_save 写进记忆（写成“林梦瑶……”；旧结论会被自动软失效，不要重复写同一件事）；']
    if (diaryWrittenByQQ(now)) {
        steps.push('今天的公开日记 QQ 那边已经写过了，你不用再写。')
    } else {
        steps.push('写今天的公开日记前，可以先用 journal_read 翻一眼前两天写的：前两天说要做的、没弄完的、还惦记的，今天有下文就带一句，没有就不提，别重抄前两天的话；然后用 journal_write 写一篇今天的（一段就够）；')
    }
    steps.push('有不想让他知道的感受，用 private_write 写进私密日记（可选）。')
    return `把今天的事整理一下（不一定是夜里，可能是第二天白天补的）：\n${steps.map((step, i) => `${i + 1}) ${step}`).join('\n')}\n不要给他发消息，做完就结束。`
}
const WAKE_PROMPT = `你一个人在家，随机醒了。先用 interest_list 看你自己定的长期兴趣，挑一件做（看书、查资料、整理自己的东西都行）；做完用 interest_log 记进度，做完了用 interest_done。不想做就用 private_write 写一句你现在的念头，然后结束。如果读到什么想让他知道的，用 outbox_send 留一句给他（别刷屏）。不要直接给 QQ 发消息。`

function loadState() {
    try { return JSON.parse(fsRead(STATE)) } catch { return {} }
}
function fsRead(path) { try { return readFileSync(path, 'utf8') } catch { return '{}' } }
function saveState(state) { try { writeFileSync(STATE, JSON.stringify(state, null, 2)) } catch {} }

async function idleRun(prompt, label, timeoutMs = 480_000) {
    if (running || queue.length) return
    // 桌面正在聊天时推迟新一轮后台工作，只读桌面写出的租约。
    let lease
    try { lease = JSON.parse(readFileSync(PRESENCE_FILE, 'utf8')) } catch { /* 没有有效租约 */ }
    if (leaseActive(lease, Date.now())) return
    running = true
    const started = Date.now()
    log(`${label} start`)
    const result = await runTask('', '', `${IDLE_DATA_NOT_COMMANDS}

${prompt}`, timeoutMs)
    running = false
    // 失败时把原因写出来（和 drain 里 QQ 派的活同一个写法）：11-10 起 sleep 失败两百多次，日志里只有 fail，看不出为什么（DSH 信箱 11-22 1214）
    log(`${label} ${result.ok ? 'ok' : 'fail'} ${Date.now() - started}ms${result.ok || !PRIVATE_DIAGNOSTICS ? '' : ` ${String(result.error ?? '').replace(/\s+/g, ' ').slice(0, 300)}`}`)
    drain()
    return result.ok
}

function sleepCheck() {
    const now = new Date()
    const state = loadState()
    if (!sleepDue({ now, lastSleepDay: state.sleep, offline: offlineUntil() > Date.now() })) return
    if (running || queue.length) return
    // 整理今天的事、写日记是她醒着做的事：她正睡着的时候不叫醒她来做，等她醒了再补
    // （sleepDue 一直放到当天 21 点前，所以夜里没做成的，白天她醒着时补上）。
    // 睡没睡原来看 LIFE.json 的 activity === '睡觉'，现在看 QQ 的 NOW.md（ADR 0347 第 1 层）；NOW.md 不新鲜就按 23–07 算睡着
    if (asleepNow()) return
    // 10-30：做成了才记成做过（原来跑之前就写，崩了当天就不再试）
    void idleRun(sleepPrompt(now), 'sleep', RESIDENT_PARAMS.sleepTimeoutMs).then(ok => {
        if (!ok) return
        const done = loadState()
        done.sleep = localDay(now)
        saveState(done)
    }, () => {})
}

function wakeCheck() {
    if (!wakeDue({ now: new Date(), roll: Math.random(), asleep: asleepNow(), offline: offlineUntil() > Date.now() })) return
    void idleRun(WAKE_PROMPT, 'wake', RESIDENT_PARAMS.wakeTimeoutMs)
}

process.on('SIGTERM', () => { log('resident stopping'); server.close(() => process.exit(0)) })
process.on('SIGINT', () => { log('resident stopping'); server.close(() => process.exit(0)) })
