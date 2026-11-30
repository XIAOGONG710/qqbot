// 语义路由的分类 JSON 后若跟了带 } 的说明文字，不能让整轮路由静默失效。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWeight, wantsDepth } from '../src/language/turn-weight.ts';

test('配对括号取分类 JSON：尾部说明里的 } 不影响；字符串里的括号也不影响', () => {
    assert.deepEqual(parseWeight('{"kind":"heavy"}\n说明：爷爷认不得他，要陪着}'), { kind: 'heavy' });
    assert.equal(wantsDepth(parseWeight('好的：{"kind":"about-her","why":"在问她自己"}\n就这些}')), true);
    assert.deepEqual(parseWeight('{"kind":"opinion","why":"括号}不算收尾"}'), { kind: 'opinion', why: '括号}不算收尾' });

    // 反例：没有配对收尾 / 没有 JSON 仍当没分类出来
    assert.equal(parseWeight('{"kind":"heavy"'), undefined);
    assert.equal(parseWeight('模型只回了一句解释'), undefined);
});
