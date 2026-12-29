import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localSqlJsonArguments, parseLocalSqlRows } from './local-sql-json.ts';

const directory = process.argv[2];
const owner = process.env.PHASE2_RESIDENT_A_ID;
assert.ok(process.env.GITHUB_ACTIONS === 'true' && directory, 'Use the disposable Android CI fixtures');
const [photoOwner, operation, media, ...extra] = readFileSync(join(directory, 'photo-directory'), 'utf8').split('/');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
assert.ok(owner && photoOwner === owner && extra.length === 0 &&
  [owner, operation, media].every(id => uuid.test(id)), 'Invalid synthetic owner, operation or media ID');

const sql = join(directory, 'receipt.sql');
writeFileSync(sql, `select
  (select count(*)::int from public.reports where title = 'CI held photo report') as total,
  (select count(*)::int from public.reports where title = 'CI held photo report'
    and id = '${operation}' and reporter_id = '${owner}') as original,
  (select count(*)::int from public.report_media m
    join storage.objects o on o.bucket_id = 'report-media' and o.name = m.storage_path
    where m.report_id = '${operation}' and m.type = 'photo'
      and m.id = '${media}' and m.storage_path = '${owner}/${operation}/${media}/original.jpg') as photo;`,
{ flag: 'wx', mode: 0o600 });

let result: Record<string, unknown>[];
try {
  const output = execFileSync(process.execPath,
    ['node_modules/supabase/dist/supabase.js', ...localSqlJsonArguments, '--file', sql],
    { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  result = parseLocalSqlRows(output);
} catch {
  throw new Error('Could not verify the receipt in disposable Supabase.');
}
assert.ok(result.length === 1 && result[0].total === 1 && result[0].original === 1 && result[0].photo === 1,
  'Expected one report and stored photo for Resident A under the original operation ID.');
console.log('Verified one server report and photo under the original Resident A operation ID.');
