// ADR 地图：docs/adr 下每一份一行——编号、标题、文件里写的状态、它管的开关（功能总表 features.ts 的 adr 字段；并进别的开关的旧键看 absorbs）和那些开关在线上快照里开没开。
// 为什么：近 300 份 ADR，文件头的「状态」常常停在写的那天（「未上线」的早就上了），新会话不知道哪份还算数。
// 线上开没开以快照为准（exchange/live 最新一份，scripts/read-switches.mjs 导出），文件里的状态只照抄、不当真。
// 用法：node scripts/adr-map.mjs [--out docs/adr/MAP.md]（不给 --out 就打印）。生成物别手改。
// 第 5 列「状态可信度」把文件里停写的状态和线上开关列对一遍，带 ❗ 的别按状态行下结论；
// 同一条命令还会在 MAP 旁边写出 RETIRED.md（已退场清单，ADR 原件一律不动）。
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));

// 2026-11-29 查实：仓库只有 main 和 7 个 sa/t-xx；claude/* 和 dsh/* 全部不存在。
// 不在这里调 git：adrMap() 保持纯函数、好测；将来分支情况变了只改这一处。
const LIVE_BRANCHES = new Set(['main']);

/** 状态行原文（去加粗、竖线换斜杠），不截断；判断关键字要用它，表格里的那份会截到 60 字 */
export function statusLine(text) {
    return (/^-\s*状态\s*[：:]\s*(.+)$/m.exec(text)?.[1] ?? '').replace(/\*\*/g, '').replace(/\|/g, '/').trim();
}

