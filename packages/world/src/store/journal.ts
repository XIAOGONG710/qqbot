/** 账本：只追加，不修改。世界的全部状态都能从这里重放出来。 */
import { createReadStream } from 'node:fs';
import type { Stats } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { JournalRecord, Ms } from '../domain/types.ts';
import { localDateKey, parseDateKey } from '../domain/time.ts';
import type { WriterGate } from './writer-gate.ts';

export interface Journal {
  append(record: JournalRecord): Promise<void>;
  readAll(): Promise<JournalRecord[]>;
  /**
   * 只读这段时间之后的记录。业务（投递、断面）只看最近几十小时，
   * 一年账本三万五千行全量 parse 是白烧的算力。
   * 单文件模式下仍是先读后筛；开了按日落盘（`shards`）才真能跳过旧日期的文件，
   * 性能账与口径见 ADR 0356。
   */
  readRange(from: Ms): Promise<JournalRecord[]>;
}

/** 调试回调的载荷。探针与测试靠 parsedLines 分开数「读了几次盘」和「真解析了几行」。 */
export interface ReadInfo {
  file: string;
  bytes: number;
  cached: boolean;
  /** 本次真解析了几行：整本重读=整本行数，尾读=新增行数，纯命中=0 */
  parsedLines: number;
  /** 本次从新尾读到的字节数；整本重读与纯命中记 0 */
  tailBytes: number;
}

export interface FileJournalOptions {
  /**
   * 按日落盘到 `<dir>/<本地日期>.jsonl`。默认关——关着就是原来的单文件行为，
   * 一字不变。开的时候把 `zone` 一起给：日期切错不丢数据（老文件和分片都会合回来），
   * 只是文件归错、`readRange` 少剪一刀。
   */
  shards?: boolean;
  /** 切日期用的时区，只在 `shards` 为真时用。不给就按 UTC 并提示一次。 */
  zone?: string;
  /** 分片目录，默认 `<账本文件所在目录>/days`。 */
  dir?: string;
  /**
   * 调试用：每次 readAll/readRange 真去读盘还是命中缓存。给测试和探针用，生产可以不传。
   * `cached: true` 表示这次没读文件内容（stat 不算读内容），`bytes` 给 0；
   * 尾读时 `cached: false` 但 `tailBytes` 只是新尾那一段，`parsedLines` 只是新增行。
   */
  onRead?: (info: ReadInfo) => void;
}

/**
 * 读缓存 + 尾游标。ADR 0357 去掉了同约重复读，0358 去掉了「每读一次全本 parse」，
 * 0361 把「只在本把租约内有效」换成按字节证据续用（见下面 ReadCache 的注释）。
 * 缓存的是 `readAll()` 那份合并数组；`cursors` 记每个文件已同步到哪个字节、贡献的记录落在数组的哪一段。
 * 命中且文件只追加时，只读新尾、只 parse 完整行、push 进对应段；其余情况整本重读。
 * 记录对象本身与调用方共享（现有调用方只读），只有外层数组每次都新给一份。
 */
interface FileCursor {
  file: string;
  /** 已同步到的字节偏移，永远停在最后一个 `\n` 之后（半行不吞） */
  offset: number;
  /** 建/推进游标那一刻文件的 mtimeMs；尺寸没变但时间戳变了 = 原地改写过，作废重读 */
  mtimeMs: number;
  /** 该文件贡献的记录在 records 里的起始下标 */
  index: number;
  /** 该文件贡献的记录数 */
  count: number;
}

/**
 * 读缓存。0357 定的是「只在持着租约那一段时间里有效」，本批（0361）改成
 * **只要还持着某把租约、且每个文件的字节证据对得上就续用**，跨不跨租约无关：
 * 作废判据全在内容上（分片名单、每文件尺寸、mtime、半行），不靠「换了一把锁」这件事本身。
 * 写侧不受影响——append 仍旧 `assertHeld()` 拿锁文件验明正身（writer-gate.ts:314）。
 */
interface ReadCache {
  records: JournalRecord[];
  /** 分片目录名单；null = 单文件模式，'' = 分片模式但还没有分片 */
  shardNames: string | null;
  cursors: FileCursor[];
}

