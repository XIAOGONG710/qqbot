// 承诺抽取的 JSON 后若跟了带 } 的说明文字，不能让本该记下的承诺整轮丢掉。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePromises } from '../src/life/promises.ts';

test('配对括号取承诺 JSON：尾部说明里的 }、字符串里的 } 都不影响', () => {
    const raw = '{"add":[{"what":"明天帮他看论文","date":"2026-12-01"}],"waiting":[]}';
    assert.equal(parsePromises(raw).add[0]?.what, '明天帮他看论文');

    const tailed = parsePromises(raw + '\n就这些}');
    assert.equal(tailed.add[0]?.what, '明天帮他看论文');

    const inStr = parsePromises('{"add":[{"what":"他说了}这个","date":"2026-12-01"}],"waiting":[]}');
    assert.equal(inStr.add[0]?.what, '他说了}这个');

    assert.throws(() => parsePromises('{"add":['), /没有 JSON/);
    assert.throws(() => parsePromises('模型没给 JSON'), /没有 JSON/);
});
