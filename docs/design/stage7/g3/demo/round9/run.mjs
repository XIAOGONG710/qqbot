// 只运行合成替身，没有原生会话访问或发信路径。
import { sample } from './sample.mjs';
import { replay } from './replay.mjs';

if (process.argv.length !== 2) throw new Error('offline_demo_takes_no_arguments');
const comparison = await replay(sample());
console.log(JSON.stringify({ mode: 'offline-synthetic', nativeCalls: 0, simulatedComparison: comparison }, null, 2));
