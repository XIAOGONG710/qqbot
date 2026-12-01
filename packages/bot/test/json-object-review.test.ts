// 模型在 JSON 后面补一句带 } 的说明时，不能整份当没做。
//
// 这一批是「晚间的想法」几个整理任务：感受（feeling-review）、日记发现（diary-insights）、
// 读书感想（reading-takes）、我现在的样子（self-portrait）、自己想做的事（self-pursuits）。
// 它们以前都用 text.lastIndexOf('}') 收尾，尾部说明里的 } 一出现就整轮作废。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jsonObjectEnd } from '../src/language/json-object.ts';
import { parseReviewDecision } from '../src/emotion/feeling-review.ts';
import { parseInsightsDecision } from '../src/life/diary-insights.ts';
import { parseTakesDecision } from '../src/life/reading-takes.ts';
import { parsePortraitDecision } from '../src/life/self-portrait.ts';
import { parseDecision } from '../src/life/self-pursuits.ts';

const TAIL = '\n就这些，格式是 {"add":[...]} 这种}';

test('jsonObjectEnd：配对括号、嵌套、字符串里的括号、未闭合', () => {
    const flat = '{"a":1}';
    assert.equal(jsonObjectEnd(flat, 0), flat.length - 1);

    const nested = '{"a":{"b":[1,2]},"c":3}';
    assert.equal(jsonObjectEnd(nested, 0), nested.length - 1);

    const braced = '{"a":"他说了}那句"}';
    assert.equal(jsonObjectEnd(braced, 0), braced.length - 1);

    const escaped = '{"a":"引号 \\" 后面还有一个 }"}';
    assert.equal(jsonObjectEnd(escaped, 0), escaped.length - 1);

    assert.equal(jsonObjectEnd('{"a":1', 0), -1);
    assert.equal(jsonObjectEnd('', 0), -1);
    assert.equal(jsonObjectEnd('{}', -1), -1);
});

test('感受整理：尾部说明里的 } 不影响', () => {
    const raw = '{"add":[{"kind":"委屈","strength":3,"cause":"他说了那句"}],"retire":[]}';
    assert.equal(parseReviewDecision(raw)?.add[0]?.cause, '他说了那句');

    const tailed = parseReviewDecision(raw + TAIL);
    assert.equal(tailed?.add[0]?.cause, '他说了那句');

    assert.equal(parseReviewDecision('{"add":['), undefined);
    assert.equal(parseReviewDecision('没给 JSON'), undefined);
});

test('日记发现：尾部说明里的 } 不影响', () => {
    const raw = '{"add":[{"text":"他一累就不说话","dates":["2026-11-30"]}],"retire":[]}';
    assert.equal(parseInsightsDecision(raw)?.add[0]?.text, '他一累就不说话');

    const tailed = parseInsightsDecision(raw + TAIL);
    assert.equal(tailed?.add[0]?.text, '他一累就不说话');

    assert.equal(parseInsightsDecision('{"add":['), undefined);
});

test('读书感想：尾部说明里的 } 不影响', () => {
    const raw = '{"takes":[{"key":"ch1","text":"这段我很有感觉"}]}';
    assert.equal(parseTakesDecision(raw)?.takes[0]?.text, '这段我很有感觉');

    const tailed = parseTakesDecision(raw + TAIL);
    assert.equal(tailed?.takes[0]?.text, '这段我很有感觉');

    assert.equal(parseTakesDecision('{"takes":['), undefined);
});

test('我现在的样子：尾部说明里的 } 不影响', () => {
    const raw = '{"text":"最近话少了点","why":"他忙"}';
    const plain = parsePortraitDecision(raw);
    if (!plain || plain.keep !== false) throw new Error('应该解析出一份新的样子');
    assert.equal(plain.text, '最近话少了点');

    const tailed = parsePortraitDecision(raw + TAIL);
    if (!tailed || tailed.keep !== false) throw new Error('尾部有说明时也应该解析出来');
    assert.equal(tailed.text, '最近话少了点');

    assert.equal(parsePortraitDecision('{"text":'), undefined);
});

test('自己想做的事：尾部说明里的 } 不影响', () => {
    const raw = '{"drop":["p1"],"pause":[],"resume":[],"done":[]}';
    assert.deepEqual(parseDecision(raw)?.drop.map(item => item.id), ['p1']);

    const tailed = parseDecision(raw + TAIL);
    assert.deepEqual(tailed?.drop.map(item => item.id), ['p1']);

    assert.equal(parseDecision('{"drop":['), undefined);
});
