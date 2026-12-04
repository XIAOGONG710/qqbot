// 常驻预算表（硬编码改造第九批「Koishi、设备与常驻」）：表本身、常驻进程和 QQ 工作桥的接线。
// 常驻进程只在临时目录、临时端口上起，干活的 dsh 换成合成脚本，不连模型、不碰真的常驻目录。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DEFAULT_DSH_BIN, DEFAULT_RESIDENT_PORT, DEFAULT_WORK_PROFILE, readToken, TOKEN_HEADER } from '../src/platform/resident-guard.ts';
import {
    RESIDENT_PARAMS, RESIDENT_PARAMS_RESULT, RESIDENT_PARAM_DEFAULTS, RESIDENT_PARAM_KEYS, RESIDENT_PARAM_SPECS, loadResidentParams, residentParamsLogLine, resolveResidentParams,
} from '../src/platform/resident-params.ts';
import { ENV_SETTINGS } from '../src/platform/features.ts';

const root = resolve(import.meta.dirname, '../../..');
const source = (path: string) => readFileSync(join(root, path), 'utf8');
const dirs: string[] = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'qqbot-resident-params-')); dirs.push(dir); return dir; };
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

describe('默认值就是原来写死的数', () => {
    test('逐项对照', () => {
        assert.deepEqual({ ...RESIDENT_PARAM_DEFAULTS }, {
            taskTimeoutMs: 180_000, wakeTimeoutMs: 300_000, sleepTimeoutMs: 600_000,
            heartbeatEveryMs: 300_000, sleepCheckEveryMs: 1_800_000, firstSleepCheckMs: 60_000,
        });
        assert.equal(DEFAULT_RESIDENT_PORT, 7777);
        assert.equal(DEFAULT_WORK_PROFILE, 'lmy');
        assert.equal(DEFAULT_DSH_BIN, 'D:/nodejs/global/node_modules/@deepseek-ai/dsh/lib/bin.js');
    });
    test('没设环境变量：用默认值，不记日志', () => {
        assert.deepEqual({ ...RESIDENT_PARAMS }, { ...RESIDENT_PARAM_DEFAULTS });
        assert.equal(residentParamsLogLine(RESIDENT_PARAMS_RESULT), undefined);
    });
    test('每一项都写了原来在哪、是什么、谁读；默认值在范围里；环境变量登记了', () => {
        for (const key of RESIDENT_PARAM_KEYS) {
            const spec = RESIDENT_PARAM_SPECS[key];
            assert.ok(spec.where && spec.note && spec.readers.length, key);
            assert.ok(spec.value >= spec.min && spec.value <= spec.max, key);
        }
        assert.ok(ENV_SETTINGS.includes('QQBOT_RESIDENT_PARAMS'));
    });
    test('常驻和工作桥不再各写一份：时限、端口、profile、dsh 路径都只在一处', () => {
        for (const path of ['scripts/her-resident.mjs', 'packages/bot/src/platform/work-bridge.ts']) {
            const text = source(path);
            assert.doesNotMatch(text, /180_000|300_000|600_000|30 \* 60_000|5 \* 60_000\)\.unref|setTimeout\(sleepCheck, 60_000\)/, path);
            assert.doesNotMatch(text, /D:\/nodejs|7777|'lmy'/, path);
        }
        assert.match(source('scripts/her-resident.mjs'), /const params = residentParamsLogLine\(RESIDENT_PARAMS_RESULT\)\s*if \(params\) log\(params\)/);
        // 她多久自己醒来一次不进预算表（归拟人化重做）
        assert.match(source('scripts/her-resident.mjs'), /setInterval\(wakeCheck, 90 \* 60_000\)/);
        // PowerShell 看门狗读不了 TS，端口和默认值要一致
        assert.match(source('scripts/watch-her-resident.ps1'), new RegExp(`-LocalPort ${DEFAULT_RESIDENT_PORT} `));
    });
});

