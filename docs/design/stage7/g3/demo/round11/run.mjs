// 不读取客户端、账号或外部输入，不发送消息。
import { sampleRun } from './sample.mjs';
import { replay } from './audit.mjs';
if (process.argv.length !== 2) throw new Error('offline_only');
const samples = await replay(await sampleRun());
console.log(JSON.stringify({ mode: 'synthetic-replay', nativeCalls: 0, samples }, null, 2));
