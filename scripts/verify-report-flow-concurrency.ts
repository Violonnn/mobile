import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { localSqlJsonArguments, parseLocalSqlRows } from './local-sql-json.ts';

const executeFile = promisify(execFile);
const projectRoot = path.resolve(import.meta.dirname, '..');
const cliPath = path.join(projectRoot, 'node_modules', 'supabase', 'dist', 'supabase.js');
const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'disasterlink-review-'));
const firstActor = randomUUID();
const secondActor = randomUUID();
const attemptId = randomUUID();
const officerId = randomUUID();
const barangayId = randomUUID();
const reportId = randomUUID();
const firstApplication = `flow_first_${reportId}`;
const secondApplication = `flow_second_${reportId}`;
const attemptPhone = `pin-concurrency-${reportId}`;
const pinUserId = randomUUID();
const registeredPhone = `pin-registered-${pinUserId}`;
const workerResults: Promise<string>[] = [];

// The installed CLI supplies local database connectivity. No credentials or
// hosted-project connection are used, and SQL arguments never pass through a shell.
async function runLocalSql(sql: string): Promise<string> {
  const sqlPath = path.join(temporaryDirectory, `${randomUUID()}.sql`);
  await writeFile(sqlPath, sql, 'utf8');
  try {
    const result = await executeFile(process.execPath, [cliPath, ...localSqlJsonArguments, '--file', sqlPath], {
      cwd: projectRoot,
      timeout: 45_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return result.stdout;
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string };
    throw new Error(`${failure.message}\n${failure.stdout ?? ''}\n${failure.stderr ?? ''}`);
  }
}

async function readRows(sql: string): Promise<Record<string, unknown>[]> {
  return parseLocalSqlRows(await runLocalSql(sql));
}

async function waitForDatabaseState(applications: string[], waitEvent: string): Promise<void> {
  const applicationNames = applications.map((application) => `'${application}'`).join(', ');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const rows = await readRows(`select count(*) = ${applications.length} as waiting from pg_stat_activity
      where application_name in (${applicationNames}) and ${waitEvent};`);
    if (rows[0]?.waiting === true) return;
  }
  throw new Error(`Database sessions did not reach their expected wait state: ${applications.join(', ')}`);
}

async function raceOperations(first: string, contenders: string[]): Promise<void> {
  function start(operation: string, application: string, holdLock = false): Promise<Error | null> {
    const worker = runLocalSql(`do $race$ begin
      perform set_config('application_name', '${application}', true);
      ${operation}
      ${holdLock ? 'perform pg_sleep(15);' : ''}
    end; $race$;`);
    workerResults.push(worker);
    return worker.then(() => null, (error: Error) => error);
  }

  const firstApplication = `phase2_first_${reportId}`;
  const firstOutcome = start(first, firstApplication, true);
  await waitForDatabaseState([firstApplication], "wait_event = 'PgSleep'");
  const applications = contenders.map((_, index) => `phase2_wait_${index}_${reportId}`);
  const outcomes = contenders.map((operation, index) => start(operation, applications[index]));
  await waitForDatabaseState(applications, "wait_event_type = 'Lock'");
  for (const outcome of await Promise.all([firstOutcome, ...outcomes])) {
    assert.equal(outcome, null, 'each concurrent operation must have its expected result');
  }
}

function expectPinResult(expression: string, expected: string): string {
  return `if ${expression} is distinct from ${expected} then
    raise exception 'Unexpected PIN operation result';
  end if;`;
}

