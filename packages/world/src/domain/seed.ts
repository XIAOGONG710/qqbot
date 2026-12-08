/**
 * 确定性随机：同一个种子的字符串永远给出同一串数。
 * 世界的随机事件靠它复现，测试才敢断言。
 */

export function hashSeed(...parts: Array<string | number>): number {
  const input = parts.join('|');
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32 */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pickOne<T>(r: () => number, items: readonly T[]): T | undefined {
  if (items.length === 0) return undefined;
  return items[Math.floor(r() * items.length)];
}

export function minuteIn(r: () => number, fromHHMM: string, toHHMM: string): string {
  const toMin = (s: string): number => {
    const [h = '0', m = '0'] = s.split(':');
    return Number(h) * 60 + Number(m);
  };
  const lo = toMin(fromHHMM);
  const hi = toMin(toHHMM);
  const span = Math.max(1, hi - lo);
  const total = lo + Math.floor(r() * span);
  const hh = Math.floor(total / 60);
  const mm = total % 60;
  return `${hh < 10 ? '0' : ''}${hh}:${mm < 10 ? '0' : ''}${mm}`;
}
