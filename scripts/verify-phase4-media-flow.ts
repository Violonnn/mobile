import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createClient } from '@supabase/supabase-js';
import { sanitizePublicJpeg } from '../supabase/functions/_shared/public-jpeg.ts';
import { localSqlJsonArguments, parseLocalSqlRows } from './local-sql-json.ts';

const executeFile = promisify(execFile);
const projectRoot = path.resolve(import.meta.dirname, '..');
const cliPath = path.join(projectRoot, 'node_modules/supabase/dist/supabase.js');
const sqlFiles: string[] = [];
const inviteId = randomUUID();
const ownerId = randomUUID();
const readerId = randomUUID();
const officerId = randomUUID();
const barangayId = randomUUID();
const reportId = randomUUID();
const mediaId = randomUUID();
const publicationOperationId = randomUUID();
const linkedReportId = randomUUID();
const linkedMediaId = randomUUID();
const linkedOperationId = randomUUID();
const officialReportId = randomUUID();
const officialMediaId = randomUUID();
const officialOperationId = randomUUID();

// This harness creates synthetic users and evidence only in the local stack.
// Run migrations and serve the Edge Functions before starting this check.
await mkdir(path.join(projectRoot, 'tmp'), { recursive: true });

async function executeCli(arguments_: string[]): Promise<string> {
  try {
    const result = await executeFile(process.execPath, [cliPath, ...arguments_], {
      cwd: projectRoot, timeout: 60_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    });
    return result.stdout;
  } catch (error) {
    // CLI status includes temporary local credentials. Never print captured output.
    if (arguments_[0] === 'db' && arguments_[1] === 'query') {
      const failure = error as { stdout?: string; stderr?: string };
      throw new Error(`The synthetic local SQL check failed. ${failure.stderr ?? ''}${failure.stdout ?? ''}`);
    }
    throw new Error('The local Supabase CLI check failed.');
  }
}

function parseCliJson(output: string): Record<string, unknown> {
  return JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1));
}

async function localSql(sql: string): Promise<string> {
  const sqlPath = path.join(projectRoot, 'tmp', `review-photo-${randomUUID()}.sql`);
  sqlFiles.push(sqlPath);
  await writeFile(sqlPath, sql, 'utf8');
  return executeCli([...localSqlJsonArguments, '--file', sqlPath]);
}

async function readRows(sql: string): Promise<Record<string, unknown>[]> {
  return parseLocalSqlRows(await localSql(sql));
}

const localConfig = parseCliJson(await executeCli(['status', '--output', 'json']));
const apiUrl = String(localConfig.API_URL ?? localConfig.api_url ?? '');
const localAddress = new URL(apiUrl);
assert.ok(['127.0.0.1', 'localhost'].includes(localAddress.hostname), 'This test must remain local');
const serviceKey = String(localConfig.SERVICE_ROLE_KEY ?? localConfig.service_role_key ?? '');
const anonKey = String(localConfig.ANON_KEY ?? localConfig.anon_key ?? '');
assert.ok(serviceKey && anonKey, 'Local credentials must be available in memory');

const clientOptions = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(apiUrl, serviceKey, clientOptions);
let officerToken = '';
let readerToken = '';
let officer = createClient(apiUrl, anonKey, clientOptions);
let reader = createClient(apiUrl, anonKey, clientOptions);
let owner = createClient(apiUrl, anonKey, clientOptions);
const fixturePhone = '+639170000099';
let recoveryFixtureStarted = false;

async function authenticatedFixtureClient(userId: string, phone?: string) {
  const fixturePassword = `${randomUUID()}${randomUUID()}`;
  const created = await admin.auth.admin.createUser({ id: userId, email: `${userId}@example.test`,
    password: fixturePassword, email_confirm: true, ...(phone ? { phone, phone_confirm: true } : {}),
    user_metadata: { first_name: 'Synthetic', last_name: 'Fixture' } });
  assert.equal(created.error, null, 'Only a synthetic local user receives test credentials');
  const client = createClient(apiUrl, anonKey, clientOptions);
  const signedIn = await client.auth.signInWithPassword({ email: `${userId}@example.test`, password: fixturePassword });
  assert.equal(signedIn.error, null, 'The synthetic local fixture must have a real Auth session');
  assert.ok(signedIn.data.session);
  return { client, token: signedIn.data.session.access_token };
}

