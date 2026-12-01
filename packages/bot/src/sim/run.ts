// 模拟器入口（ADR 0005）：npm run sim -w @qqbot/bot -- <场景文件或目录>... [--runs 3] [--keep-bank] [--no-memory] [--card <目录或含 {tier} 的卡文件>] [--model <名>] [--thinking off|high|max] [--own-voice] [--fewer-rules] [--pin-examples on|off] [--tag <名字>] [--parallel N]
// 用 runtime/bot/config.json 的模型、提示词、记忆和角色卡配置（key 同 bot，从 QQBOT_LLM_API_KEY 读），
// 每个场景跑 --runs 次（不带记忆的并行；带记忆的默认一次一个，免得挤爆和线上共用的 Postgres；--parallel 改），每次的数据和报告在 runtime/sim/<时间>/<场景>/r<n>/，Hindsight 用临时 bank，跑完删掉。
// 不碰 bot 的聊天记录、锁和 bank，bot 运行中也可以跑。
// --card：用这个目录里的卡（文件名同配置里的，A/B 用临时目录；改 characters/*/st/ 等于直接上线，ADR 0019）；
//   也可以直接给一个含 {tier} 的卡文件路径（以 .json 结尾），比如合成角色 packages/bot/test/fixtures/synthetic-character/st/synthetic-{tier}.json（ADR 0333）；
// --fewer-rules：教她怎么说话的那些提示词整类不放（language/fewer-rules.ts，ADR 0342）；
// --own-voice：「别主动说」那几处换成「想说就说」（language/own-voice.ts），和不带的一批比；
// --model <名>：这次模拟整场换聊天模型（同一个接口和 key），比模型用；--thinking off|high|max：思考关 / 开（开时 token 和超时放到同深思轮次，ADR 0151）；
// --pin-examples：只对这次模拟改示例常驻（ADR 0019 决策 6），其余同配置。
// --context-turns N：开了记忆时原始聊天只放最近 N 轮、更早的整理成要点，代替最近 120 条（ADR 0043 离线实验，线上没有这个开关）；--context-step K：切口每 K 轮挪一次，默认 4。
// --deliberation off|keywords|routed：深思，同线上的 deliberation（不写是 off，不照配置，免得每次模拟都多花钱）；--deliberate-model <名> 换深思的模型，单写它等于 keywords。
// 开关合并（11-25）之后删掉的参数：--deliberate 改成 --deliberation keywords，--depth 改成 --deliberation routed；
//   --fact-him 删了——事实检查开着（场景的 factCheck 或 --fact log|fix）就也查她替他说的，同线上。

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cardKey, DELIBERATION_MODES, deliberateLlm, loadConfig, type DeliberationMode } from '../platform/config.ts';
import { loadTierCard } from '../platform/contact.ts';
import { unlimitedModelGuard } from '../language/llm.ts';
import { HindsightClient } from '../memory/hindsight.ts';
import { checkSummary, exitSummary, renderReport } from './report.ts';
import { runScenario } from './runner.ts';
import { loadScenario } from './scenario.ts';
import { useOwnVoice } from '../language/own-voice.ts';
import { relaxStyle, useFewerRules } from '../language/fewer-rules.ts';

// 模拟器自己控制并发（--parallel），不受线上那套并发 / 日额度限制（ADR 0070 第 7 项）
unlimitedModelGuard();

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };
const option = (name: string) => { const i = args.indexOf(name); if (i < 0) return undefined; const [, value] = args.splice(i, 2); return value; };

