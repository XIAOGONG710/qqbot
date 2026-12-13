// Shared primitives for the AI identity continuity reference implementation.
// No dependencies beyond node:crypto. Deterministic by construction.

import crypto from 'node:crypto';

/** Canonical JSON: recursively sorted keys, no insignificant whitespace. Every hash goes through this. */
export function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

export function sha256(s) { return 'sha256:' + crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }
export function sha1(s) { return crypto.createHash('sha1').update(s, 'utf8').digest('hex'); }

/** Content-derived claim id (§8.3). Same key + same first evidence ⇒ same id ⇒ idempotent re-extraction. */
export function claimId(key, firstEventId) {
  return 'cl_' + sha1(canonical(key) + '|' + firstEventId).slice(0, 6);
}

export function keyStr(k) { return `${k.subject}|${k.predicate}|${k.object}`; }

const CJK = /[㐀-鿿　-〿＀-￯]/g;

/**
 * Rough token estimate. CJK ≈ 1.6 chars/token, ASCII ≈ 1.3 tokens/word, +4 per rendered block
 * for the id/label overhead. MUST be calibrated once against the real tokenizer of the target
 * model and the deviation factor recorded — budget arithmetic is only as good as this.
 */
export function estTokens(s) {
  const str = String(s ?? '');
  const cjk = (str.match(CJK) || []).length;
  const ascii = (str.replace(CJK, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
  return Math.ceil(cjk / 1.6 + ascii * 1.3) + 4;
}

/** CJK character bigrams. Cheap, dependency-free recall; precision comes from the entity index. */
export function bigrams(s) {
  const runs = String(s ?? '').replace(/[^㐀-鿿]/g, ' ').split(/\s+/).filter(Boolean);
  const out = [];
  for (const r of runs) for (let i = 0; i < r.length - 1; i++) out.push(r.slice(i, i + 2));
  return out;
}

export function daysBetween(a, b) {
  return (new Date(b).getTime() - new Date(a).getTime()) / 86400000;
}

export function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

/**
 * 派生记录的缓存键。覆盖四样东西：源 id 集合、**每个源当时的内容**、生产者、prompt 版本。
 *
 * 把内容算进去是关键。只哈希 id 的话，上游事件文本一旦被修订（用户纠错、跨客户端同步
 * 冲突解决、媒体转写重跑），所有依赖它的摘要会静默继续用旧内容，而且没有任何信号。
 * 加上内容哈希后，改一个字就让派生记录的 source_set_hash 对不上，audit 立刻报
 * stale_derivation —— 这就是「可增量更新」的失效判定，不需要时间戳比对，也不需要
 * 全量重跑：只有哈希变了的源，其下游才需要重抽。
 *
 * 生成器和参考实现必须共用这一个函数，否则两边算法一漂移，审计就只会产出噪音。
 */
export function sourceSetHash(sourceIds, textOf, producer, promptVersion) {
  const digest = canonical([...sourceIds].sort().map(id => [id, sha256(String(textOf(id) ?? ''))]));
  return sha256(digest + '|' + producer + '|' + promptVersion);
}

/**
 * 出现在 text 里、但一个字符都不在 srcText 里出现的 CJK 字。
 *
 * 仅作 info 级漂移指标，**不能**当违规判据：合法的叙述性改写（「中途」「顺口」「重讲」）
 * 同样会引入源文本没有的字，和「后来我们还吃了火锅」这种注入新事实在字符层面无法区分。
 * 它的用途是看趋势——某个 producer/prompt 版本的 novel_chars 持续抬高，说明它开始自由
 * 发挥了，该去抽查；单条记录的数值高不代表这条就是错的。
 */
export function novelChars(text, srcText) {
  const src = new Set(String(srcText ?? ''));
  const chars = String(text ?? '').match(/[㐀-鿿]/g) ?? [];
  return [...new Set(chars)].filter(c => !src.has(c));
}
