/**
 * 从第一个 { 起按配对括号找 JSON 的结尾下标；找不到返回 -1。
 *
 * 不能用 lastIndexOf('}')：模型经常在 JSON 后面补一句说明，说明里带 }，
 * lastIndexOf 会抓到那一句里的括号，整段解析作废（这一天的日程 / 穿搭 / 修订一起丢）。
 * 字符串字面量里的括号与转义引号不计数。
 */
export function jsonObjectEnd(text, start) {
  const s = String(text ?? '')
  if (start < 0 || start >= s.length) return -1
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') depth++
    else if (ch === '}') { if (--depth === 0) return i }
  }
  return -1
}