describe('严格：有一样不对就整个文件不用', () => {
    test('合法的覆盖只改写了的键', () => {
        const { values, issue } = resolveResidentParams({ taskTimeoutMs: 300_000, heartbeatEveryMs: 60_000 });
        assert.equal(issue, undefined);
        assert.equal(values.taskTimeoutMs, 300_000);
        assert.equal(values.heartbeatEveryMs, 60_000);
        assert.equal(values.sleepTimeoutMs, 600_000);
        assert.ok(Object.isFrozen(values));
    });
    const rejected: [string, unknown, string][] = [
        ['不是对象', 'x', '不是一个 JSON 对象'],
        ['数组', [], '不是一个 JSON 对象'],
        ['不认识的键', { timeoutMs: 1000 }, '不认识的键'],
        ['原型键', JSON.parse('{"__proto__": {"taskTimeoutMs": 5000}}'), '不认识的键'],
        ['醒来间隔不在表里', { wakeCheckEveryMs: 60_000 }, '不认识的键'],
        ['不是整数', { taskTimeoutMs: 1.5 }, 'taskTimeoutMs 不是整数'],
        ['字符串数字', { taskTimeoutMs: '5000' }, 'taskTimeoutMs 不是整数'],
        ['太短', { taskTimeoutMs: 1000 }, 'taskTimeoutMs 超出范围'],
        ['太长', { sleepTimeoutMs: 3 * 60 * 60 * 1000 }, 'sleepTimeoutMs 超出范围'],
    ];
    for (const [name, overrides, reason] of rejected) {
        test(name, () => {
            const { values, issue } = resolveResidentParams(overrides);
            assert.equal(values, RESIDENT_PARAM_DEFAULTS);
            assert.ok(issue?.includes(reason), `${issue} 应包含 ${reason}`);
        });
    }
    test('读文件和日志行（不写路径）', () => {
        assert.deepEqual(loadResidentParams(undefined), { values: RESIDENT_PARAM_DEFAULTS });
        assert.equal(loadResidentParams('x', () => '{').issue, '不是合法的 JSON');
        assert.equal(residentParamsLogLine(loadResidentParams(join(tmp(), 'secret-name.json'))), '常驻预算：QQBOT_RESIDENT_PARAMS 的文件没用上（文件读不了），全部用默认值');
        assert.equal(residentParamsLogLine(resolveResidentParams({ taskTimeoutMs: 5000 })), '常驻预算：调过 taskTimeoutMs=5000，其余默认');
    });
});