const runs = Number(option('--runs') ?? 3);
const keepBank = flag('--keep-bank');
const noMemory = flag('--no-memory');
// 开关合并删掉的参数：写了就说该怎么写，不当成场景文件
const REMOVED_FLAGS: Readonly<Record<string, string>> = {
    '--deliberate': '改成 --deliberation keywords',
    '--depth': '改成 --deliberation routed',
    '--fact-him': '删了：事实检查开着就也查她替他说的（同线上，开关合并：原 factHim）',
};
const removed = args.filter(arg => arg in REMOVED_FLAGS);
if (removed.length) {
    console.error(removed.map(arg => `${arg} ${REMOVED_FLAGS[arg]}`).join('\n'));
    process.exit(2);
}
// 深思（ADR 0151 / 0202，同线上 deliberation）：keywords 关键词认出的认真轮次走深思，routed 再加小模型判轻重。
// 用配置的 deliberateModel（默认 deepseek-v4-pro）；--deliberate-model <名> 换别的，单写它时按 keywords（和原来的 --deliberate-model 一样）
const deliberateModelOption = option('--deliberate-model');
const deliberationOption = option('--deliberation');
// 换掉深思轮次的那段提示词做对照（ADR 0207 第 2 条的实验）：--deliberate-note <文本文件>；不写就是线上的 DELIBERATE_NOTE
const deliberateNoteFile = option('--deliberate-note');
// 逐条事实检查（ADR 0137）：对所有场景打开，log 只查只记、fix 查到就重写；不写按场景自己的
const factOption = option('--fact');
// 实验 A（ADR 0146）：做题式写法 / 换温度 / 关思考。思考开着时 temperature 不起作用（10-25 实测：温度 0 与 1.5 同样 5/5 种不同输出），所以要调温度先 --thinking off
const frameOption = option('--frame');
const temperatureOption = option('--temperature');
const thinkingOption = option('--thinking');
const modelOption = option('--model');
// 「她自己的话」（language/own-voice.ts）：把「别主动说」那几处换成「想说就说」，和不带的一批比
const ownVoiceOn = flag('--own-voice');
// 少规矩（ADR 0342）：教她怎么说话的那些提示词不放
const fewerRulesOn = flag('--fewer-rules');
const cardDir = option('--card');
const pinExamples = option('--pin-examples');
const tag = option('--tag');
// 挑候选（ADR 0041）：不写照 bot 的配置，A/B 时写 --candidates 1 / 3
const candidatesOption = option('--candidates');
// 同时跑几次：不带记忆的默认全部并行；带记忆的默认一次一个——本机只有 6 GB 内存，3 次并行的带记忆场景两次把和线上共用的 Postgres 挤到
// out of memory、崩溃恢复（10-07 18:17、19:51，各 2–3 秒自动恢复，线上的库没事）
const parallelOption = option('--parallel');
const contextTurnsOption = option('--context-turns');
const contextStepOption = option('--context-step');
const contextTurns = contextTurnsOption === undefined ? undefined : { turns: Number(contextTurnsOption), step: Number(contextStepOption ?? 4) };
const parallel = parallelOption === undefined ? undefined : Number(parallelOption);
if (factOption !== undefined && !['off', 'log', 'fix'].includes(factOption)) {
    console.error('--fact 应为 off / log / fix');
    process.exit(2);
}
if (deliberationOption !== undefined && !(DELIBERATION_MODES as readonly string[]).includes(deliberationOption)) {
    console.error(`--deliberation 应为 ${DELIBERATION_MODES.join(' / ')}`);
    process.exit(2);
}
const deliberation = (deliberationOption ?? (deliberateModelOption !== undefined ? 'keywords' : 'off')) as DeliberationMode;
if ((frameOption !== undefined && frameOption !== 'solve') || (thinkingOption !== undefined && !['off', 'high', 'max'].includes(thinkingOption)) || (modelOption !== undefined && !/^[A-Za-z0-9._:-]{1,60}$/.test(modelOption)) || (temperatureOption !== undefined && !(Number(temperatureOption) >= 0 && Number(temperatureOption) <= 2))) {
    console.error('--frame 只认 solve；--thinking 只认 off / high / max；--model 是模型名（字母、数字和 . _ : -）；--temperature 要在 0 到 2 之间');
    process.exit(2);
}
if (args.length === 0 || !Number.isInteger(runs) || runs < 1 || (parallel !== undefined && (!Number.isInteger(parallel) || parallel < 1)) || (pinExamples !== undefined && !['on', 'off'].includes(pinExamples))
    || (contextTurns && ![contextTurns.turns, contextTurns.step].every(n => Number.isInteger(n) && n >= 1))) {
    console.error('用法：npm run sim -w @qqbot/bot -- <场景文件或目录>... [--runs 3] [--keep-bank] [--no-memory] [--card <目录或含 {tier} 的卡文件>] [--model <名>] [--thinking off|high|max] [--own-voice] [--fewer-rules] [--pin-examples on|off] [--tag <名字>] [--parallel N] [--candidates N] [--fact off|log|fix] [--deliberation off|keywords|routed] [--deliberate-model <名>] [--context-turns N [--context-step K]]');
    process.exit(2);
}

