// 补回预算表（硬编码改造第八批「DSH 桌面、QQ 桥接与手机」）手机桥这一边：App 重连 hello 之后一次最多补发几条。
// 表本身的严格解析在 packages/bot/test/catch-up-params.test.ts。合成账号、合成消息，只在本机临时端口上跑。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { REPLAY_MAX, catchUpLine } from '../src/app-server.ts';
import type { RelayConfig } from '../src/config.ts';
import { startRelay } from '../src/relay.ts';
import type { ServerFrame } from '../src/types.ts';
import { HER, OWNER, tempDir, until } from './helpers.ts';

async function relayWith(t: TestContext, replayMax?: number) {
    const dir = tempDir(t);
    const staticDir = join(dir, 'static');
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>synthetic app</title>');
    const config: RelayConfig = {
        ownerId: OWNER, ownerName: '阿明', selfId: HER, selfName: '小瑶',
        onebotPort: 0, appPort: 0, host: '127.0.0.1', delivery: 'last-active', dataDir: join(dir, 'data'), staticDir,
    };
    const relay = await startRelay({ config, log: () => undefined, revokeSweepMs: 20, ...(replayMax !== undefined ? { replayMax } : {}) });
    t.after(() => relay.stop());
    const base = `http://127.0.0.1:${relay.appPort}`;
    const response = await fetch(`${base}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: relay.devices.startPairing(), deviceName: '合成手机' }) });
    const device = await response.json() as { deviceId: string; token: string };
    for (let i = 1; i <= 12; i++) relay.ledger.appendMessage({ id: 9000 + i, from: i % 2 ? 'her' : 'me', via: 'app', at: 1000 * i, parts: [{ kind: 'text', text: `合成 ${i}` }] });
    return { relay, base, device, authorization: `Bearer ${device.deviceId}.${device.token}` };
}

async function hello(t: TestContext, port: number, device: { deviceId: string; token: string }, since: number) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const frames: ServerFrame[] = [];
    socket.on('message', raw => { frames.push(JSON.parse(raw.toString()) as ServerFrame); });
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    t.after(() => socket.terminate());
    socket.send(JSON.stringify({ type: 'hello', deviceId: device.deviceId, token: device.token, since }));
    await until(() => frames.some(frame => frame.type === 'ready'), 'ready 帧');
    return frames;
}
const seqs = (frames: ServerFrame[]) => frames.flatMap(frame => frame.type === 'message' ? [frame.message.seq] : []);

test('没设环境变量：补发上限就是原来的 1000，不记日志', () => {
    assert.equal(REPLAY_MAX, 1000);
    assert.equal(catchUpLine(), undefined);
});

test('默认上限：断线这段全部补发，再 ready', async t => {
    const { relay, device } = await relayWith(t);
    const frames = await hello(t, relay.appPort, device, 4);
    assert.deepEqual(seqs(frames), [5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(frames.at(-1)?.type, 'ready');
});

test('上限 3：只补最新 3 条，更早的用 /api/history 往前翻，接起来不缺不重', async t => {
    const { relay, base, device, authorization } = await relayWith(t, 3);
    const frames = await hello(t, relay.appPort, device, 4);
    const replayed = seqs(frames);
    assert.deepEqual(replayed, [10, 11, 12]);
    const ready = frames.at(-1);
    assert.equal(ready?.type, 'ready');
    const page = await (await fetch(`${base}/api/history?before=${replayed[0]}&limit=50`, { headers: { Authorization: authorization } })).json() as { messages: { seq: number }[] };
    const older = page.messages.map(message => message.seq).filter(seq => seq > 4);
    assert.deepEqual([...older, ...replayed], [5, 6, 7, 8, 9, 10, 11, 12]);
});

test('同一台再连一次（重复的 hello）：补发的帧一样，不多出重复的', async t => {
    const { relay, device } = await relayWith(t, 3);
    const first = seqs(await hello(t, relay.appPort, device, 9));
    const second = seqs(await hello(t, relay.appPort, device, 9));
    assert.deepEqual(first, [10, 11, 12]);
    assert.deepEqual(second, first);
});

test('另开进程设 QQBOT_CATCH_UP_PARAMS：手机桥读到同一份；写错就全部默认', t => {
    const dir = tempDir(t);
    const appServer = pathToFileURL(join(import.meta.dirname, '..', 'src', 'app-server.ts')).href;
    const read = (file: string) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
        `const m = await import(${JSON.stringify(appServer)}); console.log(JSON.stringify({ max: m.REPLAY_MAX, line: m.catchUpLine() ?? null }))`],
    { encoding: 'utf8', env: { ...process.env, QQBOT_CATCH_UP_PARAMS: file } })) as { max: number; line: string | null };
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify({ appReplayMax: 200 }));
    assert.deepEqual(read(good), { max: 200, line: '补回预算：调过 appReplayMax=200，其余默认' });
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ appReplayMax: 10 }));
    const fallback = read(bad);
    assert.equal(fallback.max, 1000);
    assert.match(fallback.line ?? '', /文件没用上（appReplayMax 超出范围/);
});
