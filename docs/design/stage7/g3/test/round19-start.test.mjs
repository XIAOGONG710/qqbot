import test from 'node:test';
import assert from 'node:assert/strict';
import { readerOptions, startParams } from '../demo/round19/reader.mjs';

test('R19 隔离启动请求不携带本地目录、继承配置或其他工具，必须显式禁用环境', () => {
  const local = readerOptions('private-directory', '合成小展');
  const actual = startParams(local);
  assert.equal(actual.ephemeral, true);
  assert.equal(actual.isolatedDynamicTools, true);
  assert.deepEqual(actual.environments, []);
  assert.ok(actual.baseInstructions && actual.developerInstructions);
  assert.equal(actual.dynamicTools.length, 1);
  assert.deepEqual(Object.keys(actual).sort(), [
    'baseInstructions', 'developerInstructions', 'dynamicTools', 'environments', 'ephemeral', 'isolatedDynamicTools',
  ]);
  assert.throws(() => startParams({ ...local, dynamicTools: [...local.dynamicTools, { name: 'edit' }] }));
});