/** 缓存决策：invalid=整本重读；fresh=一字未变纯命中；delta=只补差异（已有文件的新尾 + 目录末尾新增的分片） */
type CacheDecision =
  | { ok: false }
  | { ok: true; mode: 'fresh' }
  | { ok: true; mode: 'delta'; parts: TailPart[]; added: string[] };

interface TailPart {
  cursor: FileCursor;
  from: number;
  to: number;
  /** 这次 stat 看到的 mtimeMs，尾吃完要一并写回游标，否则下次误判成原地改写过 */
  mtimeMs: number;
}

interface Parsed {
  records: JournalRecord[];
  bytes: number;
}

/** 只认这个形状的文件名，别的一律不当天账本读 */
const SHARD_NAME = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

/**
 * 并发读的分池上限。不封顶的话，账本长到几年就有上千个分片，
 * 一次全发出去是同时开上千个 fd——不是快慢问题，是会 EMFILE。
 * 8 个一路走已经把 I/O 延迟叠得差不多，再大收益也平了。
 */
const READ_POOL = 8;

/** 按分池并发跑 fn，结果保持原顺序（分片顺序就是合并顺序，不能让谁先回来决定） */
async function mapPool<T, R>(items: readonly T[], fn: (item: T) => Promise<R>, limit = READ_POOL): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * 形状对还不够：`2026-13-99.jsonl` 合正则却不是日历上的一天（孪生实测，见 ADR 0356 第 4 节）。
 * 「是不是真实存在的一天」只在 `parseDateKey` 里判一次（`src/domain/time.ts`），这里不另写一套。
 */
function isRealDayKey(key: string): boolean {
  try {
    parseDateKey(key);
    return true;
  } catch {
    return false;
  }
}
const warnedDirs = new Set<string>();
const warnedZone = new Set<string>();

/**
 * 只认「以 \n 结尾」的完整行：尾部没换行的半个片段留着，下次被补全时再读，
 * 这样既不重复计行、也不会把写了一半的 JSON 当成一条记录。坏行照旧跳过。
 * 不做逐行 trim：纯空行 JSON.parse 一样抛错，跳过的结果相同；带回车换行的行 JSON.parse 也认
 * （值后面的空白不算语法错误），少一次字符串分配，60000 行的账就少 60000 次。
 */
function parseText(text: string): JournalRecord[] {
  const out: JournalRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as JournalRecord);
    } catch {
      // 坏了的一行跳过，不让它拖垮整本账
    }
  }
  return out;
}

/** readRange 用的老路：整本读、parse 全部片段（含末行无换行的情况）。 */
async function parseLines(file: string): Promise<Parsed> {
  let buf: Buffer;
  try {
    buf = await readFile(file);
  } catch {
    return { records: [], bytes: 0 };
  }
  return { records: parseText(buf.toString('utf8')), bytes: buf.length };
}

/**
 * 建游标时的整本读：记录只取完整行，offset 停在最后一个 \n 之后。
 * 文件不存在按空处理；size 给真实字节数，供 onRead 报账。
 * mtimeMs 是 0361 的作废证据之一：多一次 stat（60000 行 42 个分片实测总共 +0.5ms 上下），
 * 换的是「别人原地改写过我也能看出来」——只看尺寸的话，改一个字不改长度的修订会被漏掉。
 */
async function readWholeWithCursor(file: string): Promise<{ records: JournalRecord[]; size: number; offset: number; mtimeMs: number } | null> {
  let st: Stats;
  try {
    st = await stat(file);
  } catch {
    return null;
  }
  let buf: Buffer;
  try {
    buf = await readFile(file);
  } catch {
    return null;
  }
  const lastNl = buf.lastIndexOf(0x0a);
  const offset = lastNl < 0 ? 0 : lastNl + 1;
  return { records: parseText(buf.subarray(0, offset).toString('utf8')), size: buf.length, offset, mtimeMs: st.mtimeMs };
}