const original = new Uint8Array(await readFile(path.join(projectRoot, 'tests/fixtures/public-photo.jpg')));
const metadata = new TextEncoder().encode('Exif\0\0GPSLatitude=10.25 GPSLongitude=123.80');
const metadataSegment = new Uint8Array(metadata.length + 4);
metadataSegment.set([0xff, 0xe1, (metadata.length + 2) >> 8, (metadata.length + 2) & 255]);
metadataSegment.set(metadata, 4);
const tagged = new Uint8Array(original.length + metadataSegment.length);
tagged.set(original.subarray(0, 2));
tagged.set(metadataSegment, 2);
tagged.set(original.subarray(2), metadataSegment.length + 2);
const expectedSafeBytes = sanitizePublicJpeg(tagged, 2 * 1024 * 1024).bytes;
const expectedHash = createHash('sha256').update(expectedSafeBytes).digest('hex');
const mediaFolder = `${ownerId}/${reportId}/${mediaId}`;
const originalPath = `${mediaFolder}/original.jpg`;
const displayPath = `${mediaFolder}/display.jpg`;
const thumbnailPath = `${mediaFolder}/thumbnail.jpg`;
const displaySafePath = `public-safe/${mediaId}/${expectedHash}/display.jpg`;
const thumbnailSafePath = `public-safe/${mediaId}/${expectedHash}/thumbnail.jpg`;
const fixturePaths = [originalPath, displayPath, thumbnailPath, displaySafePath, thumbnailSafePath];
let databaseFixturesCreated = false;

async function processAs(token: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const result = await fetch(`${apiUrl}/functions/v1/process-public-report-photo`, {
    method: 'POST', signal: AbortSignal.timeout(45_000),
    headers: { Authorization: `Bearer ${token}`, apikey: anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reportId, mediaId }),
  });
  return { status: result.status, body: await result.json() as Record<string, unknown> };
}

