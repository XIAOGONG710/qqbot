// Shared by the isolated drill and its cold-start subprocess.
import { createRequire } from 'node:module';
import { afterPendingStops, apply, Config, napcatReconnect } from '../packages/koishi-plugin-qqbot/src/index.ts';

const require = createRequire(import.meta.url);
const { App } = require('koishi');

export function createKoishi({ endpoint, selfId, token, qualityConfig, onMessage, onRetry }) {
    const app = new App();
    const reconnect = napcatReconnect((callback, delay) => app.setTimeout(callback, delay), async sid => {
        const bot = app.bots.find(candidate => candidate.sid === sid);
        if (bot?.status !== 0) return false;
        onRetry();
        await bot.start();
        return app.bots.find(candidate => candidate.sid === sid)?.status === 0;
    }, () => undefined);
    app.on('login-updated', ({ bot }) => {
        if (bot.platform !== 'onebot') return;
        if (bot.status === 1) reconnect.online(bot.sid);
        else if (bot.status === 0) reconnect.offline(bot.sid);
    });
    app.on('message', () => { onMessage(); });
    app.plugin(require('@koishijs/plugin-http').default);
    if (qualityConfig) app.plugin({ apply, Config }, qualityConfig);
    const adapter = app.plugin(require('koishi-plugin-adapter-onebot').OneBotBot, {
        protocol: 'ws', endpoint, selfId, token, responseTimeout: 1500,
    });
    return { app, adapter, reconnect };
}
export async function stopKoishi({ app, adapter, reconnect }) {
    reconnect.dispose();
    adapter.dispose();
    await app.stop();
    await afterPendingStops(() => {}, () => true);
}

// IPC is supplied only by the drill controller. This entry never reads a deployed profile.
if (process.send && process.argv.includes('--isolated-cold-start')) {
    process.once('message', async config => {
        const host = createKoishi({
            ...config,
            onMessage: () => process.send('received'),
            onRetry: () => {},
        });
        process.once('disconnect', () => { void stopKoishi(host); });
        await host.app.start();
        const timer = setInterval(() => {
            if (host.app.bots.some(bot => bot.platform === 'onebot' && bot.status === 1)) {
                clearInterval(timer);
                if (process.connected) process.send('online');
            }
        }, 25);
        timer.unref();
    });
}