const files = args.flatMap(arg => {
    const path = resolve(process.env.INIT_CWD ?? process.cwd(), arg);
    if (!existsSync(path)) throw new Error(`找不到 ${path}`);
    return statSync(path).isDirectory()
        ? readdirSync(path).filter(f => f.endsWith('.json')).sort().map(f => join(path, f))
        : [path];
});

const loaded = loadConfig(repoRoot);
const { reasoning_effort: _dropEffort, ...extraWithoutEffort } = (loaded.llm.extraBody ?? {}) as Record<string, unknown>;
const config = {
    ...loaded,
    llm: {
        ...loaded.llm,
        ...(temperatureOption !== undefined ? { temperature: Number(temperatureOption) } : {}),
        ...(modelOption !== undefined ? { model: modelOption } : {}),
        ...(thinkingOption === 'off' ? { extraBody: { ...extraWithoutEffort, thinking: { type: 'disabled' } } } : {}),
        ...(thinkingOption === 'high' || thinkingOption === 'max'
            ? { maxTokens: Math.max(loaded.llm.maxTokens, 4000), timeoutMs: Math.max(loaded.llm.timeoutMs, 180_000), extraBody: { ...extraWithoutEffort, thinking: { type: 'enabled' }, reasoning_effort: thinkingOption } }
            : {}),
    },
    ...(cardDir ? { characterCard: cardDir.endsWith('.json') ? resolve(process.env.INIT_CWD ?? process.cwd(), cardDir) : join(resolve(process.env.INIT_CWD ?? process.cwd(), cardDir), basename(loaded.characterCard)) } : {}),
    ...(pinExamples ? { prompt: { ...loaded.prompt, pinExamples: pinExamples === 'on' } } : {}),
};
if (contextTurns) console.log(`上下文：最近 ${contextTurns.turns} 轮原文 + 更早的要点（切口每 ${contextTurns.step} 轮挪一次）`);
useOwnVoice(ownVoiceOn);
useFewerRules(fewerRulesOn);
if (fewerRulesOn) Object.assign(config, relaxStyle(config));
if (fewerRulesOn) console.log('少规矩：开（教她怎么说话的那些提示词不放）');
if (ownVoiceOn) console.log('她自己的话：开（「别主动说」那几处换成「想说就说」）');
if (modelOption !== undefined || thinkingOption !== undefined) console.log(`模型：${config.llm.model}；思考：${thinkingOption ?? '同配置'}`);
if (cardDir || pinExamples) console.log(`卡：${config.characterCard}；示例常驻：${config.prompt.pinExamples ? '开' : '关'}`);
const hindsight = config.memory && !noMemory ? new HindsightClient(config.memory.baseUrl, config.memory.timeoutMs) : undefined;
const now = new Date();
const pad = (n: number) => String(n).padStart(2, '0');
// 批次目录：时间（到秒）加 --tag；同一秒起了几个批次（并行跑 A/B）时后面的加 -2、-3，不然会写进同一个目录、互相覆盖。
const base = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${tag ? `-${tag}` : ''}`;
let stamp = base;
for (let n = 2; existsSync(join(repoRoot, 'runtime', 'sim', stamp)); n++) stamp = `${base}-${n}`;
const root = join(repoRoot, 'runtime', 'sim', stamp);
mkdirSync(root, { recursive: true });

let failed = 0;
const usage = { generations: 0, tokens: 0, audits: 0, auditChars: 0 };
for (const [fileIndex, file] of files.entries()) {
    const scenario = loadScenario(file);
    const card = loadTierCard(config.characterCard, cardKey({ tier: scenario.tier, knowsBot: scenario.knowsBot }), { ...(scenario.everydayLife ? { everydayLife: true, ...(scenario.everydayFrom ? { everydayFrom: scenario.everydayFrom } : {}), menu: true, ...(scenario.menuFrom ? { menuFrom: scenario.menuFrom } : {}) } : {}) });
    // 日记里的世界按同学档（ADR 0026，和 bot 一样）
    const diaryCard = loadTierCard(config.characterCard, 'classmate').character;
    const diaryWorld = diaryCard.herWorld;
    const diaryWorldSchedule = diaryCard.schedule;
    const name = basename(file, '.json');
    console.log(`${name}：${scenario.tier} 档，跑 ${runs} 次${hindsight && scenario.memory ? '（带记忆）' : ''}……`);
    const width = parallel ?? (hindsight && scenario.memory ? 1 : runs);
    const results = await inBatches(runs, width, async i => {
        const dataDir = join(root, name, `r${i + 1}`);
        const result = await runScenario(scenario, {
            runId: `${stamp}-s${fileIndex + 1}r${i + 1}`,
            dataDir,
            card,
            llm: config.llm,
            prompt: config.prompt,
            speechCheck: config.speechCheck,
            herDays: config.herDays,
            candidates: candidatesOption === undefined ? config.candidates : Number(candidatesOption),
            ...(deliberation !== 'off' ? { deliberation } : {}),
            ...(deliberation !== 'off' || deliberateModelOption !== undefined ? { deliberateLlm: deliberateLlm(config.llm, deliberateModelOption ?? loaded.deliberateModel) } : {}),
            ...(deliberateNoteFile ? { deliberateNote: readFileSync(deliberateNoteFile, 'utf8').trim() } : {}),
            ...(frameOption === 'solve' ? { replyFrame: 'solve' as const } : {}),
            ...(factOption ? { factCheck: factOption as 'off' | 'log' | 'fix' } : {}),
            ...(diaryWorld ? { diaryWorld } : {}),
            ...(diaryWorldSchedule ? { diaryWorldSchedule } : {}),
            hindsight,
            recallTimeoutMs: config.memory?.recallTimeoutMs,
            keepBank,
            ...(contextTurns ? { contextTurns } : {}),
        });
        writeFileSync(join(dataDir, 'report.md'), renderReport(result));
        writeFileSync(join(dataDir, 'result.json'), JSON.stringify(result, null, 2));
        return result;
    });
    for (const [i, result] of results.entries()) {
        for (const step of result.steps) for (const generation of step.generations) { usage.generations++; usage.tokens += generation.tokens ?? 0; }
        for (const step of result.steps) for (const fact of step.facts ?? []) { usage.audits++; usage.auditChars += fact.chars; }
        failed += result.checks.failed;
        console.log(`  r${i + 1}：检查 ${checkSummary(result.checks)} · ${exitSummary(result)} → ${join(result.dataDir, 'report.md')}`);
    }
}
// 用量小计（10-23 用户：「昨天的花费好像有点高」——实测 10-22 的 4,800 次生成、约 2,500 万输入 token 几乎都是模拟，线上自己一天只有几十次）：每次跑完看一眼，别在不知道的情况下烧
console.log(`用量小计：这次共 ${usage.generations} 次模型生成（聊天 / 主动 / 内心；不含看图、抽取、记忆），输入约 ${(usage.tokens / 1e6).toFixed(2)} 百万 token（估法同 tokens.ts；DeepSeek 有上下文缓存，实际更便宜）${usage.audits ? `；另有 ${usage.audits} 次事实审稿，输入约 ${(usage.auditChars / 1.6 / 1e6).toFixed(2)} 百万 token（按每 token 约 1.6 个字符估）` : ''}`);
process.exit(failed > 0 ? 1 : 0);

/** 跑 count 次 job，同时最多 width 个；结果按次序返回 */
async function inBatches<T>(count: number, width: number, job: (i: number) => Promise<T>): Promise<T[]> {
    const results: T[] = new Array(count);
    let next = 0;
    const worker = async () => { while (next < count) { const i = next++; results[i] = await job(i); } };
    await Promise.all(Array.from({ length: Math.min(width, count) }, worker));
    return results;
}