try {
  await runLocalSql(`do $setup$ begin
    insert into auth.users(id, aud, role, email, raw_app_meta_data, raw_user_meta_data)
      values ('${officerId}', 'authenticated', 'authenticated', '${officerId}@example.test',
        '{"provider":"email","providers":["email"]}', '{}');
    insert into public.barangays(id, name) values ('${barangayId}', 'Concurrency ${barangayId}');
    insert into public.app_profiles(id, role, first_name, last_name, barangay_id, status)
      values ('${officerId}', 'officer', 'Concurrency', 'Reviewer', '${barangayId}', 'active');
    insert into public.reports(id, reporter_id, title, description, barangay_id, location, intake_channel)
      values ('${reportId}', '${officerId}', '', 'Concurrent review fixture', '${barangayId}',
        extensions.st_setsrid(extensions.st_makepoint(123.8, 10.25), 4326)::extensions.geography, 'hotline_call');
    perform set_config('request.jwt.claim.sub', '${officerId}', true);
    perform public.claim_report_review('${reportId}');
  end; $setup$;`);

  await runLocalSql(`do $setup$ begin
    insert into auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data)
      select id,'authenticated','authenticated',id::text || '@example.test','{}','{}'
      from unnest(array['${firstActor}'::uuid,'${secondActor}'::uuid]) as t(id);
    insert into public.app_profiles(id,role,first_name,last_name,barangay_id,status)
      values ('${firstActor}','officer','First','Actor','${barangayId}','active'),
             ('${secondActor}','officer','Second','Actor','${barangayId}','active');
    update public.app_profiles set barangay_id=null where id='${officerId}';
  end; $setup$;`);
  const takeover = (actor: string) => `perform set_config('request.jwt.claim.sub','${actor}',true);
    perform public.take_over_current_review('${reportId}','${officerId}');`;
  await raceOperations(takeover(firstActor), [`begin
    ${takeover(secondActor)}
    raise exception 'second takeover unexpectedly succeeded';
    exception when serialization_failure then null;
  end;`]);
  const transfers = await readRows(`select count(*)::int as total from public.report_status_history
    where report_id='${reportId}' and detail->>'reason'='previous_reviewer_ineligible'
      and detail->>'claimant'='${firstActor}';`);
  assert.equal(transfers[0]?.total, 1, 'one audited transfer of the expected claim');
  const advance = (finish: boolean) => `public.advance_official_registration('${attemptId}','${attemptId}',
    '{"first":"Fixture","last":"Officer","middle":""}',${finish})`;
  await runLocalSql(`do $bind$ begin
    update public.app_profiles set barangay_id='${barangayId}' where id='${officerId}';
    perform set_config('request.jwt.claim.sub','${officerId}',true);
    perform public.claim_report_review('${reportId}',true);
    insert into public.invites(id,token_hash,role,invited_email,invited_phone)
      values ('${attemptId}','${attemptId}','officer','${attemptId}@example.test','+639170000097');
    insert into public.official_sms_challenges(id,invite_id,phone,otp_hash,verified_at,expires_at)
      values ('${attemptId}','${attemptId}','+639170000097',repeat('c',64),now(),now()+interval '10 minutes');
    perform ${advance(false)};
    insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
      select '${attemptId}','authenticated','authenticated',email,now(),
        jsonb_build_object('registration_binding',binding),'{}'
        from public.official_registration_attempts where proof='${attemptId}';
  end; $bind$;`);
  const activate = `if (${advance(true)}->>'success') is distinct from 'true' then
    raise exception 'registration failed'; end if;`;
  await raceOperations(activate, [activate]);
  const activation = await readRows(`select count(*)::int as total from public.invites i
    join public.app_profiles p on i.used_by=p.id where i.id='${attemptId}' and p.status='active';`);
  assert.equal(activation[0]?.total, 1, 'one active official per consumed invitation');
  console.log('PASS: competing recoveries and activation replay serialize.');

  const firstReview = runLocalSql(`do $first$ begin
    perform set_config('application_name', '${firstApplication}', true);
    perform set_config('request.jwt.claim.sub', '${officerId}', true);
    perform 1 from public.reports where id = '${reportId}' for update;
    perform pg_sleep(15);
    perform public.review_report('${reportId}', 'verify', null, 'Evidence confirms');
  end; $first$;`);
  workerResults.push(firstReview);
  // Attach handlers immediately so an early CLI failure cannot become unhandled.
  const firstOutcome = firstReview.then(() => null, (error: Error) => error);
  await waitForDatabaseState([firstApplication], "wait_event = 'PgSleep'");

  const secondReview = runLocalSql(`do $second$ begin
    perform set_config('application_name', '${secondApplication}', true);
    perform set_config('request.jwt.claim.sub', '${officerId}', true);
    perform public.review_report('${reportId}', 'verify', null, 'Evidence confirms');
  end; $second$;`);
  workerResults.push(secondReview);
  const secondOutcome = secondReview.then(() => null, (error: Error) => error);
  await waitForDatabaseState([secondApplication], "wait_event_type = 'Lock'");
  assert.equal(await firstOutcome, null, 'first concurrent review must succeed');
  const secondError = await secondOutcome;
  assert.ok(secondError, 'second concurrent review must fail after acquiring the lock');
  assert.match(secondError.message, /requires your own review claim/);
  const rows = await readRows(`select count(*)::integer as total from public.incident_cases where source_report_id = '${reportId}';`);
  assert.equal(rows[0]?.total, 1, 'concurrent reviews must create exactly one incident');
  console.log('PASS: second review waits for the row lock, rechecks the outcome, and creates no duplicate incident.');

  const failure = expectPinResult(`public.apply_pin_login_attempt('${attemptPhone}', false, null, null)`, "'applied'");
  await raceOperations(failure, [failure, failure, failure, failure]);
  const attempts = await readRows(`select failed_count, locked_until > clock_timestamp() as locked
    from public.login_attempts where phone = '${attemptPhone}';`);
  assert.equal(attempts[0]?.failed_count, 5, 'concurrent PIN failures must both be counted');
  assert.equal(attempts[0]?.locked, true, 'the fifth failure must establish a lockout');
  console.log('PASS: concurrent PIN failures are counted and the fifth failure establishes a lockout.');

  await runLocalSql(`do $pin_fixture$ begin
    insert into auth.users (id, aud, role, email)
      values ('${pinUserId}', 'authenticated', 'authenticated', '${pinUserId}@example.test');
    insert into public.profiles (id, phone, last_name, first_name, birth_year, birth_month, barangay, pin_hash)
      values ('${pinUserId}', '${registeredPhone}', 'Fixture', 'PIN', '1990', 1,
        (select name from public.barangays where id = '${barangayId}'), 'original-hash');
  end; $pin_fixture$;`);
  async function prepareRecovery() {
    const sessionId = randomUUID();
    await runLocalSql(`do $prepare_recovery$ begin
      insert into auth.sessions(id, user_id, created_at, updated_at)
        values ('${sessionId}', '${pinUserId}', now(), now());
      if public.issue_pin_recovery_grant('${pinUserId}', '${registeredPhone}', '${sessionId}') is distinct from true then
        raise exception 'The synthetic recovery grant could not be prepared';
      end if;
    end; $prepare_recovery$;`);
    return `public.complete_pin_recovery('${pinUserId}', '${registeredPhone}', '${sessionId}', 'reset-hash')`;
  }
  const registeredPinAttempt = (matches: boolean, revision: number) =>
    `public.apply_pin_login_attempt('${registeredPhone}', ${matches}, '${pinUserId}', ${revision})`;
  const firstReset = await prepareRecovery();
  await raceOperations(expectPinResult(registeredPinAttempt(true, 0), "'applied'"), [expectPinResult(firstReset, 'true')]);
  const secondReset = await prepareRecovery();
  await raceOperations(expectPinResult(secondReset, 'true'), [
    expectPinResult(registeredPinAttempt(true, 1), "'stale'"), expectPinResult(secondReset, 'false'),
  ]);
  const revision = await readRows(`select pin_revision from public.profiles where id = '${pinUserId}';`);
  assert.equal(revision[0]?.pin_revision, 2, 'both resets must commit a new revision');
  console.log('PASS: login and PIN reset serialize in both orders, and stale comparisons and concurrent recovery reuse are denied.');

  await runLocalSql(`insert into public.login_attempts (phone, failed_count) values ('${registeredPhone}', 4);`);
  await raceOperations(expectPinResult(registeredPinAttempt(false, 2), "'applied'"), [
    expectPinResult(registeredPinAttempt(true, 2), "'locked'"),
  ]);
  const registeredAttempts = await readRows(`select failed_count, locked_until > clock_timestamp() as locked
    from public.login_attempts where phone = '${registeredPhone}';`);
  assert.equal(registeredAttempts[0]?.failed_count, 5, 'a matching PIN must not clear a lock established first');
  assert.equal(registeredAttempts[0]?.locked, true, 'the registered account lock must remain active');
  console.log('PASS: a matching PIN waiting behind the fifth failure cannot clear the lockout.');

  const stagingFirstPath = `${officerId}/${reportId}/${randomUUID()}/original.jpg`;
  const submissionFirstPath = `${officerId}/${reportId}/${randomUUID()}/original.jpg`;
  const ownerRole = `perform set_config('request.jwt.claim.sub', '${officerId}', true);
    perform set_config('role', 'authenticated', true);`;
  const registerEvidence = (storagePath: string, position: number) =>
    `insert into public.report_media(report_id, type, storage_path, position)
      values ('${reportId}', 'photo', '${storagePath}', ${position});`;
  // Exercise the staging policy's admission check without writing a fake object.
  // Trusted intake must wait until that transaction releases the path lock.
  await raceOperations(`${ownerRole}
    if public.is_submitted_report_evidence('${stagingFirstPath}') then
      raise exception 'An unsubmitted owner path must remain stageable';
    end if;`, [registerEvidence(stagingFirstPath, 0)]);
  await raceOperations(registerEvidence(submissionFirstPath, 1), [`${ownerRole}
    begin
      insert into storage.objects(bucket_id, name) values ('report-media', '${submissionFirstPath}');
      raise exception 'A late upload was admitted for submitted evidence';
    exception when insufficient_privilege then
      if sqlerrm not like '%row-level security%' then raise; end if;
    end;`]);
  const registeredEvidence = await readRows(`select count(*)::integer as total from public.report_media where report_id = '${reportId}';`);
  assert.equal(registeredEvidence[0]?.total, 2, 'Both trusted evidence rows must be preserved');
  console.log('PASS: staging and submission serialize in both orders, and a late Storage insert is denied.');
} finally {
  await Promise.allSettled(workerResults);
  try {
    // Delete only the random fixture identities created by this invocation.
    await runLocalSql(`do $cleanup$ begin
      perform set_config('disasterlink.report_transition', '1', true);
      perform set_config('disasterlink.suppress_flow_notifications', '1', true);
      delete from public.login_attempts where phone in ('${attemptPhone}', '${registeredPhone}');
      delete from public.profiles where id = '${pinUserId}';
      delete from public.app_profiles where id = '${pinUserId}';
      delete from auth.users where id = '${pinUserId}';
      delete from public.notifications where user_id = '${officerId}' or related_entity_id = '${reportId}';
      delete from public.incident_events where incident_case_id in (select id from public.incident_cases where source_report_id = '${reportId}');
      update public.reports set incident_case_id = null where id = '${reportId}';
      delete from public.incident_cases where source_report_id = '${reportId}';
      delete from public.reports where id = '${reportId}';
      delete from public.invites where id = '${attemptId}';
      delete from public.app_profiles where id in ('${officerId}','${firstActor}','${secondActor}','${attemptId}');
      delete from auth.users where id in ('${firstActor}','${secondActor}','${attemptId}');
      delete from auth.users where id = '${officerId}';
      delete from public.barangays where id = '${barangayId}';
    end; $cleanup$;`);
  } finally {
    const resolvedDirectory = path.resolve(temporaryDirectory);
    const temporaryRoot = `${path.resolve(tmpdir())}${path.sep}`;
    assert.ok(resolvedDirectory.startsWith(temporaryRoot), 'cleanup must remain inside the temporary directory');
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
