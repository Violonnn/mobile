import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { localSqlJsonArguments } from './local-sql-json.ts';

const environmentFile = process.env.GITHUB_ENV;
assert.ok(process.env.GITHUB_ACTIONS === 'true' && environmentFile,
  'Use the disposable Android CI job to provision fixtures');

function supabaseCommand(args: string[]): string {
  try {
    return execFileSync(process.execPath, ['node_modules/supabase/dist/supabase.js', ...args], {
      encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (args[0] === 'db' && error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
      // Supabase may include the query or connection parameters on other lines.
      const sqlState = /\bSQLSTATE ([A-Z0-9]{5})\b/.exec(error.stderr)?.[1];
      if (sqlState) throw new Error(`Disposable fixture SQL failed with SQLSTATE ${sqlState}`);
    }
    throw new Error('Disposable Supabase fixture setup failed');
  }
}

const output = supabaseCommand(['status', '--output', 'json']);
const config: Record<string, unknown> = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1));
const apiUrl = config.API_URL ?? config.api_url;
const serviceKey = config.SERVICE_ROLE_KEY ?? config.service_role_key;
const anonKey = config.ANON_KEY ?? config.anon_key;
assert.ok(apiUrl === 'http://127.0.0.1:54321', 'Use the disposable loopback API');
assert.ok(typeof serviceKey === 'string' && typeof anonKey === 'string', 'Missing disposable API keys');
const admin = createClient(apiUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const residents = [
  { id: randomUUID(), digits: '9170000051', name: 'Fixture Alpha' },
  { id: randomUUID(), digits: '9170000052', name: 'Fixture Beta' },
];
const pin = '654321';
for (const resident of residents) {
  const { data, error } = await admin.auth.admin.createUser({
    id: resident.id, email: `${resident.id}@example.test`, email_confirm: true, password: randomUUID(),
  });
  assert.ok(!error && data.user?.id === resident.id, 'Synthetic Auth user creation failed');
}

const barangayId = randomUUID();
const reportId = randomUUID();
const mediaId = randomUUID();
const mediaDirectory = `${residents[0].id}/${reportId}/${mediaId}`;
const photo = readFileSync(new URL('../tests/fixtures/public-photo.jpg', import.meta.url));
for (const file of ['original.jpg', 'display.jpg', 'thumbnail.jpg']) {
  const { error } = await admin.storage.from('report-media').upload(`${mediaDirectory}/${file}`, photo, {
    contentType: 'image/jpeg',
  });
  assert.ok(!error, 'Synthetic photo upload failed');
}

const fixtureSql = `do $fixture$ begin
  insert into public.barangays(id, name, centroid) values ('${barangayId}', 'CI Device Barangay',
    extensions.st_setsrid(extensions.st_makepoint(123.8,10.25),4326)::extensions.geography);
  ${residents.map(({ id, digits, name }) => `
    insert into public.app_profiles(id, role, first_name, last_name, barangay_id, status)
      values ('${id}', 'resident', '${name}', 'Resident', '${barangayId}', 'active')
      on conflict (id) do update set first_name = excluded.first_name, last_name = excluded.last_name,
        barangay_id = excluded.barangay_id, role = excluded.role, status = excluded.status;
    insert into public.profiles(id, phone, first_name, last_name, birth_year, birth_month, barangay, pin_hash)
      values ('${id}', '+63${digits}', '${name}', 'Resident', '1990', 1, 'CI Device Barangay',
        extensions.crypt('${pin}', extensions.gen_salt('bf', 4)));`).join('\n')}
  insert into public.reports(id, reporter_id, title, description, barangay_id, location, incident_type)
    values ('${reportId}', '${residents[0].id}', 'Alpha private evidence', 'Synthetic device fixture', '${barangayId}',
      extensions.st_setsrid(extensions.st_makepoint(123.8,10.25),4326)::extensions.geography, 'flood');
  insert into public.report_media(id, report_id, type, storage_path, display_storage_path, thumbnail_storage_path, position)
    values ('${mediaId}', '${reportId}', 'photo', '${mediaDirectory}/original.jpg',
      '${mediaDirectory}/display.jpg', '${mediaDirectory}/thumbnail.jpg', 0);
  update public.report_publication_preferences set allow_exact_location = true where report_id = '${reportId}';
  -- Both inboxes carry the same pointer. The second simulates a stale reference
  -- with no private report fields copied into the notification.
  insert into public.notifications(user_id, type, title, body, related_entity_type, related_entity_id, is_read)
    values ${residents.map(({ id }) => `('${id}', 'report_verified', 'Synthetic report update',
      'Open the report map.', 'report', '${reportId}', true)`).join(',\n')};
end; $fixture$;`;

const directory = mkdtempSync(join(tmpdir(), 'phase2-fixtures-'));
try {
  const file = join(directory, 'fixtures.sql');
  writeFileSync(file, fixtureSql, { mode: 0o600 });
  supabaseCommand([...localSqlJsonArguments, '--file', file]);
} finally {
  rmSync(join(directory, 'fixtures.sql'), { force: true });
  rmdirSync(directory);
}

// Only the disposable public key goes into the client, never the service key.
for (const value of [anonKey, pin, ...residents.map(({ digits }) => digits)]) {
  process.stdout.write(`::add-mask::${value}\n`);
}
appendFileSync(environmentFile, [
  `EXPO_PUBLIC_SUPABASE_URL=${apiUrl}`,
  `EXPO_PUBLIC_SUPABASE_ANON_KEY=${anonKey}`,
  `PHASE2_PHONE_A=${residents[0].digits}`,
  `PHASE2_PHONE_B=${residents[1].digits}`,
  `PHASE2_RESIDENT_A_ID=${residents[0].id}`,
  `PHASE2_TEST_PIN=${pin}`,
  '',
].join('\n'));