/** 一份 ADR 的头：标题、状态行（去掉加粗，截到 maxStatus 字） */
export function readAdr(text, maxStatus = 60) {
    const title = (/^#\s*(?:ADR\s*)?\d{4}\s*[：:]\s*(.+)$/m.exec(text)?.[1] ?? /^#\s*(.+)$/m.exec(text)?.[1] ?? '').trim();
    let status = statusLine(text);
    if ([...status].length > maxStatus) status = `${[...status].slice(0, maxStatus).join('')}…`;
    return { title: title.replace(/\|/g, '/'), status };
}

/** 快照里 qqbot 插件那一块的开关值 */
export function liveValues(yamlText) {
    const yaml = require('js-yaml');
    const root = yaml.load(yamlText);
    const plugin = Object.values(root?.plugins ?? {}).find(p => p && typeof p === 'object' && 'contacts' in p) ?? {};
    return plugin;
}

/**
 * 开关合并（docs/plans/2026-11-24-switch-merge-design.md）：快照里还写着旧键时，新键的线上值按合并表从旧键算（迁移前后的快照都能出图）；
 * 新键和旧键都没写的组照旧是「默认」。merges / defaults / mergeInput 是 bot 的 SWITCH_MERGES、DEFAULTS、mergeSwitchInput
 */
export function mergedLive(live, merges, defaults, mergeInput) {
    if (!live) return live;
    const merged = mergeInput(live, defaults, merges);
    const out = { ...live };
    for (const merge of merges) {
        if (live[merge.key] !== undefined || merge.legacy.some(key => live[key] !== undefined)) out[merge.key] = merged[merge.key];
    }
    return out;
}

/** 快照里的值 → 开 / 关 / 默认；{ enabled } 这种对象（dsh、memory、vision）看 enabled */
export const onOff = value => {
    if (value === undefined) return '默认';
    if (value !== null && typeof value === 'object') return value.enabled === true ? '开' : '关';
    return value === true || (typeof value === 'string' && value !== 'off' && value !== '') ? '开' : '关';
};

/** 状态行里提到的分支名（只认「分支 `xxx`」这种写法；「随 `dsh/xxx` 提供」「原分支 `adr-xxx`」不算） */
function mentionedBranches(status) {
    return [...status.matchAll(/分支\s*`?([a-zA-Z0-9_.\/-]+)/g)].map(m => m[1]);
}

/** 状态里还挂着 claude/*、dsh/* 这种已经不存在的开发分支 */
function deadBranch(status) {
    return mentionedBranches(status).some(branch => !LIVE_BRANCHES.has(branch) && /^(claude|dsh)\//.test(branch));
}

/**
 * 状态可信度：只比状态行原文（未截断）和开关列的线上显示，不改 ADR 原件。
 * 分支提到的是更具体的信号，先判它；anyOn / anyOff 是这一 ADR 的开关在线上的实际显示。
 */
function statusCredibility(status, anyOn, anyOff) {
    if (/已删|已撤/.test(status)) return '已删';
    if (/已被[^。；]{0,80}取代|被替代/.test(status)) return '被替代';
    if (deadBranch(status)) return anyOn ? '❗状态过期（分支没了，线上已开）' : '❗分支已不存在';
    if (/未上线|待上线|未合并|草稿|草案|提议|候选/.test(status) && anyOn) return '❗状态过期（线上已开）';
    if (/已上线|已实现|已部署/.test(status) && !anyOn && anyOff) return '❗状态过期（线上是关的）';
    return '';
}

/** 一份 ADR 的地图行所需事实；status 是截断给表格看的，fullStatus 用来判断 */
function adrFacts({ name, text }, features, live, forcedOff) {
    const number = /^(\d{4})/.exec(name)?.[1];
    const fullStatus = statusLine(text);
    const { title, status } = readAdr(text);
    // 开关合并：并进别的开关的旧键（absorbs）挂在新键下面，写成「`新键`（原 `旧键`）」
    const switches = features
        .map(f => ({ key: f.key, own: f.adr === number, absorbed: (f.absorbs ?? []).filter(a => a.adr === number).map(a => a.key) }))
        .filter(s => s.own || s.absorbed.length);
    const states = switches.map(({ key }) => {
        if (!live) return '';
        const state = onOff(live[key]);
        return state === '开' && forcedOff.has(key) ? '关（被 fewerRules 关掉）' : state;
    });
    const anyOn = states.some(s => s === '开');
    const anyOff = states.some(s => s.startsWith('关'));
    return { number, title, status, fullStatus, switches, states, anyOn, anyOff, credibility: statusCredibility(fullStatus, anyOn, anyOff) };
}

/**
 * files：[{ name, text }]；features：[{ key, adr }]；live：快照里的值（键 → 值），没有快照给 undefined。
 * 返回 markdown。
 */
// forcedOff：线上开着、但启动时被别的开关强制关掉的（fewerRules 的 relaxStyle），标「关（被 fewerRules 关掉）」
export function adrMap(files, features, live, source = '', forcedOff = new Set()) {
    const rows = [];
    const counts = { expired: 0, branch: 0, deleted: 0, replaced: 0 };
    const seen = new Map();
    for (const file of files) {
        const facts = adrFacts(file, features, live, forcedOff);
        const { number, title, status, switches, states, credibility } = facts;
        if (!number) continue;
        seen.set(number, [...(seen.get(number) ?? []), file.name]);
        const liveText = switches.map(({ key, absorbed }, i) => {
            const name = `\`${key}\`${absorbed.length ? `（原 ${absorbed.map(old => `\`${old}\``).join('、')}）` : ''}`;
            return states[i] ? `${name} ${states[i]}` : name;
        }).join('、');
        if (credibility === '❗分支已不存在') counts.branch++;
        else if (credibility.startsWith('❗')) counts.expired++;
        else if (credibility === '已删') counts.deleted++;
        else if (credibility === '被替代') counts.replaced++;
        rows.push(`| [${number}](${file.name}) | ${title} | ${status} | ${liveText} | ${credibility} |`);
    }
    const dup = [...seen].filter(([, names]) => names.length > 1);
    return [
        '# ADR 地图（生成的，别手改）',
        '',
        '> 由 `node scripts/adr-map.mjs --out docs/adr/MAP.md` 生成。「文件里的状态」照抄每份 ADR 头上那行，常常停在写的那天；',
        `> 开关和线上值来自功能总表（\`packages/bot/src/platform/features.ts\` 的 adr 字段）和线上快照${source ? `（\`${source}\`）` : ''}——**以这一列为准**。「默认」= 快照里没写，按代码默认值。`,
        '> 编号登记、撞号的说明见 [INDEX.md](INDEX.md)。',
        `> 状态审计：共 ${rows.length} 份；状态过期 ${counts.expired} 条、分支已不存在 ${counts.branch} 条、已删 ${counts.deleted} 条、被替代 ${counts.replaced} 条。`,
        '',
        ...(dup.length ? ['**同一个编号有两份的**：' + dup.map(([n, names]) => `${n}（${names.join('、')}）`).join('；'), ''] : []),
        '| ADR | 标题 | 文件里的状态 | 开关（线上） | 状态可信度 |',
        '|---|---|---|---|---|',
        ...rows,
        '',
    ].join('\n');
}

/** 已退场清单：只列状态行里能找到依据的三类；每条的理由都取自状态原文 + 算出来的可信度 */
export function retiredMd(files, features, live, forcedOff = new Set()) {
    const groups = { deleted: [], branch: [], replaced: [] };
    const plain = text => text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    for (const file of files) {
        const { number, title, switches, credibility, fullStatus } = adrFacts(file, features, live, forcedOff);
        if (!number) continue;
        const row = (why) => `| [${number}](${file.name}) | ${title} | ${why} |`;
        if (credibility === '已删') {
            const m = /已删（(\d{4}-\d{2}-\d{2})，([^）]*?)：([^；）]*)/.exec(fullStatus);
            const who = m ? m[2].replace(/\[([^\]]+)\]\([^)]+\)/g, '（$1）').replace(/\s+（/, '（').replace(/\s+/g, ' ').trim() : '';
            groups.deleted.push(row(m ? `${m[1]} ${who}：${plain(m[3])}` : '状态行写明「已删」'));
        } else if (credibility === '❗分支已不存在' && switches.length === 0) {
            const branch = mentionedBranches(fullStatus)[0] ?? '已不存在的分支';
            const lead = fullStatus.split('（')[0];
            groups.branch.push(row(`状态写「${lead}」，分支 \`${branch}\` 已不存在；该 ADR 没有任何开关`));
        } else if (credibility === '被替代') {
            const m = /已被\s*(\[ADR\s*\d{4}\]\([^)]+\))\s*取代/.exec(fullStatus);
            groups.replaced.push(row(m ? `状态写明「已被 ${m[1]} 取代」` : '状态写明「被替代」'));
        }
    }
    const table = rows => ['| ADR | 标题 | 为什么 |', '|---|---|---|', ...rows, ''];
    return [
        '# 已退场（生成的，别手改）',
        '',
        '> 由 `node scripts/adr-map.mjs --out docs/adr/MAP.md` 生成（和 MAP.md 一起写出）。',
        '> 原件仍在 `docs/adr/` 里保留——ADR 不可变，这份只是"别再照它改代码"的提示。',
        '',
        ...(groups.deleted.length ? ['## 状态写着已删的', '', ...table(groups.deleted)] : []),
        ...(groups.branch.length ? ['## 状态写着分支、但分支早就不存在、也没有任何开关的', '', ...table(groups.branch)] : []),
        ...(groups.replaced.length ? ['## 被后来者取代的', '', ...table(groups.replaced)] : []),
    ].join('\n');
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (invoked === fileURLToPath(import.meta.url)) {
    const dir = join(REPO, 'docs', 'adr');
    const files = readdirSync(dir).filter(name => /^\d{4}-.*\.md$/.test(name)).sort().map(name => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
    const { FEATURES } = await import(new URL('../packages/bot/src/platform/features.ts', import.meta.url).href);
    const liveDir = join(REPO, 'exchange', 'live');
    const snapshot = readdirSync(liveDir).filter(name => /^koishi-.*\.ya?ml$/.test(name)).sort().at(-1);
    const { SWITCH_DEFAULTS } = await import(new URL('../packages/bot/src/platform/config.ts', import.meta.url).href);
    const { mergeSwitchInput, SWITCH_MERGES } = await import(new URL('../packages/bot/src/platform/switch-merge.ts', import.meta.url).href);
    const live = snapshot ? mergedLive(liveValues(readFileSync(join(liveDir, snapshot), 'utf8')), SWITCH_MERGES, SWITCH_DEFAULTS, mergeSwitchInput) : undefined;
    // 少规矩（fewerRules）开着时，启动时 relaxStyle 把只管说话风格的那几个强制关掉：线上实际是关的
    const { relaxStyle } = await import(new URL('../packages/bot/src/language/fewer-rules.ts', import.meta.url).href);
    const forcedOff = live && onOff(live.fewerRules) === '开'
        ? new Set(Object.entries(relaxStyle({})).filter(([, value]) => value === false).map(([key]) => key))
        : new Set();
    const md = adrMap(files, FEATURES, live, snapshot ? `exchange/live/${snapshot}` : '', forcedOff);
    const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : undefined;
    if (out) {
        writeFileSync(resolve(out), md);
        const retired = join(dirname(resolve(out)), 'RETIRED.md');
        writeFileSync(retired, retiredMd(files, FEATURES, live, forcedOff));
        console.log(`写了 ${out}：${files.length} 份；写了 ${retired}`);
    } else process.stdout.write(md);
}
