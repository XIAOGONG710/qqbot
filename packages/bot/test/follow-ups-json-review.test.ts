// 待跟进抽取的 JSON 后若跟了带 } 的说明文字，不能让整轮抽取作废。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseExtraction } from '../src/proactive/follow-ups.ts';

test('配对括号取抽取 JSON：尾部说明里的 }、字符串里的 } 都不影响', () => {
    const raw = '{"add":[{"what":"问他论文交了没","date":"2026-12-01","time":"morning"}],"resolved":[]}';
    assert.equal(parseExtraction(raw).add[0]?.what, '问他论文交了没');

    const tailed = parseExtraction(raw + '\n就这些}');
    assert.equal(tailed.add[0]?.what, '问他论文交了没');

    const inStr = parseExtraction('{"add":[{"what":"他说了}那句","date":"2026-12-01"}],"resolved":[]}');
    assert.equal(inStr.add[0]?.what, '他说了}那句');

    assert.throws(() => parseExtraction('{"add":['), /没有 JSON/);
    assert.throws(() => parseExtraction('模型没给 JSON'), /没有 JSON/);
});
