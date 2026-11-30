// 「想事情」整理结果的 JSON 后若跟了带 } 的说明文字，不能让整晚整理静默作废。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseQuestionsDecision } from '../src/life/open-questions.ts';

test('配对括号取整理 JSON：尾部说明里的 }、字符串里的 } 都不影响', () => {
    const raw = '{"thoughts":[{"id":"q1","text":"他今天是不是不高兴"}],"drop":[]}';
    assert.equal(parseQuestionsDecision(raw)?.thoughts[0]?.text, '他今天是不是不高兴');

    const tailed = parseQuestionsDecision(raw + '\n就这些}');
    assert.equal(tailed?.thoughts[0]?.text, '他今天是不是不高兴');

    const inStr = parseQuestionsDecision('{"thoughts":[{"id":"q1","text":"他说了}那句"}],"drop":[]}');
    assert.equal(inStr?.thoughts[0]?.text, '他说了}那句');

    assert.equal(parseQuestionsDecision('{"thoughts":['), undefined);
    assert.equal(parseQuestionsDecision('没给 JSON'), undefined);
});
