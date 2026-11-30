// 「她对他的猜」整理结果的 JSON 后若跟了带 } 的说明文字，不能让整批整理静默作废。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGuessDecision } from '../src/life/her-guesses.ts';

test('配对括号取整理 JSON：尾部说明里的 }、字符串里的 } 都不影响', () => {
    const raw = '{"new":[{"from":"他","text":"他大概在忙吧","kind":"thought"}],"settled":[],"drop":[]}';
    assert.equal(parseGuessDecision(raw)?.added[0]?.text, '他大概在忙吧');

    const tailed = parseGuessDecision(raw + '\n就这些}');
    assert.equal(tailed?.added[0]?.text, '他大概在忙吧');

    const inStr = parseGuessDecision('{"new":[{"from":"他","text":"他说了}那句"}],"settled":[],"drop":[]}');
    assert.equal(inStr?.added[0]?.text, '他说了}那句');

    assert.equal(parseGuessDecision('{"new":['), undefined);
    assert.equal(parseGuessDecision('没给 JSON'), undefined);
});
