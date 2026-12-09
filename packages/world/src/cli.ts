/**
 * 手动跑一遍世界：给个配置，打印此刻断面和今天已排好的事。
 * 用法：node src/cli.ts [--config 路径] [--json] [--ask] [--digest] [--past N]
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { World } from './api/world.ts';
import { ask, answerPast } from './api/answers.ts';
import type { AskWhat } from './api/answers.ts';
import { fileJournal } from './store/journal.ts';
import { LeaseBusyError, fileWriterGate } from './store/writer-gate.ts';
import type { WriterGate } from './store/writer-gate.ts';
import { openMeteoSource } from './intake/weather.ts';
import { addDaysToKey, localDateKey, localParts, startOfLocalKey } from './domain/time.ts';
import type { WorldConfig } from './domain/types.ts';
import { WEEKDAY_NAMES } from './domain/types.ts';

/** 示例配置：换成自己的城市、课表和学期就对上了 */
export const EXAMPLE_CONFIG: WorldConfig = {
  zone: 'Asia/Shanghai',
  seedSalt: 'demo',
  place: { name: '学校', label: '示例校区', lat: 36.65, lon: 117.0 },
  term: { start: '2026-09-01', end: '2027-01-10' },
  timetable: [
    { weekday: 2, start: '08:00', end: '09:40', name: '计算机网络', place: '教学楼' },
    { weekday: 4, start: '10:00', end: '11:40', name: '数据结构', place: '教学楼' },
  ],
  meals: [
    { name: '午饭', start: '12:00', end: '12:40', place: '食堂' },
    { name: '晚饭', start: '17:50', end: '18:30', place: '食堂' },
  ],
  venues: [
    { id: 'library', name: '图书馆', close: '21:00', place: '图书馆' },
    { id: 'bath', name: '澡堂', open: '12:00', close: '22:30', place: '澡堂' },
    // 一天开两段：中午关门三小时。这种作息写 windows，不用拼 open/close
    {
      id: 'study-room',
      name: '自习室',
      place: '自习室',
      windows: [
        { open: '07:30', close: '11:30' },
        { open: '14:00', close: '22:00' },
      ],
    },
  ],
  holidays: [],
  lightsOut: '23:00',
  random: { maxDrawsPerDay: 2, enabled: true },
};

function hhmm(ms: number, zone: string): string {
  const p = localParts(ms, zone);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const configAt = args.indexOf('--config');
  let config = EXAMPLE_CONFIG;
  if (configAt >= 0) {
    const path = args[configAt + 1];
    if (!path) throw new Error('--config 后面要给路径');
    config = JSON.parse(await readFile(path, 'utf8')) as WorldConfig;
  }
  const journalPath = process.env.WORLD_JOURNAL ?? '.tmp/world/journal.jsonl';
  // 一整个进程的写罩在同一份租约里：跑完就放，抛错也放。
  // 另一个宿主同时在写这本账时，不排队、不并写，直接说清谁占着（取舍见 ADR 0355）。
  const gate = fileWriterGate(journalPath);
  // 分片默认关：孪生实测 5000 行时 readAll 反而慢 10.5×，readRange 要到几万行才划算（ADR 0356 第 3 节）。
  // 等断点指针把「每步读全账」那条路去掉以后再默认开。WORLD_SHARDS=1 可提前打开试。
  const shards = process.env.WORLD_SHARDS === '1';
  try {
    await gate.exclusive(() => run(gate, config, journalPath, args, shards));
  } catch (err) {
    if (err instanceof LeaseBusyError) {
      const holder = err.holderPid ? `PID ${err.holderPid}` : '写入者不详';
      console.error(`世界账本正被另一个进程写着（${holder}），这次不写。等它跑完再试。`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

async function run(
  gate: WriterGate,
  config: WorldConfig,
  journalPath: string,
  args: string[],
  shards: boolean,
): Promise<void> {
  const json = args.includes('--json');
  const wantsAnswers = args.includes('--ask');
  const world = new World({
    config,
    // 按日切分片，日期按她的时区切。默认关（见上面 WORLD_SHARDS 那段注释）；开着时老账本冻结在前，读照样读得到。
    journal: fileJournal(journalPath, gate, { shards, zone: config.zone }),
    gate,
    weather: openMeteoSource({ lat: config.place.lat, lon: config.place.lon }),
  });
  const advanced = await world.advance();
  const snap = await world.now();
  const events = await world.log();

  if (json) {
    console.log(JSON.stringify({ snapshot: snap, events, advanced: advanced.advanced }, null, 2));
    return;
  }
  if (wantsAnswers) {
    const asks: AskWhat[] = ['clock', 'weather', 'calendar', 'sun', 'turn', 'rain', 'open', 'day'];
    for (const what of asks) {
      const a = ask(what, snap, config);
      console.log(`  ${what}: ${a.ok ? a.text : `不知道（${a.reason}）`}${a.stale ? '（旧了）' : ''}`);
    }
    return;
  }
  const pastDays = args.includes('--past') ? Number(args[args.indexOf('--past') + 1] ?? 1) : 0;
  if (args.includes('--digest')) {
    const list = await world.candidates();
    console.log(
      `候选（${list.items.length} 条；今天已说 ${list.toldToday} 条，压掉 ${list.suppressed} 条）`,
    );
    for (const c of list.items) {
      console.log(`  ${c.salience.toFixed(2)}  ${hhmm(c.event.at, config.zone)}  ${c.event.text}`);
    }
    if (list.items.length === 0) console.log('  没有值得主动说的');
    return;
  }
  if (pastDays > 0) {
    const todayKey = localDateKey(Date.now(), config.zone);
    const from = startOfLocalKey(addDaysToKey(todayKey, -pastDays), config.zone);
    const to = startOfLocalKey(todayKey, config.zone) - 1;
    const recap = await world.past(from, to);
    console.log(answerPast(recap, config).text);
    return;
  }
  const sun = snap.sun
    ? `日出 ${hhmm(snap.sun.sunrise, config.zone)} 日落 ${hhmm(snap.sun.sunset, config.zone)}`
    : '日照不知道';
  const weather = snap.weather
    ? `${snap.weather.condition} ${snap.weather.tempC}℃${snap.weather.stale ? '（数据旧了）' : ''}`
    : '天气不知道';
  const term = `第 ${snap.weekOfTerm ?? '?'} 周`;
  console.log(
    `${snap.localDate} ${WEEKDAY_NAMES[snap.weekday]} · ${snap.termPhaseName}${snap.weekOfTerm ? ` ${term}` : ''} · ${snap.dayPhaseName}`,
  );
  console.log(`${sun} · ${weather}`);
  if (snap.nextTurn) console.log(`下一个转折点：${snap.nextTurn.label} ${hhmm(snap.nextTurn.at, config.zone)}`);
  console.log(`今天排好的事（${events.length} 条）：`);
  for (const e of events) {
    const mark = e.status === 'fired' ? '·' : e.status === 'vetoed' ? '×' : e.status === 'seen' ? '✓' : ' ';
    console.log(`  ${mark} ${hhmm(e.at, config.zone)} ${e.text}${e.probability !== undefined ? `（${Math.round(e.probability * 100)}%）` : ''}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
