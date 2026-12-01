/**
 * 从模型回复里取 JSON 对象时，找结尾的那一步。
 *
 * 为什么不能用 `text.lastIndexOf('}')`：模型经常在 JSON 后面补一句说明，
 * 说明里带一个 `}`（比如「格式是 {"kind":"x"} 这种」），`lastIndexOf` 会把它
 * 当成收尾，`JSON.parse` 整段作废——承诺、待跟进、那晚的自我回顾就整份丢了。
 * 所以要从第一个 `{` 起按配对括号数下去，并且跳过字符串内的括号与转义引号。
 */

/**
 * 从 `start` 位置（应当指向一个 `{`）起，按配对括号找 JSON 对象的结尾下标。
 * 字符串字面量里的 `{}` 与 `\"` 不参与计数。找不到配对返回 -1。
 *
 * 调用方自己决定「找不到」是返回 undefined 还是抛错——各处错误文案不同，
 * 不在这里统一。
 */
export function jsonObjectEnd(text: string, start: number): number {
    if (start < 0 || start >= text.length) return -1;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') { if (--depth === 0) return i; }
    }
    return -1;
}
