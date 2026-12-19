import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLocalSqlRows } from '../scripts/local-sql-json.ts';

test('local SQL JSON preserves scalar values in CLI row arrays', () => {
  assert.deepEqual(parseLocalSqlRows('[{"waiting":false,"total":1}]\n'), [{ waiting: false, total: 1 }]);
  assert.deepEqual(parseLocalSqlRows('[]\n'), []);
});

test('local SQL JSON rejects command tags, tables and incompatible JSON shapes', () => {
  for (const output of ['DO\n', '┌─────┐\n', '{"rows":[]}', '[null]', '[[1]]']) {
    assert.throws(() => parseLocalSqlRows(output));
  }
});
