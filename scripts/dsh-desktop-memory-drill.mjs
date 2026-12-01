import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchDesktopWindow, prepareDesktopWindow } from './dsh-desktop-window-drill.mjs';
import { assertPrivateLog } from './isolated-log-privacy.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Exercise the installed Electron desktop host using its normal session RPC. */
export async function verifyDesktopMemory({ exe, root, ownerBankFile, manifest, recall, privacy = false, window = false }) {
    const runtime = join(dirname(exe), 'resources', 'app.asar', 'dsh');
    const project = join(root, 'dsh', 'profiles', 'desktop');
    const soul = join(root, 'desktop-soul');
    const input = join(root, 'synthetic-model-input.jsonl');
    const tails = join(soul, 'session-tails.jsonl');
    const sessions = ['fixture-old', 'fixture-same', 'fixture-recalled', 'fixture-other', 'fixture-error'];
    mkdirSync(project, { recursive: true });
    mkdirSync(soul, { recursive: true });
    cpSync(fileURLToPath(new URL('../dsh-plugins/dsh-linmengyao-memory', import.meta.url)),
        join(project, 'node_modules', 'dsh-linmengyao-memory'), { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ private: true, dsh: { profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-linmengyao-memory'], patchReload: 'startup',
    } } }));
    writeFileSync(join(project, 'cordis.patch.yml'), JSON.stringify([{ id: 'linmengyao-memory', config: {
        prefix: 'synthetic', presets: ['cordis'], ownerPrivateSessions: sessions, ownerBankFile,
        baseUrl: 'http://127.0.0.1:1/memory', personaCardFile: join(root, 'no-card.json'), logFile: join(root, 'desktop-memory.log'),
    } }]));
    const guard = join(root, 'desktop-network.mjs');
    writeFileSync(guard, `import net from 'node:net';
import { appendFileSync } from 'node:fs';
net.Socket.prototype.connect = () => { throw Error('synthetic desktop: outgoing sockets denied'); };
globalThis.fetch = async (input, init) => {
    const url = new URL(input.url ?? input);
    if (url.origin !== 'http://127.0.0.1:1') throw Error('synthetic desktop: unexpected endpoint');
    if (url.pathname === '/memory/v1/default/banks') return Response.json({banks:[{bank_id:'synthetic-owner'},{bank_id:'synthetic-other'}]});
    if (url.pathname === '/memory/v1/default/banks/synthetic-owner/memories/recall') return Response.json({
        results:[{id:'stale',type:'observation',text:'PRIVATE-DESKTOP-SUMMARY',document_id:'ep-1'}]
    });
    if (url.pathname.endsWith('/memories/recall')) return Response.json({results:[]});
    if (url.pathname !== '/v1/messages') throw Error('synthetic desktop: unexpected path');
    const body = JSON.parse(String(init?.body ?? await input.text()));
    appendFileSync(${JSON.stringify(input)}, JSON.stringify(body) + '\\n');
    if (JSON.stringify(body).includes('PRIVATE-PROVIDER-REQUEST')) {
        return Response.json({type:'error',error:{type:'invalid_request_error',message:'PRIVATE-PROVIDER-ERROR 20002'}},{status:400});
    }
    const content = JSON.stringify(body).includes('合成首轮') ? 'PRIVATE-DESKTOP-TAIL' : '合成新会话回复';
    const events = [
        {type:'message_start',message:{id:'synthetic',type:'message',role:'assistant',content:[],model:body.model,usage:{input_tokens:10,output_tokens:0}}},
        {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:{type:'text_delta',text:content}},
        {type:'content_block_stop',index:0},
        {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:10}},
        {type:'message_stop'},
    ];
    return new Response(events.map(e=>'event: '+e.type+'\\ndata: '+JSON.stringify(e)+'\\n\\n').join(''),{headers:{'content-type':'text/event-stream'}});
};`);

    const read = file => {
        try { return readFileSync(file, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
    };
    const waitFor = async (check, reason) => {
        const deadline = Date.now() + 20_000;
        do {
            const result = await check();
            if (result) return result;
            await sleep(50);
        } while (Date.now() < deadline);
        throw Error(reason);
    };
    const sendWindowPrompt = async (page, text) => {
        const opened = await waitFor(() => page.evaluate(`(() => {
            const sidebar = [...document.querySelectorAll('body *')].filter(el => el.childElementCount === 0 &&
                ['新会话', 'New session', 'New chat'].includes(el.textContent.trim()) &&
                el.getBoundingClientRect().width && !el.closest('button[aria-label="新建会话"],button[aria-label="New session"]'));
            const label = sidebar.at(-1);
            if (!label) return false;
            label.click();
            return true;
        })()`), 'Could not open the seeded session in the desktop sidebar');
        assert.equal(opened, true);
        await waitFor(() => page.evaluate(`(() => {
            const box = [...document.querySelectorAll('[contenteditable=true],textarea')].find(el => el.getBoundingClientRect().width && el.getBoundingClientRect().height);
            if (!box) return false;
            box.focus();
            return true;
        })()`), 'The desktop composer did not appear');
        await page.send('Input.insertText', { text });
        await waitFor(() => page.evaluate(`(() => {
            const send = [...document.querySelectorAll('button')].find(el =>
              ['发送消息', 'Send message'].includes(el.getAttribute('aria-label')) && el.getBoundingClientRect().width && !el.disabled);
            if (!send) return false;
            send.click();
            return true;
        })()`), 'The desktop send button did not become available');
    };
    let diagnostic = '';
    let logBytes = 0;
    const profile = join(root, 'window-profile');
    const environment = {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH,
        TEMP: root, TMP: root, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
        DSH_HOME: join(root, 'dsh'), QQBOT_SOUL_DIR: soul,
        QQBOT_DECISION_AUDIT: window ? '0' : '1', DEEPSEEK_API_KEY: 'synthetic-fixture', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1',
    };
    if (window) mkdirSync(profile);
    const prepared = window ? await prepareDesktopWindow({ exe, root, profile, guard, environment }) : undefined;
    const run = async body => {
        const stdout = [], stderr = [];
        const native = prepared ? await launchDesktopWindow({ prepared, profile, environment }) : undefined;
        const child = native?.child ?? spawn(exe, ['--expose-internals', '--import', pathToFileURL(guard).href,
            join(runtime, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'),
            runtime, project, join(dirname(exe), 'resources', 'runtime', 'primary-runtime')], {
            cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            env: { ...environment, ELECTRON_RUN_AS_NODE: '1' },
        });
        const exited = once(child, 'exit');
        const closed = once(child, 'close');
        child.stdout.on('data', chunk => {
            if (privacy) stdout.push(chunk);
            if (window) diagnostic = (diagnostic + chunk).slice(-6000);
        });
        child.stderr.on('data', chunk => {
            if (privacy) stderr.push(chunk);
            else diagnostic = (diagnostic + chunk).slice(-6000);
        });
        let ready;
        let failed;
        child.on('message', message => {
            if (message.type === 'ready') ready = message.url;
            if (message.type === 'fatal') failed = message.message;
        });
        child.on('error', error => { failed = error.message; });
        let completed = false;
        let forced = false;
        try {
            const url = await waitFor(() => {
                if (failed) throw Error(failed);
                if (native) {
                    try { return JSON.parse(read(native.readyFile)).url; } catch {}
                }
                return ready;
            }, 'DSH desktop host did not start');
            const base = new URL(url).origin;
            assert.equal(new URL(url).hostname, '127.0.0.1');
            const launch = await fetch(url, { redirect: 'manual' });
            const cookie = launch.headers.getSetCookie()[0]?.split(';')[0];
            assert.ok(cookie, 'DSH desktop host did not issue an isolated browser cookie');
            const rpc = async (method, request) => {
                const rpcId = randomUUID();
                const response = await fetch(base + '/api/' + method, { method: 'POST',
                    headers: { cookie, origin: base, 'content-type': 'application/json' },
                    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }),
                });
                assert.equal(response.status, 200);
                const payload = await response.json();
                assert.equal(payload.rpcId, rpcId);
                assert.equal(payload.result.ok, true, JSON.stringify(payload.result.error));
                return payload.result.value;
            };
            const page = native ? await native.browser.page(target => target.type === 'page' && target.url.startsWith('dsh-app://app')) : undefined;
            if (page) {
                page.observe((method, event) => {
                    if (method !== 'Network.requestWillBeSent' || !event.request.url.endsWith('/session/prompt')) return;
                    try {
                        const args = JSON.parse(event.request.postData).payload.args;
                        console.log(JSON.stringify({ uiSession: args.request.sessionId }));
                    } catch {}
                });
                await page.send('Network.enable');
            }
            const workspace = page ? (await rpc('workspace/create', { path: project })).workspace : undefined;
            // The fixture creates approved session IDs over the normal RPC. Opening, typing, sending
            // and reading the result still go through the real Electron window.
            const turn = async (sessionId, text) => {
                const rows = () => read(input).trim().split('\n').filter(Boolean);
                const before = rows().length;
                const created = await rpc('session/create', workspace
                    ? { sessionId, workspaceId: workspace.workspaceId, agentPreset: 'cordis' }
                    : { sessionId, cwd: project, agentPreset: 'cordis' });
                if (page) {
                    console.log(JSON.stringify({ seededSession: sessionId, created }));
                    await sendWindowPrompt(page, text);
                }
                else await rpc('session/prompt', { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] });
                const row = await waitFor(() => rows().slice(before).find(row => row.includes(text)), 'Desktop turn did not reach the synthetic model');
                if (page) {
                    const reply = text.includes('合成首轮') ? 'PRIVATE-DESKTOP-TAIL' : '合成新会话回复';
                    await waitFor(() => page.evaluate(`document.body.innerText.includes(${JSON.stringify(reply)})`), 'Desktop reply did not render');
                }
                return row;
            };
            await body(turn);
            completed = true;
        } finally {
            const timer = setTimeout(() => { forced = true; child.kill(); }, native ? 12_000 : 5000);
            if (child.connected) child.send({ type: 'shutdown' }, () => {});
            if (native) {
                try {
                    await native.browser.send('Browser.close');
                } catch {}
            }
            await exited.catch(() => {});
            clearTimeout(timer);
            await closed.catch(() => {});
            if (native && completed) assert.equal(forced, false, 'The desktop did not exit cleanly');
            if (privacy) {
                for (const [name, chunks] of [['stdout', stdout], ['stderr', stderr]]) {
                    const logs = Buffer.concat(chunks);
                    assertPrivateLog(`DSH Desktop Host ${name}`, logs.toString('utf8'));
                    logBytes += logs.length;
                }
            }
        }
    };

    await run(async turn => {
        const first = await turn(sessions[0], privacy ? '合成首轮 PRIVATE-DESKTOP-CURRENT 20002' : '合成首轮');
        assert.ok(first.includes('PRIVATE-RECALL-SENTINEL'), 'First turn lacks original QQ context');
        assert.ok(first.includes('PRIVATE-DESKTOP-SUMMARY'), 'First turn lacks Hindsight summary');
        await waitFor(() => read(tails).includes('PRIVATE-DESKTOP-TAIL'), 'The desktop did not save the first session tail');
        assert.match(await turn(sessions[1], '合成同账号续聊'), /PRIVATE-DESKTOP-TAIL/);
    }).catch(error => { throw Error(error.message + '\n' + diagnostic
        + (window ? '\nMemory plugin: ' + read(join(root, 'desktop-memory.log')).slice(-3000)
            + '\nProfile plugin preserved: ' + read(join(project, 'package.json')).includes('dsh-linmengyao-memory')
            + '\nProfile patch preserved: ' + read(join(project, 'cordis.patch.yml')).includes('linmengyao-memory') : '')); });

    await recall();
    await run(async turn => {
        const fresh = await turn(sessions[2], '合成撤回后重开');
        assert.match(fresh, /撤回了一条消息/);
        assert.doesNotMatch(fresh, /PRIVATE-RECALL-SENTINEL|PRIVATE-DESKTOP-SUMMARY|PRIVATE-DESKTOP-TAIL/);
        const otherChat = join(dirname(manifest.chatFile), '20003.jsonl');
        writeFileSync(otherChat, JSON.stringify({ messageId: 2, time: new Date().toISOString(), role: 'user', content: 'SYNTHETIC-OTHER-ACCOUNT' }) + '\n');
        writeFileSync(ownerBankFile, JSON.stringify({ ...manifest, ownerBank: 'synthetic-other', chatFile: otherChat,
            recalledFile: join(dirname(otherChat), '20003.recalled.json') }));
        const other = await turn(sessions[3], '合成换账号重开');
        assert.match(other, /SYNTHETIC-OTHER-ACCOUNT/);
        assert.doesNotMatch(other, /PRIVATE-RECALL-SENTINEL|PRIVATE-DESKTOP-SUMMARY|PRIVATE-DESKTOP-TAIL|撤回了一条消息/);
        if (privacy) {
            await turn(sessions[4], '合成服务出错 PRIVATE-PROVIDER-REQUEST 20002');
            await sleep(750);
        }
    }).catch(error => { throw Error(error.message + '\n' + diagnostic
        + (window ? '\nMemory plugin: ' + read(join(root, 'desktop-memory.log')).slice(-3000)
            + '\nProfile plugin preserved: ' + read(join(project, 'package.json')).includes('dsh-linmengyao-memory')
            + '\nProfile patch preserved: ' + read(join(project, 'cordis.patch.yml')).includes('linmengyao-memory') : '')); });
    return { logBytes };
}