try {
  const options = await fetch(`${apiUrl}/functions/v1/process-public-report-photo`, {
    method: 'OPTIONS', signal: AbortSignal.timeout(45_000),
  });
  assert.ok([200, 204].includes(options.status), 'The processor must be served locally');
  assert.equal(options.headers.get('access-control-allow-origin'), '*');

  databaseFixturesCreated = true;
  // Seed the SMS provider boundary only. The real Edge OTP, Auth creation,
  // transaction and response replay must work against the disposable stack.
  const inviteToken = randomUUID();
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  await localSql(`do $invite$ begin
    insert into public.invites(id,token_hash,role,invited_email,invited_phone)
      values ('${inviteId}','${digest(inviteToken)}','officer','${inviteId}@example.test','+639170000096');
    insert into public.official_sms_challenges(invite_id,phone,otp_hash,expires_at)
      values ('${inviteId}','+639170000096','${digest('123456')}',now()+interval '10 minutes');
  end; $invite$;`);
  const register = (body: Record<string, unknown>) => fetch(apiUrl + '/functions/v1/official-invite-registration', {
    method: 'POST', headers: { apikey: anonKey, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30000), body: JSON.stringify({ ...body, token: inviteToken }),
  });
  const verified = await register({ action: 'verify', code: '123456' });
  assert.equal(verified.status, 200);
  const { proof } = await verified.json();
  assert.ok(typeof proof === 'string');
  const raw = { action: 'register', firstName: 'Synthetic', lastName: 'Official', password: randomUUID() };
  assert.equal((await register(raw)).status, 400, 'legacy registration lacks proof');
  const payload = { ...raw, proof };
  assert.equal((await register(payload)).status, 200);
  assert.equal((await register(payload)).status, 200, 'same verified attempt can recover a lost reply');
  const activated = await readRows(`select count(*)::int as total from public.invites i
    join public.app_profiles p on p.id=i.used_by where i.id='${inviteId}' and p.status='active' and p.role=i.role;`);
  assert.equal(activated[0]?.total, 1);
  // Keep creation sequential so cleanup cannot race a still-running Auth write.
  const ownerSession = await authenticatedFixtureClient(ownerId, fixturePhone);
  const readerSession = await authenticatedFixtureClient(readerId);
  const officerSession = await authenticatedFixtureClient(officerId);
  owner = ownerSession.client;
  reader = readerSession.client;
  officer = officerSession.client;
  readerToken = readerSession.token;
  officerToken = officerSession.token;

  await localSql(`do $setup$ begin
    insert into public.barangays(id,name,centroid) values ('${barangayId}','Local photo review fixture',
      extensions.st_setsrid(extensions.st_makepoint(123.8,10.25),4326)::extensions.geography);
    insert into public.app_profiles(id,role,first_name,last_name,barangay_id,status)
    values ('${ownerId}','resident','Synthetic','Owner','${barangayId}','active'),
      ('${readerId}','resident','Synthetic','Reader','${barangayId}','active'),
      ('${officerId}','officer','Synthetic','Reviewer','${barangayId}','active')
      on conflict(id) do update set role=excluded.role, first_name=excluded.first_name,
        last_name=excluded.last_name, barangay_id=excluded.barangay_id, status=excluded.status;
    end; $setup$;`);

  for (const [storagePath, bytes] of [[originalPath, tagged], [displayPath, tagged], [thumbnailPath, tagged]] as const) {
    const uploaded = await owner.storage.from('report-media').upload(storagePath, bytes, { contentType: 'image/jpeg' });
    assert.equal(uploaded.error, null, 'The fixture owner must be able to stage private evidence');
  }
  // Discard the first response as if the connection closed after commit.
  const replay = (token: string) => fetch(`${apiUrl}/functions/v1/create-report`, {
    method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { apikey: anonKey, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reportId, title: 'Synthetic photo test', description: 'Local-only controlled media fixture',
      latitude: 10.25, longitude: 123.8, barangayId, incidentType: 'flood',
      media: [{ id: mediaId, type: 'photo', storagePath: originalPath, displayStoragePath: displayPath,
        thumbnailStoragePath: thumbnailPath }] }),
  });
  const firstDelivery = await replay(ownerSession.token);
  assert.equal(firstDelivery.status, 200, 'resident creates the report');
  await firstDelivery.body?.cancel();
  const replayedReport = await replay(ownerSession.token);
  assert.equal(replayedReport.status, 200, 'owner recovers lost receipt');
  assert.equal((await replayedReport.json()).reportId, reportId);
  assert.equal((await replay(readerToken)).status, 400, 'another owner cannot replay staged evidence');
  const delivered = await readRows(`select count(*)::int as total from public.reports
    where id='${reportId}' and reporter_id='${ownerId}';`);
  assert.equal(delivered[0]?.total, 1);
  const claim = await officer.rpc('claim_report_review', { p_report_id: reportId });
  assert.equal(claim.error, null, 'The local officer must be able to claim the fixture');
  const denied = await processAs(readerToken);
  assert.equal(denied.status, 403, `Another resident cannot process photos: ${String(denied.body.error ?? denied.body.message ?? '')}`);
  const processed = await processAs(officerToken);
  assert.equal(processed.status, 200, `Processing must succeed: ${String(processed.body.error ?? '')}`);
  assert.equal(processed.body.verified, true);
  const proofRows = await readRows(`select public.is_verified_public_report_photo('${reportId}','${mediaId}') as verified;`);
  assert.equal(proofRows[0]?.verified, true, 'The proof must match real stored objects');

  for (const safePath of [displaySafePath, thumbnailSafePath]) {
    const downloaded = await admin.storage.from('report-media').download(safePath);
    assert.equal(downloaded.error, null);
    assert.ok(downloaded.data);
    assert.deepEqual(new Uint8Array(await downloaded.data.arrayBuffer()), expectedSafeBytes);
    const unapproved = await reader.storage.from('report-media').createSignedUrl(safePath, 60);
    assert.ok(unapproved.error || !unapproved.data?.signedUrl, 'Verified but unapproved copies stay private');
    assert.equal((await officer.storage.from('report-media').createSignedUrl(safePath, 60)).error, null,
      'The scoped reviewer can preview a verified copy before approval');
    assert.equal((await owner.storage.from('report-media').createSignedUrl(safePath, 60)).error, null,
      'The reporter retains access to their verified copy');
    const overwrite = await owner.storage.from('report-media').upload(safePath, original, { contentType: 'image/jpeg', upsert: true });
    assert.ok(overwrite.error, 'A report owner cannot replace a trusted safe copy');
  }
  const privateOriginal = await reader.storage.from('report-media').createSignedUrl(originalPath, 60);
  assert.ok(privateOriginal.error || !privateOriginal.data?.signedUrl, 'Another resident cannot sign originals');
  // Supabase protects its storage tables from SQL DELETE. Exercise the actual
  // Storage API and verify that a denied or filtered removal preserves the file.
  const removed = await owner.storage.from('report-media').remove([originalPath]);
  assert.ok(removed.error || removed.data.length === 0, 'Owner cannot remove submitted evidence');
  const originalAgain = await admin.storage.from('report-media').download(originalPath);
  assert.ok(originalAgain.data);
  assert.deepEqual(new Uint8Array(await originalAgain.data.arrayBuffer()), tagged, 'Original evidence bytes and metadata must remain unchanged');
  const repeated = await processAs(officerToken);
  assert.equal(repeated.status, 200, 'Retrying the processor must reuse matching immutable copies');
  async function readReviewedVersion() {
    const result = await officer.rpc('get_report_publication_review', { p_report_id: reportId });
    assert.equal(result.error, null);
    const version: unknown = result.data?.[0]?.media?.find((item: { mediaId: string }) => item.mediaId === mediaId)?.reviewVersion;
    assert.equal(typeof version, 'string', 'A prepared photo exposes its reviewed version');
    return String(version);
  }
  const reviewedVersion = await readReviewedVersion();

  const reviewedPublication = {
    p_operation_id: publicationOperationId, p_report_id: reportId, p_decision: 'verify',
    p_note: 'Synthetic local evidence review', p_public_title: null,
    p_public_description: null, p_publish: true,
    p_publication_acknowledged: true,
    p_approve_reporter_name: false, p_approve_reporter_avatar: false, p_approve_exact_location: false,
    p_photo_media_ids: [mediaId],
    p_photo_versions: { [mediaId]: reviewedVersion },
  };
  assert.ok((await officer.rpc('review_report_with_publication', {
    ...reviewedPublication, p_photo_versions: {},
  })).error, 'A selected submitted photo cannot be approved without review proof');
  const failedPublication = await officer.rpc('review_report_with_publication', {
    ...reviewedPublication, p_photo_media_ids: [randomUUID()],
  });
  assert.ok(failedPublication.error, 'A missing selected photo must fail the whole confirmation');
  const failedRows = await readRows(`select incident_case_id is null as still_private
    from public.reports where id='${reportId}';`);
  assert.equal(failedRows[0]?.still_private, true, 'Publication failure must roll back incident creation');
  // Simultaneous identical attempts must serialize into one committed incident.
  const [confirmed, replayed] = await Promise.all([
    officer.rpc('review_report_with_publication', reviewedPublication),
    officer.rpc('review_report_with_publication', reviewedPublication),
  ]);
  assert.equal(confirmed.error, null, 'The valid screened confirmation must commit');
  assert.equal(confirmed.data?.publicAvailable, true);
  assert.equal(replayed.error, null);
  assert.equal(replayed.data?.incidentCaseId, confirmed.data?.incidentCaseId);
  const caseRows = await readRows(`select count(*)::integer as total
    from public.incident_cases where source_report_id='${reportId}';`);
  assert.equal(caseRows[0]?.total, 1, 'A repeated confirmation must create only one incident');

  const publicPost = await reader.rpc('get_public_report', { p_report_id: reportId });
  assert.equal(publicPost.error, null);
  assert.ok(publicPost.data?.report);
  assert.equal(publicPost.data.report.public_title, 'Synthetic photo test');
  assert.equal(publicPost.data.report.public_description, 'Local-only controlled media fixture');
  assert.equal(publicPost.data.report.reporter_name, null, 'Identity stays hidden while the post appears');
  assert.equal(publicPost.data.report.exact_latitude, null, 'Private exact location is withheld');
  assert.deepEqual(publicPost.data.report.public_photo_display_paths, [displaySafePath]);
  assert.deepEqual(publicPost.data.report.public_photo_thumbnail_paths, [thumbnailSafePath]);
  const sourceRows = await reader.from('reports').select('id').eq('id', reportId);
  assert.deepEqual(sourceRows.data, [], 'Public post visibility must not expose its private source row');
  const publicPhoto = await reader.storage.from('report-media').createSignedUrl(displaySafePath, 60);
  assert.equal(publicPhoto.error, null);
  assert.ok(publicPhoto.data?.signedUrl, 'Another resident must be able to sign an approved safe copy');
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(publicPhoto.data.signedUrl).hostname));
  const servedPhoto = await fetch(publicPhoto.data.signedUrl, { signal: AbortSignal.timeout(15_000) });
  assert.equal(servedPhoto.status, 200);
  assert.deepEqual(new Uint8Array(await servedPhoto.arrayBuffer()), expectedSafeBytes,
    'The actual publicly served bytes must be the verified safe copy');

  const linkedFolder = `${ownerId}/${linkedReportId}/${linkedMediaId}`;
  const linkedOriginalPath = `${linkedFolder}/original.jpg`;
  const linkedDisplayPath = `${linkedFolder}/display.jpg`;
  const linkedThumbnailPath = `${linkedFolder}/thumbnail.jpg`;
  fixturePaths.push(linkedOriginalPath, linkedDisplayPath, linkedThumbnailPath);
  for (const storagePath of [linkedOriginalPath, linkedDisplayPath, linkedThumbnailPath]) {
    assert.equal((await owner.storage.from('report-media').upload(storagePath, tagged, { contentType: 'image/jpeg' })).error, null);
  }
  await localSql(`do $linked$ begin
    insert into public.reports(id,reporter_id,title,description,barangay_id,location,incident_type)
    values ('${linkedReportId}','${ownerId}','Private linked report','Synthetic second source','${barangayId}',
      extensions.st_setsrid(extensions.st_makepoint(123.8,10.25),4326)::extensions.geography,'flood');
    insert into public.report_media(id,report_id,type,storage_path,display_storage_path,thumbnail_storage_path,position)
    values ('${linkedMediaId}','${linkedReportId}','photo','${linkedOriginalPath}','${linkedDisplayPath}','${linkedThumbnailPath}',0);
    end; $linked$;`);
  assert.equal((await officer.rpc('claim_report_review', { p_report_id: linkedReportId })).error, null);
  const linkedPublication = await officer.rpc('review_report_with_publication', {
    p_operation_id: linkedOperationId, p_report_id: linkedReportId, p_decision: 'link',
    p_link_incident_case_id: confirmed.data?.incidentCaseId,
    p_public_title: null, p_public_description: null,
    p_publish: true, p_publication_acknowledged: true,
  });
  assert.equal(linkedPublication.error, null);
  assert.equal(linkedPublication.data?.publicAvailable, true);
  const linkedPost = await reader.rpc('get_public_report', { p_report_id: linkedReportId });
  assert.equal(linkedPost.error, null);
  assert.deepEqual(linkedPost.data?.report?.public_photo_display_paths, [],
    'A linked report cannot borrow another source report\'s approved evidence');
  const listedPosts = await reader.rpc('list_public_reports', { p_barangay_id: barangayId });
  assert.equal(listedPosts.error, null);
  const listedLinked = (listedPosts.data as { report_id: string; public_photo_display_paths: string[] }[])
    .find((post) => post.report_id === linkedReportId);
  assert.ok(listedLinked);
  assert.deepEqual(listedLinked.public_photo_display_paths, []);
  const sourceAfterPublish = await reader.storage.from('report-media').createSignedUrl(originalPath, 60);
  assert.ok(sourceAfterPublish.error || !sourceAfterPublish.data?.signedUrl);

  // Change one legal quantization coefficient to produce different valid JPEG
  // image bytes without changing the source dimensions or adding metadata.
  const changedDisplay = tagged.slice();
  const quantizationOffset = changedDisplay.findIndex((value, index) => value === 0xff && changedDisplay[index + 1] === 0xdb);
  assert.ok(quantizationOffset > 0);
  const coefficientOffset = quantizationOffset + 5;
  changedDisplay[coefficientOffset] = changedDisplay[coefficientOffset] >= 254 ? 253 : changedDisplay[coefficientOffset] + 1;
  const changedSafe = sanitizePublicJpeg(changedDisplay, 2 * 1024 * 1024).bytes;
  const changedHash = createHash('sha256').update(changedSafe).digest('hex');
  const changedSafePath = `public-safe/${mediaId}/${changedHash}/display.jpg`;
  fixturePaths.push(changedSafePath);
  assert.notEqual(changedHash, expectedHash);
  assert.ok((await owner.storage.from('report-media').upload(displayPath, changedDisplay,
    { contentType: 'image/jpeg', upsert: true })).error, 'Owner cannot replace a submitted derivative');
  assert.equal((await admin.storage.from('report-media').upload(displayPath, changedDisplay,
    { contentType: 'image/jpeg', upsert: true })).error, null);
  assert.equal((await processAs(officerToken)).status, 200);
  const changedPost = await reader.rpc('get_public_report', { p_report_id: reportId });
  assert.deepEqual(changedPost.data?.report?.public_photo_display_paths, [],
    'Processing changed photo bytes must clear the old approval');
  assert.ok((await officer.rpc('set_report_media_public', {
    p_media_id: mediaId, p_make_public: true, p_review_version: reviewedVersion,
  })).error, 'The earlier preview cannot approve the replacement');
  assert.ok((await officer.rpc('review_report_with_publication', reviewedPublication)).error,
    'Delayed retry cannot reuse an approval for the earlier version');
  const renewedVersion = await readReviewedVersion();
  assert.notEqual(renewedVersion, reviewedVersion);
  assert.equal((await officer.rpc('set_report_media_public', {
    p_media_id: mediaId, p_make_public: true, p_reason: 'Synthetic renewed photo review', p_review_version: renewedVersion,
  })).error, null);
  const renewedPost = await reader.rpc('get_public_report', { p_report_id: reportId });
  assert.deepEqual(renewedPost.data?.report?.public_photo_display_paths, [changedSafePath]);

  const revoked = await officer.rpc('set_report_media_public', {
    p_media_id: mediaId, p_make_public: false, p_reason: 'Synthetic local revocation',
  });
  assert.equal(revoked.error, null);
  const afterRevocation = await reader.rpc('get_public_report', { p_report_id: reportId });
  assert.deepEqual(afterRevocation.data?.report?.public_photo_display_paths, []);
  const freshSigning = await reader.storage.from('report-media').createSignedUrl(changedSafePath, 60);
  assert.ok(freshSigning.error || !freshSigning.data?.signedUrl, 'Revoked safe copies cannot receive fresh public tokens');
  const hidden = await officer.rpc('set_report_public_post', {
    p_report_id: reportId, p_public_title: null, p_public_description: null, p_publish: false,
    p_approve_reporter_name: false, p_approve_reporter_avatar: false, p_approve_exact_location: false,
  });
  assert.equal(hidden.error, null);
  const staleReplay = await officer.rpc('review_report_with_publication', reviewedPublication);
  assert.ok(staleReplay.error, 'The revoked post cannot be revived by a stale photo-version retry');
  assert.equal((await reader.rpc('get_public_report', { p_report_id: reportId })).data, null);

  // The field-intake path stages safe copies before the source report exists.
  // Exercise the actual Edge Function, not only its service-only database RPC.
  const officialFolder = `${officerId}/${officialReportId}/${officialMediaId}`;
  const officialOriginalPath = `${officialFolder}/original.jpg`;
  const officialDisplayPath = `${officialFolder}/display.jpg`;
  const officialThumbnailPath = `${officialFolder}/thumbnail.jpg`;
  const officialSafeDisplayPath = `public-safe/${officialMediaId}/${expectedHash}/display.jpg`;
  const officialSafeThumbnailPath = `public-safe/${officialMediaId}/${expectedHash}/thumbnail.jpg`;
  fixturePaths.push(officialOriginalPath, officialDisplayPath, officialThumbnailPath,
    officialSafeDisplayPath, officialSafeThumbnailPath);
  for (const storagePath of [officialOriginalPath, officialDisplayPath, officialThumbnailPath]) {
    const uploaded = await officer.storage.from('report-media').upload(storagePath, tagged, { contentType: 'image/jpeg' });
    assert.equal(uploaded.error, null, 'The officer can stage their own private evidence');
  }
  const officialPayload = {
    operationId: officialOperationId, reportId: officialReportId, intakeChannel: 'official_field',
    title: '', description: 'Synthetic private field evidence.',
    incidentType: 'flood', latitude: 10.25, longitude: 123.8, barangayId,
    media: [{ id: officialMediaId, type: 'photo', storagePath: officialOriginalPath,
      displayStoragePath: officialDisplayPath, thumbnailStoragePath: officialThumbnailPath,
      durationSeconds: null, width: 128, height: 128 }],
    publishPublicPost: true, publicationAcknowledged: true, publicPhotoMediaIds: [officialMediaId],
    reviewedPhotos: { [officialMediaId]: {
      display: createHash('sha256').update(tagged).digest('hex'),
      thumbnail: createHash('sha256').update(tagged).digest('hex'),
    } },
  };
  async function submitFieldObservation(payload: typeof officialPayload) {
    const response = await fetch(`${apiUrl}/functions/v1/create-official-report`, {
      method: 'POST', signal: AbortSignal.timeout(45_000),
      headers: { Authorization: `Bearer ${officerToken}`, apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  const invalidField = await submitFieldObservation({ ...officialPayload, publicPhotoMediaIds: [randomUUID()] });
  assert.equal(invalidField.status, 400, 'Missing selected evidence rejects field intake before source creation');
  assert.equal((await submitFieldObservation({ ...officialPayload, reviewedPhotos: {} })).status, 400,
    'Field intake cannot approve a photo without a reviewed digest');
  assert.equal((await submitFieldObservation({ ...officialPayload, reviewedPhotos: { [officialMediaId]: {
    ...officialPayload.reviewedPhotos[officialMediaId], display: '0'.repeat(64),
  } } })).status, 400, 'Field intake rejects bytes that differ from the reviewed photo');
  const rejectedClientCall = await officer.functions.invoke('create-official-report', {
    body: { ...officialPayload, publicPhotoMediaIds: [randomUUID()] },
  });
  assert.ok(rejectedClientCall.error);
  assert.equal(rejectedClientCall.response?.status, 400,
    'The mobile SDK must preserve a confirmed rejection status for form recovery');
  const fieldBefore = await readRows(`select count(*)::integer as total from public.reports where id='${officialReportId}';`);
  assert.equal(fieldBefore[0]?.total, 0);
  const fieldResult = await submitFieldObservation(officialPayload);
  assert.equal(fieldResult.status, 200, `Official intake must succeed: ${String(fieldResult.body.error ?? '')}`);
  assert.equal(fieldResult.body.publicAvailable, true);
  // Keep the submitted originals even on an identical retry. The client
  // sends the same operation without re-uploading the registered files.
  for (const storagePath of [officialOriginalPath, officialDisplayPath, officialThumbnailPath]) {
    const uploaded = await officer.storage.from('report-media').upload(storagePath, tagged,
      { contentType: 'image/jpeg', upsert: true });
    assert.ok(uploaded.error, 'Submitted field evidence cannot be overwritten');
  }
  const fieldReplay = await submitFieldObservation(officialPayload);
  assert.equal(fieldReplay.status, 200, 'Identical field intake retries succeed');
  assert.equal(fieldReplay.body.incidentCaseId, fieldResult.body.incidentCaseId);
  const officialPost = await reader.rpc('get_public_report', { p_report_id: officialReportId });
  assert.equal(officialPost.error, null);
  const officialSource = await readRows(`select title from public.reports where id='${officialReportId}';`);
  assert.equal(officialSource[0]?.title, 'Flood', 'Blank official title uses the existing public category label');
  assert.equal(officialPost.data?.report?.public_title, officialSource[0]?.title,
    'Public post text is derived from the stored official source title');
  assert.equal(officialPost.data?.report?.public_description, 'Synthetic private field evidence.');
  assert.deepEqual(officialPost.data?.report?.public_photo_display_paths, [officialSafeDisplayPath]);
  assert.deepEqual(officialPost.data?.report?.public_photo_thumbnail_paths, [officialSafeThumbnailPath]);
  const officialPrivate = await reader.storage.from('report-media').createSignedUrl(officialOriginalPath, 60);
  assert.ok(officialPrivate.error || !officialPrivate.data?.signedUrl);
  assert.equal((await admin.auth.admin.signOut(readerToken, 'local')).error, null);
  const afterSessionRevocation = await reader.rpc('get_public_report', { p_report_id: officialReportId });
  assert.ok(afterSessionRevocation.error || !afterSessionRevocation.data,
    'A revoked session cannot open a public detail that requires active access');
  const revokedSessionSigning = await reader.storage.from('report-media').createSignedUrl(officialSafeDisplayPath, 60);
  assert.ok(revokedSessionSigning.error || !revokedSessionSigning.data?.signedUrl,
    'A revoked session cannot get a fresh signed photo URL');
  await localSql(`insert into public.profiles(id, phone, first_name, last_name, birth_year, birth_month, barangay, pin_hash)
    values ('${ownerId}', '${fixturePhone}', 'Synthetic', 'Owner', '1990', 1, 'Fixture', 'previous-hash');`);
  recoveryFixtureStarted = true;
  const sessionId = JSON.parse(Buffer.from(ownerSession.token.split('.')[1], 'base64url').toString('utf8')).session_id;
  async function resetFixturePin(bearer = ownerSession.token) {
    const response = await fetch(`${apiUrl}/functions/v1/reset-pin`, {
      method: 'POST', signal: AbortSignal.timeout(45_000),
      headers: { Authorization: `Bearer ${bearer}`, apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: fixturePhone, pin: '654321' }),
    });
    await response.text();
    return response.status;
  }
  assert.equal(await resetFixturePin(), 400, 'An ordinary session cannot reset a PIN');
  let recoveryToken = ownerSession.token;
  const testOtp = process.env.CI_RECOVERY_TEST_OTP;
  if (testOtp) {
    async function recoveryOtp(resetCode?: string) {
      const response = await fetch(`${apiUrl}/functions/v1/request-registration-otp`, {
        method: 'POST', signal: AbortSignal.timeout(45_000),
        headers: { Authorization: `Bearer ${anonKey}`, apikey: anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: fixturePhone, purpose: 'password_reset', resetCode }),
      });
      const body = await response.json() as { recoveryToken?: unknown; error?: unknown };
      return { status: response.status, body };
    }
    const sent = await recoveryOtp();
    assert.equal(sent.status, 200, 'The recovery endpoint must issue a local test challenge');
    assert.ok(!sent.body.recoveryToken);
    const invalid = await recoveryOtp('000000');
    assert.equal(invalid.status, 400, 'Invalid OTP cannot create a recovery grant');
    assert.ok(!invalid.body.recoveryToken && !JSON.stringify(invalid.body).includes(fixturePhone),
      'Denied verification returns no bearer or phone identifier');
    const verified = await recoveryOtp(testOtp);
    assert.equal(verified.status, 200, 'A valid test OTP must create a recovery grant');
    assert.ok(typeof verified.body.recoveryToken === 'string' && verified.body.recoveryToken !== ownerSession.token);
    recoveryToken = verified.body.recoveryToken;
    assert.equal(await resetFixturePin(), 400, 'The separately issued grant cannot authorize the ordinary bearer');
  } else {
    // Preserve the standalone fixture path for a local stack without the CI test OTP.
    const issued = await admin.rpc('issue_pin_recovery_grant', { p_user_id: ownerId, p_phone: fixturePhone, p_session_id: sessionId });
    assert.equal(issued.error, null);
    assert.equal(issued.data, true);
  }
  assert.equal(await resetFixturePin(recoveryToken), 200, 'An eligible session can complete recovery once');
  assert.ok([400, 401, 403].includes(await resetFixturePin(recoveryToken)), 'A consumed grant or revoked token cannot reset again');
  assert.notEqual((await owner.rpc('has_active_profile')).data, true, 'The prior session must lose protected access');
  const recovered = await readRows(`select pin_revision, pin_hash <> 'previous-hash' as changed
    from public.profiles where id = '${ownerId}';`);
  assert.deepEqual(recovered, [{ pin_revision: 1, changed: true }], 'Recovery changes the PIN and revision once');
  if (testOtp) {
    const fresh = createClient(apiUrl, anonKey, clientOptions);
    const login = await fresh.functions.invoke('verify-login', { body: { phone: fixturePhone, pin: '654321' } });
    assert.ok(!login.error && typeof login.data?.token_hash === 'string', 'The new PIN must issue a login proof');
    const exchange = await fresh.auth.verifyOtp({ token_hash: login.data.token_hash, type: 'magiclink' });
    assert.ok(!exchange.error && exchange.data.session, 'The new PIN login proof must create a fresh Auth session');
    assert.equal((await fresh.rpc('has_active_profile')).data, true, 'The fresh session must regain protected access');
    console.log('PASS: invalid and valid Auth test OTP, session-bound recovery grant, prior-session denial, and fresh PIN login.');
  }
  console.log('PASS: local photo processing, publication, evidence removal denial, session revocation, and one-use PIN reset.');
} finally {
  await admin.storage.from('report-media').remove(fixturePaths);
  if (databaseFixturesCreated) {
    await localSql(`do $cleanup$ declare registered_id uuid; begin
      select u.id into registered_id from auth.users u join public.official_registration_attempts a
        on u.raw_app_meta_data->>'registration_binding'=a.binding::text where a.invite_id='${inviteId}';
      delete from public.invites where id='${inviteId}';
      delete from public.app_profiles where id=registered_id;
      delete from auth.users where id=registered_id;
      ${recoveryFixtureStarted ? `delete from public.pin_recovery_attempts where phone = '${fixturePhone}';
      delete from public.registration_otp_sends where phone = '${fixturePhone}';
      delete from public.login_attempts where phone = '${fixturePhone}';` : ''}
      perform set_config('disasterlink.report_transition','1',true);
      perform set_config('disasterlink.suppress_flow_notifications','1',true);
      delete from public.report_create_attempts where reporter_id='${ownerId}';
      delete from public.notifications where user_id in ('${ownerId}','${readerId}','${officerId}') or related_entity_id in ('${reportId}','${officialReportId}','${linkedReportId}');
      delete from public.report_publication_operations where operation_id in ('${publicationOperationId}','${officialOperationId}','${linkedOperationId}');
      delete from public.incident_events where incident_case_id in (select id from public.incident_cases where source_report_id in ('${reportId}','${officialReportId}'));
      update public.reports set incident_case_id=null where id in ('${reportId}','${officialReportId}','${linkedReportId}');
      delete from public.incident_cases where source_report_id in ('${reportId}','${officialReportId}');
      delete from public.reports where id in ('${reportId}','${officialReportId}','${linkedReportId}');
      delete from public.app_profiles where id in ('${ownerId}','${readerId}','${officerId}');
      delete from auth.users where id in ('${ownerId}','${readerId}','${officerId}');
      delete from public.barangays where id='${barangayId}';
    end; $cleanup$;`);
  }
  for (const sqlPath of sqlFiles) {
    assert.ok(sqlPath.startsWith(path.join(projectRoot, 'tmp') + path.sep));
    await unlink(sqlPath);
  }
}
