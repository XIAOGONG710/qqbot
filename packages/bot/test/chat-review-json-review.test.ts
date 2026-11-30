// 晚上自我回顾的分类 JSON 后若跟了带 } 的说明文字，不能让整晚回顾静默作废。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReviewDecision } from '../src/language/chat-review.ts';

test('配对括号取回顾 JSON：尾部说明里的 }、字符串里的 } 都不影响', () => {
    const raw = '{"add":[{"text":"他今天问起那件事，我当时没接住。"}],"retire":[]}';
    const clean = parseReviewDecision(raw);
    assert.equal(clean?.add[0]?.text, '他今天问起那件事，我当时没接住。');

    const tailed = parseReviewDecision(raw + '\n就这样}');
    assert.equal(tailed?.add[0]?.text, '他今天问起那件事，我当时没接住。');

    const inStr = parseReviewDecision('{"add":[{"text":"他说了}这个，我没接。"}],"retire":[]}');
    assert.equal(inStr?.add[0]?.text, '他说了}这个，我没接。');

    assert.equal(parseReviewDecision('{"add":['), undefined);
    assert.equal(parseReviewDecision('模型没给 JSON'), undefined);
});