/** 只读 [from, to) 这段新尾；读失败返回 null，调用方退化成整本重读。 */
function readTail(file: string, from: number, to: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const done = (value: Buffer | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const stream = createReadStream(file, { start: from, end: to - 1 });
    stream.on('data', (chunk) => { chunks.push(Buffer.from(chunk)); });
    stream.on('end', () => done(Buffer.concat(chunks)));
    stream.on('error', () => done(null));
  });
}

export function fileJournal(path: string, gate?: WriterGate, opts: FileJournalOptions = {}): Journal {
  const shards = opts.shards ?? false;
  const zone = opts.zone ?? 'UTC';
  if (shards && !opts.zone && !warnedZone.has(path)) {
    warnedZone.add(path);
    console.warn(`[world] 开了分片却没给 zone，按 UTC 切日期：${path}`);
  }
  const dir = opts.dir ?? join(dirname(path), 'days');
  const dirs = new Map<string, Promise<unknown>>();
  const ensure = (target: string): Promise<unknown> => {
    let ready = dirs.get(target);
    ready ??= mkdir(target, { recursive: true });
    dirs.set(target, ready);
    return ready;
  };
  /** 日期升序的分片路径；`fromKey` 给了就只留那天及以后的 */
  const shardFiles = async (fromKey?: string): Promise<string[]> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const odd: string[] = [];
    const kept: string[] = [];
    for (const name of names.sort()) {
      if (!SHARD_NAME.test(name) || !isRealDayKey(name.slice(0, 10))) {
        odd.push(name);
        continue;
      }
      if (fromKey && name.slice(0, 10) < fromKey) continue;
      kept.push(join(dir, name));
    }
    if (odd.length && !warnedDirs.has(dir)) {
      warnedDirs.add(dir);
      console.warn(`[world] 账本分片目录里有不像日期的文件，不当天账本读：${dir} → ${odd.join('、')}`);
    }
    return kept;
  };
  const onRead = opts.onRead;
  /** 命中/未命中都喊一次，探针才数得清；命中时压根没读内容，bytes 给 0 */
  const emit = (bytes: number, cached: boolean, parsedLines: number, tailBytes: number): void => {
    onRead?.({ file: path, bytes, cached, parsedLines, tailBytes });
  };
  /** 一次 readAll 的全量口径：老账本在前、分片按日期接在后面，不排序 */
  const loadAll = async (): Promise<{
    records: JournalRecord[];
    shardNames: string | null;
    cursors: FileCursor[];
    bytes: number;
    parsedLines: number;
  }> => {
    let bytes = 0;
    let parsedLines = 0;
    const cursors: FileCursor[] = [];
    // 一次整本读要摸十几个甚至几十个分片。串行 await 就是把这点 I/O 延迟一个个加起来
    // （60000 行 42 个分片实测 100ms，其中光排队就占掉三成），改成并发发出去、按原顺序装配。
    // 顺序不能乱：老账本在最前、分片按日期升序接在后面，游标的 index 也照这个顺序算。
    const files = shards ? [path, ...(await shardFiles())] : [path];
    const loaded = await mapPool(files, (file) => readWholeWithCursor(file));
    const merged: JournalRecord[] = [];
    let idx = 0;
    for (let i = 0; i < files.length; i++) {
      const recs = loaded[i]?.records ?? [];
      bytes += loaded[i]?.size ?? 0;
      parsedLines += recs.length;
      for (const r of recs) merged.push(r);
      cursors.push({ file: files[i]!, offset: loaded[i]?.offset ?? 0, mtimeMs: loaded[i]?.mtimeMs ?? 0, index: idx, count: recs.length });
      idx += recs.length;
    }
    return { records: merged, shardNames: shards ? files.slice(1).join('|') : null, cursors, bytes, parsedLines };
  };
  /**
   * 缓存还能不能用、要补哪些差异（已有文件的新尾 + 目录末尾新增的分片）。截短、原地改写
   * （尺寸没变但 mtime 变了）、分片名单对不上前缀都在这里一票否决，
   * readAll / readRange / append 都走它，不许绕过。
   * 0361 起这里**不再比 token/epoch**：换租约本身不是作废理由，字节证据才是。
   * 但没持着租约就一个字节都不缓存——`gate.held()` 为空时照样整本重读。
   */
  const cacheOk = async (c: ReadCache): Promise<CacheDecision> => {
    // 没给闸门时压根不建缓存；这里再挡一道，防止谁误把缓存塞进来
    if (!gate) return { ok: false };
    if (!gate.held()) return { ok: false };
    // 换一天会多出一个新分片。0358 的做法是「名单一变就整本重读」，可账本只要活着，
    // 每过一天必然多一个文件——真跑一年就是每轮把七百多个分片全读一遍（实测 429.61ms/轮，
    // 比分片之前还慢 37 倍）。名单变化不再一票否决，改成按前缀比：原来的名单必须一字不差
    // 地还是现在名单的前头一段，多出来的只允许是排在末尾的新日期文件；否则（少了、改了名、
    // 中间插了更早的一天）照旧整本重读。
    let added: string[] = [];
    if (shards) {
      const now = await shardFiles();
      const before = c.shardNames ? c.shardNames.split('|') : [];
      if (now.length < before.length) return { ok: false };
      for (let i = 0; i < before.length; i++) if (now[i] !== before[i]) return { ok: false };
      added = now.slice(before.length);
    }
    const parts: TailPart[] = [];
    for (const cur of c.cursors) {
      let st: Stats | null;
      try {
        st = await stat(cur.file);
      } catch (e) {
        // 建缓存时文件就不存在，按 0 算；别的 stat 错误宁可判过期
        if ((e as NodeJS.ErrnoException | null)?.code === 'ENOENT') st = null;
        else return { ok: false };
      }
      const size = st?.size ?? 0;
      if (size < cur.offset) return { ok: false }; // 被截短 / 换了文件，游标指到了不存在的字节
      // 字节一个没多却换了时间戳：那是原地改写（改一个不改长度的修订），游标说不了它改了什么
      if (st && size === cur.offset && st.mtimeMs !== cur.mtimeMs) return { ok: false };
      // 分片模式下老账本是冻结的，它变了（含凭空出现/消失）就整本重读，绝不当成新尾
      if (shards && cur.file === path && size !== cur.offset) return { ok: false };
      if (size > cur.offset) parts.push({ cursor: cur, from: cur.offset, to: size, mtimeMs: st ? st.mtimeMs : cur.mtimeMs });
    }
    return parts.length || added.length ? { ok: true, mode: 'delta', parts, added } : { ok: true, mode: 'fresh' };
  };
  /** 目录末尾新增的分片：整本读它们，接在合并顺序末尾，并给它们建游标。任一文件读不到 → null，调用方整本重读 */
  const applyAdded = async (c: ReadCache, added: string[]): Promise<{ bytes: number; parsedLines: number } | null> => {
    const loaded = await mapPool(added, (file) => readWholeWithCursor(file));
    let bytes = 0;
    let parsedLines = 0;
    for (let i = 0; i < added.length; i++) {
      const one = loaded[i];
      const file = added[i];
      if (!one || !file) return null;
      bytes += one.size;
      parsedLines += one.records.length;
      c.records.push(...one.records);
      c.cursors.push({ file, offset: one.offset, mtimeMs: one.mtimeMs, index: c.records.length - one.records.length, count: one.records.length });
      c.shardNames = c.shardNames ? `${c.shardNames}|${file}` : file;
    }
    return { bytes, parsedLines };
  };
  /** 把新尾里的完整行 parse 出来插进对应段；任一段读失败返回 null → 调用方整本重读 */
  const applyTail = async (c: ReadCache, parts: TailPart[]): Promise<{ bytes: number; parsedLines: number } | null> => {
    const adds: Array<{ cursor: FileCursor; recs: JournalRecord[]; next: number; mtimeMs: number }> = [];
    let bytes = 0;
    let parsedLines = 0;
    for (const part of parts) {
      const buf = await readTail(part.cursor.file, part.from, part.to);
      if (buf === null) return null;
      bytes += buf.length;
      const lastNl = buf.lastIndexOf(0x0a);
      // 整段都没有 \n：是写了一半的片段，不 parse、不推进，等下次补全再整段读回来
      if (lastNl < 0) continue;
      const recs = parseText(buf.subarray(0, lastNl + 1).toString('utf8'));
      adds.push({ cursor: part.cursor, recs, next: part.from + lastNl + 1, mtimeMs: part.mtimeMs });
      parsedLines += recs.length;
    }
    // 从合并顺序末尾往前插，前面各段的 index 才不会被后面的插入带偏
    for (let i = adds.length - 1; i >= 0; i--) {
      const a = adds[i];
      if (!a) continue;
      const at = a.cursor.index + a.cursor.count;
      c.records.splice(at, 0, ...a.recs);
      a.cursor.count += a.recs.length;
      a.cursor.offset = a.next;
      // 这段新尾是别人写的，mtime 也一起认下来；不认的话下次一比就是「尺寸没变但时间戳变了」，误判成原地改写
      a.cursor.mtimeMs = a.mtimeMs;
    }
    let idx = 0;
    for (const cur of c.cursors) { cur.index = idx; idx += cur.count; }
    return { bytes, parsedLines };
  };
  /** 把一次 delta 全吃完：先补已有文件的新尾（它们排在前面），再接目录末尾的新分片 */
  const applyDelta = async (
    c: ReadCache,
    d: { parts: TailPart[]; added: string[] },
  ): Promise<{ bytes: number; parsedLines: number } | null> => {
    const tail = d.parts.length ? await applyTail(c, d.parts) : { bytes: 0, parsedLines: 0 };
    if (!tail) return null;
    const grow = d.added.length ? await applyAdded(c, d.added) : { bytes: 0, parsedLines: 0 };
    if (!grow) return null;
    return { bytes: tail.bytes + grow.bytes, parsedLines: tail.parsedLines + grow.parsedLines };
  };
  let cache: ReadCache | null = null;
  return {
    async append(record) {
      // 给了闸门就必须持着租约才能写。闸门罩的是「读全账判重 → 跨 await → 写」这一整段，
      // 只罩 appendFile 这一行挡不住重复落账（取证见 ADR 0355 第 2 节）。
      gate?.assertHeld();
      const line = `${JSON.stringify(record)}\n`;
      if (!shards) {
        // 写之前先验一次：外部若动过文件就作废旧游标，不能把它的字节「认领」进缓存。
        // 只有 fresh（每个文件大小都等于游标）才接着 push + 推进偏移。
        if (cache) {
          const decision = await cacheOk(cache);
          if (!(decision.ok && decision.mode === 'fresh')) cache = null;
        }
        await ensure(dirname(path));
        await appendFile(path, line, 'utf8');
        if (!cache) return;
        // 写盘成功后再拿真实尺寸对账（和分片分支同一条口径，0359 定的）：必须正好等于
        // 「游标 + 这行字节数」。差一个字节就是有人在我们验完之后塞过东西，行照写，游标不认。
        const cur = cache.cursors[0];
        let st: Stats | null;
        try {
          st = await stat(path);
        } catch {
          st = null;
        }
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (!cur || !st || st.size !== cur.offset + lineBytes) {
          cache = null;
          return;
        }
        // 记录对象直接共享（调用方只读）
        cache.records.push(record);
        cur.offset = st.size;
        cur.mtimeMs = st.mtimeMs;
        cur.count += 1;
        return;
      }
      // 分片模式也能推进游标：落到哪天、写了几个字节都自己知道。两条硬条件——
      // 这行必须落在合并顺序的末尾（补写过去的某天要插在中间，宁可作废重读），
      // 且写完文件大小必须等于「游标 + 这行」，否则说明有人绕过闸门往里面塞过东西。
      const key = localDateKey(record.at, zone);
      const target = join(dir, `${key}.jsonl`);
      if (cache) {
        // 外部若在我们上次读之后追加过完整行，先把那段新尾吃进来再写，
        // 字节顺序（它的行在前、我们这行在后）才和数组顺序一致。
        const decision = await cacheOk(cache);
        if (!decision.ok) cache = null;
        else if (decision.mode === 'delta' && !(await applyDelta(cache, decision))) cache = null;
      }
      const mine = cache?.cursors.find((c) => c.file === target);
      const last = cache?.cursors[cache.cursors.length - 1];
      let keep = false;
      if (cache) {
        if (mine) keep = mine === last;
        else if (!last || last.file === path) keep = cache.shardNames !== null;
        else keep = key > basename(last.file).slice(0, 10);
      }
      await ensure(dir);
      await appendFile(target, line, 'utf8');
      if (!cache) return;
      let st: Stats | null;
      try {
        st = await stat(target);
      } catch {
        st = null;
      }
      const sizeNow = st?.size ?? -1;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (!keep || !st || sizeNow !== (mine ? mine.offset : 0) + lineBytes) {
        cache = null;
        return;
      }
      const index = cache.records.length;
      cache.records.push(record);
      if (mine) {
        mine.offset = sizeNow;
        mine.mtimeMs = st.mtimeMs;
        mine.count += 1;
      } else if (cache.shardNames !== null) {
        cache.cursors.push({ file: target, offset: sizeNow, mtimeMs: st.mtimeMs, index, count: 1 });
        cache.shardNames = cache.shardNames ? `${cache.shardNames}|${target}` : target;
      } else {
        // 名单字段不全（正常走不到这条），从实重读
        cache = null;
      }
    },
    async readAll() {
      if (cache) {
        const decision = await cacheOk(cache);
        if (decision.ok) {
          if (decision.mode === 'fresh') {
            emit(0, true, 0, 0);
            return [...cache.records];
          }
          const applied = await applyDelta(cache, decision);
          if (applied) {
            emit(applied.bytes, false, applied.parsedLines, applied.bytes);
            return [...cache.records];
          }
          // 新尾读失败：掉到下面整本重读，绝不拿半截结果答
        }
      }
      const loaded = await loadAll();
      if (gate) {
        // 建缓存只要求「此刻持着租约」，不把 token/epoch 记进缓存（0361）：
        // 有效性由后面 cacheOk 的字节证据说话，换下一把租约也能接着用。
        cache = gate.held()
          ? { records: loaded.records, shardNames: loaded.shardNames, cursors: loaded.cursors }
          : null;
      }
      // 老账本在前、分片按日期接在后面，不排序：单文件时代读出来的就是写入顺序，
      // 这里悄悄改成别的顺序等于动语义。loadAll 守的就是这个口径。
      emit(loaded.bytes, false, loaded.parsedLines, 0);
      return [...loaded.records];
    },
    async readRange(from) {
      if (cache) {
        const decision = await cacheOk(cache);
        // 只有一字未变才用整本缓存筛；有新尾时走老路，不拿部分结果建游标
        if (decision.ok && decision.mode === 'fresh') {
          emit(0, true, 0, 0);
          return cache.records.filter((r) => r.at >= from);
        }
      }
      let bytes = 0;
      let parsedLines = 0;
      // 同 loadAll：并发发出去、按原顺序装配。这里已经按日期剪过一刀，一般只有个位数文件，
      // 但窗口给得很宽（比如「今年整年」）时也是几十上百个，别在这儿退化成串行
      const files = shards ? [path, ...(await shardFiles(localDateKey(from, zone)))] : [path];
      const parsed = await mapPool(files, (file) => parseLines(file));
      const merged: JournalRecord[] = [];
      for (const p of parsed) {
        bytes += p.bytes;
        parsedLines += p.records.length;
        for (const r of p.records) merged.push(r);
      }
      // 命中不了就照老路读，不拿 readRange 的部分结果建缓存——分片模式它只覆盖了 from 那天起的文件，
      // 拿它当整本会让后面的 readAll 漏掉老记录。
      emit(bytes, false, parsedLines, 0);
      return merged.filter((r) => r.at >= from);
    },
  };
}

export function memoryJournal(initial: JournalRecord[] = []): Journal {
  const records = [...initial];
  return {
    async append(record) {
      records.push(record);
    },
    async readAll() {
      return [...records];
    },
    async readRange(from) {
      return records.filter((r) => r.at >= from);
    },
  };
}
