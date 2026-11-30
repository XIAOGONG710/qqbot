// 口头习惯整理结果的 JSON 后若跟了带 } 的说明文字，不能让整批整理静默作废。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseNotesDecision } from '../src/language/speech-notes.ts';

test('配对括号取整理 JSON：尾部说明里的 }、字符串里的 } 都不影响', () => {
    const raw = '{"add":["他问起来就说还行"],"retire":[{"id":"old-1","why":"不用了"}]}';
    assert.deepEqual(parseNotesDecision(raw)?.add, ['他问起来就说还行']);

    const tailed = parseNotesDecision(raw + '\n就这些}');
    assert.deepEqual(tailed?.add, ['他问起来就说还行']);
    assert.equal(tailed?.retire[0]?.id, 'old-1');

    const inStr = parseNotesDecision('{"add":["他说了}就走"],"retire":[]}');
    assert.deepEqual(inStr?.add, ['他说了}就走']);

    assert.equal(parseNotesDecision('{"add":['), undefined);
    assert.equal(parseNotesDecision('没给 JSON'), undefined);
});
