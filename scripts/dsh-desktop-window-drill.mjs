import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

export async function prepareDesktopWindow({ exe, root, profile, guard, environment }) {
    const installation = dirname(exe);
    const isolated = join(root, 'electron');
    const resources = join(isolated, 'resources');
    const app = join(resources, 'app');
    const readyFile = join(root, 'window-host.json');
    const electron = join(isolated, 'DeepSeek Harness.exe');
    cpSync(installation, isolated, { recursive: true, verbatimSymlinks: true,
        filter: file => !/[/\\]Uninstall[^/\\]*\.exe$/iu.test(file) });
    mkdirSync(app, { recursive: true });
    // Keep the real application archived under a different name so Electron loads the guard first.
    const { renameSync } = await import('node:fs');
    for (const suffix of ['', '.unpacked']) {
        const original = join(resources, 'app.asar' + suffix);
        if (existsSync(original)) renameSync(original, join(resources, 'desktop.asar' + suffix));
    }
    const archive = join(resources, 'desktop.asar');
    const manifest = JSON.parse(execFileSync(exe, ['-p', 'require("fs").readFileSync(process.argv[1], "utf8")', join(archive, 'package.json')], {
        env: { ...environment, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true,
    }));
    const originalMain = manifest.main;
    // Preserve the desktop shell, renderer and runtime. The wrapper only isolates external effects and reports the local host.
    delete manifest.dshMandatoryUpdatePolicy;
    writeFileSync(join(app, 'package.json'), JSON.stringify({ ...manifest, main: 'fixture.cjs' }));
    writeFileSync(join(app, 'fixture.cjs'), `const electron = require('electron');
const { app, shell } = electron;
const fs = require('node:fs');
const cp = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { syncBuiltinESMExports } = require('node:module');
const { join } = require('node:path');
const archive = ${JSON.stringify(archive)};
app.setPath('userData', ${JSON.stringify(profile)});
app.setPath('logs', ${JSON.stringify(join(root, 'window-logs'))});
app.setAsDefaultProtocolClient = () => false;
shell.openExternal = async () => { throw new Error('External launch disabled in desktop fixture'); };
app.setAppPath(archive);
app.on('session-created', session => {
  session.webRequest.onBeforeRequest((request, done) => {
    const url = new URL(request.url);
    done({ cancel: ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) });
  });
});
const connect = require('node:net').Socket.prototype.connect;
require('node:net').Socket.prototype.connect = function(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' && first !== null ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
  if (host && !['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('External socket disabled in desktop fixture');
  return connect.apply(this, args);
};
const spawn = cp.spawn;
cp.spawn = function(command, args, options) {
  if (!Array.isArray(args) || !args.some(arg => arg.includes('dsh-desktop-host'))) throw new Error('Unexpected subprocess in desktop fixture');
  const child = spawn(${JSON.stringify(exe)}, ['--import', pathToFileURL(${JSON.stringify(guard)}).href, ...args], options);
  child.on('message', message => {
    if (message.type === 'ready') fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ url: message.url }));
  });
  return child;
};
syncBuiltinESMExports();
import(pathToFileURL(join(archive, ${JSON.stringify(originalMain)})).href).catch(error => { console.error(error); app.exit(1); });`);
    return { electron, readyFile };
}
export async function launchDesktopWindow({ prepared, profile, environment }) {
    const { unlinkSync } = await import('node:fs');
    if (existsSync(prepared.readyFile)) unlinkSync(prepared.readyFile);
    const child = spawn(prepared.electron, [
        `--user-data-dir=${profile}`, '--remote-debugging-pipe',
        '--no-proxy-server',
        '--disable-background-networking', '--disable-component-update', '--disable-quic',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    ], { cwd: profile, env: environment, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
    return { child, readyFile: prepared.readyFile, browser: desktopDebug(child) };
}

function desktopDebug(child) {
    let id = 0;
    let buffer = '';
    const pending = new Map();
    const observers = new Map();
    const [write, read] = child.stdio.slice(3);
    read.setEncoding('utf8');
    read.on('data', chunk => {
        buffer += chunk;
        const frames = buffer.split('\0');
        buffer = frames.pop();
        for (const frame of frames) {
            const message = JSON.parse(frame);
            if (message.method) observers.get(message.sessionId)?.(message.method, message.params);
            const call = pending.get(message.id);
            if (!call) continue;
            pending.delete(message.id);
            if (message.error) call.reject(new Error(message.error.message));
            else call.resolve(message.result);
        }
    });
    const fail = () => { for (const call of pending.values()) call.reject(new Error('Electron window closed')); pending.clear(); };
    child.once('exit', fail);
    write.on('error', fail);
    function send(method, params, sessionId) {
        return new Promise((resolve, reject) => {
            if (child.exitCode !== null || !write.writable) return reject(new Error('Electron window closed'));
            const key = ++id;
            const timer = setTimeout(() => { pending.delete(key); reject(new Error(`Electron command timed out: ${method}`)); }, 5000);
            pending.set(key, { resolve: value => { clearTimeout(timer); resolve(value); },
                reject: error => { clearTimeout(timer); reject(error); } });
            write.write(JSON.stringify({ id: key, method, params, sessionId }) + '\0');
        });
    }
    async function page(predicate = target => target.type === 'page') {
        const deadline = Date.now() + 25_000;
        do {
            const { targetInfos } = await send('Target.getTargets');
            const target = targetInfos.find(predicate);
            if (target) {
                const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
                return {
                    target, observe: cb => { observers.set(sessionId, cb); }, send: (method, params) => send(method, params, sessionId),
                    async evaluate(expression) {
                        const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
                        if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? 'Renderer evaluation failed');
                        return response.result.value;
                    },
                };
            }
            await sleep(150);
        } while (Date.now() < deadline);
        throw new Error('No matching Electron window');
    }
    return { send, page };
}