describe('另开进程设 QQBOT_RESIDENT_PARAMS', () => {
    const freePort = () => new Promise<number>((resolvePort, reject) => {
        const server = createServer();
        server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolvePort(port)); });
        server.on('error', reject);
    });
    const post = (port: number, token: string, body: unknown) => new Promise<{ status: number; body: string }>((done, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/task', headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token } }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => done({ status: res.statusCode ?? 0, body: text }));
        });
        req.on('error', reject);
        req.end(JSON.stringify(body));
    });
    const health = (port: number) => new Promise<boolean>(done => {
        http.get({ host: '127.0.0.1', port, path: '/health' }, res => { res.resume(); done(res.statusCode === 200); }).on('error', () => done(false));
    });

    async function resident(params: unknown) {
        const dir = tmp();
        const port = await freePort();
        writeFileSync(join(dir, 'NOW.md'), `<!-- generated-at: ${new Date().toISOString()} -->\n<!-- asleep: no -->\n\n在宿舍看书\n`);
        // 合成的 dsh：记一下被叫了、然后一直不退出，直到被掐掉
        const calls = join(dir, 'calls');
        const fakeBin = join(dir, 'synthetic.mjs');
        writeFileSync(fakeBin, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(calls)}, 'run\\n');\nsetTimeout(() => console.log('太晚了'), 60_000);\n`);
        const paramsFile = join(dir, 'resident-params.json');
        writeFileSync(paramsFile, JSON.stringify(params));
        const child = spawn(process.execPath, [join(root, 'scripts', 'her-resident.mjs')], {
            env: { ...process.env, HER_PORT: String(port), HER_DIR: dir, QQBOT_SOUL_DIR: dir, HER_CWD: dir, DSH_BIN: fakeBin, QQBOT_LLM_API_KEY: '',
                QQBOT_DECISION_AUDIT: '1', QQBOT_RESIDENT_PARAMS: paramsFile },
            stdio: 'ignore', windowsHide: true,
        });
        let up = false;
        for (let i = 0; i < 80 && !up; i++) { up = await health(port); if (!up) await new Promise(done => setTimeout(done, 100)); }
        assert.ok(up, '常驻没起来');
        return { dir, port, calls, child, token: readToken(dir)! };
    }

    test('设了 5 秒：常驻到点掐掉任务，回执说清是超时；日志记一行调过的', { timeout: 40_000 }, async () => {
        const { dir, port, calls, child, token } = await resident({ taskTimeoutMs: 5000 });
        try {
            const started = Date.now();
            const result = await post(port, token, { task: '合成任务：一直不结束' });
            const elapsed = Date.now() - started;
            assert.equal(result.status, 200);
            const body = JSON.parse(result.body) as { ok: boolean; error?: string };
            assert.equal(body.ok, false);
            assert.match(body.error ?? '', /超时 5000ms 被掐掉/);
            assert.ok(elapsed >= 4500 && elapsed < 30_000, `用了 ${elapsed}ms`);
            assert.equal(readFileSync(calls, 'utf8'), 'run\n', '派发一次，不重跑');
            assert.match(readFileSync(join(dir, 'resident.log'), 'utf8'), /常驻预算：调过 taskTimeoutMs=5000，其余默认/);
        } finally { child.kill(); }
    });

    test('写错一个键：全部默认，日志记原因；没令牌的请求一次也不派发', { timeout: 20_000 }, async () => {
        const { dir, port, calls, child } = await resident({ taskTimeoutMs: 5000, wakeCheckEveryMs: 60_000 });
        try {
            assert.match(readFileSync(join(dir, 'resident.log'), 'utf8'), /常驻预算：QQBOT_RESIDENT_PARAMS 的文件没用上（不认识的键 "wakeCheckEveryMs"），全部用默认值/);
            assert.equal((await post(port, 'b'.repeat(64), { task: '合成任务' })).status, 401);
            assert.equal(existsSync(calls), false, '未经授权零调用');
        } finally { child.kill(); }
    });

    test('QQ 工作桥：读同一个变量，临时 headless 也按新时限掐', { timeout: 30_000 }, async () => {
        const closed = await freePort();
        const dir = tmp();
        const fakeBin = join(dir, 'synthetic.mjs');
        writeFileSync(fakeBin, `setTimeout(() => console.log('太晚了'), 60_000);\n`);
        const paramsFile = join(dir, 'resident-params.json');
        writeFileSync(paramsFile, JSON.stringify({ taskTimeoutMs: 5000 }));
        const bridge = pathToFileURL(join(root, 'packages', 'bot', 'src', 'platform', 'work-bridge.ts')).href;
        const params = pathToFileURL(join(root, 'packages', 'bot', 'src', 'platform', 'resident-params.ts')).href;
        // 常驻地址指向一个没人听的端口：连接被拒，没有 checkpoint 时自己起 headless
        const script = `
            const { RESIDENT_PARAMS } = await import(${JSON.stringify(params)});
            const { runWorkTask } = await import(${JSON.stringify(bridge)});
            const started = Date.now();
            let error = '';
            try { await runWorkTask('合成任务：一直不结束', { cwd: ${JSON.stringify(dir)} }); } catch (e) { error = String(e.message); }
            console.log(JSON.stringify({ timeout: RESIDENT_PARAMS.taskTimeoutMs, elapsed: Date.now() - started, error }));`;
        const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            encoding: 'utf8', env: { ...process.env, QQBOT_RESIDENT_PARAMS: paramsFile, DSH_BIN: fakeBin, HER_RESIDENT_URL: `http://127.0.0.1:${closed}`, HER_DIR: dir },
        })) as { timeout: number; elapsed: number; error: string };
        assert.equal(out.timeout, 5000);
        assert.match(out.error, /工作桥没有拿到回复/);
        assert.ok(out.elapsed >= 4500 && out.elapsed < 25_000, `用了 ${out.elapsed}ms`);
    });
});
