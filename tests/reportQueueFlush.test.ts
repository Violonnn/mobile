import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import { isOutsideCoverageError, readEdgeFunctionErrorCode, readEdgeFunctionErrorMessage } from '../lib/edgeFunctionErrors.ts';
import * as mediaPolicy from '../lib/mediaPolicy.ts';
import type { QueuedMedia, QueuedReport } from '../lib/reportQueue';

function loadModule(path: string, dependencies: Record<string, unknown>, globals = {}): Record<string, unknown> {
  const compiled = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const runtimeExports: Record<string, unknown> = {};
  runInNewContext(compiled.outputText, {
    exports: runtimeExports,
    module: { exports: runtimeExports },
    require(name: string) {
      assert.ok(name in dependencies, `Unexpected dependency ${name}`);
      return dependencies[name];
    },
    ...globals,
  });
  return runtimeExports;
}

function loadQueueRuntime(failWithCoverage = true, storageQueue?: typeof import('../lib/reportQueue')) {
  const position = { latitude: 10.25, longitude: 123.8, accuracyMeters: null };
  const reports = new Map<string, QueuedReport>([
    ['outside', { id: 'outside', title: '', description: 'Outside report', position, media: [], status: 'pending', createdAt: '2026-10-30T08:00:00Z' }],
    ['valid', { id: 'valid', title: '', description: 'Valid report', position, media: [], status: 'pending', createdAt: '2026-10-30T08:01:00Z' }],
  ]);
  const submittedIds: string[] = [];
  const submittedBodies: Record<string, unknown>[] = [];
  const submittedAuthorizations: (string | undefined)[] = [];
  let activeOwner = 'reporter';
  let onReadPending: (() => void) | undefined;
  let onUpload: (() => void) | undefined;
  let onSubmit: (() => void) | undefined;
  let authChanged: ((event: string, session: { user: { id: string } } | null) => void) | undefined;
  const uploadAuthorizations: (string | null)[] = [];
  const deletedMedia: string[] = [];
  const timerCallbacks = new Map<number, () => void>();
  let nextTimerId = 0;
  const dependencies: Record<string, unknown> = {
    'react-native': { AppState: { addEventListener: () => ({ remove() {} }) } },
    '@react-native-community/netinfo': { __esModule: true, default: { fetch: async () => ({ isConnected: true, isInternetReachable: true }) } },
    './supabase': { supabase: {
      auth: { onAuthStateChange: (listener: typeof authChanged) => {
        authChanged = listener;
        return { data: { subscription: { unsubscribe() { authChanged = undefined; } } } };
      } },
      functions: { invoke: async (_name: string, input: { body: { reportId: string }; headers?: Record<string, string> }) => {
      const id = input.body.reportId;
      submittedIds.push(id);
      submittedBodies.push(input.body as Record<string, unknown>);
      submittedAuthorizations.push(input.headers?.Authorization);
      onSubmit?.();
      if (id === 'outside') return {
        error: new Error(failWithCoverage ? 'Rejected' : 'Network request failed'),
        response: failWithCoverage ? new Response(JSON.stringify({ code: 'outside_coverage', error: 'Outside coverage. Not sent to any office.' }), { status: 422 }) : undefined,
      };
      return { error: null };
    } } } },
    './auth': { getActiveSession: async () => ({ user: { id: activeOwner }, access_token: `token-for-${activeOwner}` }) },
    './edgeFunctionErrors': { isOutsideCoverageError, readEdgeFunctionErrorCode, readEdgeFunctionErrorMessage },
    './reportMedia': {
      deletePersistedReportMedia(media: QueuedMedia) { deletedMedia.push(media.id); },
      isTransientMediaUploadError: (message: string) => message.includes('Network'),
      uploadReportMedia: async ({ getUploadAuthorization }: { getUploadAuthorization: () => Promise<string | null> }) => {
        const authorization = await getUploadAuthorization();
        uploadAuthorizations.push(authorization);
        onUpload?.();
        return {
          storagePath: authorization ? 'fixture-path' : null,
          displayStoragePath: null, thumbnailStoragePath: null, error: null, retryable: false,
        };
      },
    },
    './reportQueue': storageQueue ?? {
      getPendingReports: async (ownerId?: string) => {
        onReadPending?.();
        return !ownerId || ownerId === 'reporter'
          ? [...reports.values()].filter((report) => report.status === 'pending')
          : [];
      },
      updateQueuedReport: async (ownerId: string, id: string, update: Partial<QueuedReport>) => {
        assert.equal(ownerId, 'reporter');
        reports.set(id, { ...reports.get(id)!, ...update });
      },
      markQueuedReportSynced: async (ownerId: string, id: string, syncedAt: string) => {
        assert.equal(ownerId, 'reporter');
        reports.set(id, { ...reports.get(id)!, status: 'synced', syncedAt });
        return true;
      },
      markQueuedReportDeliveryDelayed: async () => true,
      pruneSyncedReportHistory: async () => {},
      markMediaUploaded: async (ownerId: string, reportId: string, mediaId: string, paths: Partial<QueuedMedia>) => {
        assert.equal(ownerId, 'reporter');
        const report = reports.get(reportId)!;
        report.media = report.media.map((item) => item.id === mediaId
          ? { ...item, ...paths, uploadStatus: 'uploaded' }
          : item);
      },
    },
  };
  // Native storage/network modules are replaced at the boundary; this executes
  // the actual flush loop, persistence decisions, and retry scheduling.
  const runtimeExports = loadModule('../lib/reportQueueFlush.ts', dependencies, {
    setTimeout(callback: () => void) { const id = ++nextTimerId; timerCallbacks.set(id, callback); return id; },
    clearTimeout(id: number) { timerCallbacks.delete(id); },
    Date, console,
  });
  return {
    reports, submittedIds, submittedBodies, submittedAuthorizations, timerCallbacks, uploadAuthorizations, deletedMedia,
    changeOwner(ownerId: string) {
      activeOwner = ownerId;
      authChanged?.('SIGNED_IN', { user: { id: ownerId } });
    },
    whenReadingQueue(callback?: () => void) { onReadPending = callback; },
    duringUpload(callback?: () => void) { onUpload = callback; },
    duringSubmission(callback?: () => void) { onSubmit = callback; },
    runtime: runtimeExports as unknown as { flushReportQueue: () => Promise<void> },
  };
}

test('queued sharing choices survive a reload and legacy rows send no opt-ins', async () => {
  const data = new Map<string, string>();
  const queue = loadStorageQueue(data);
  const report = loadQueueRuntime().reports.get('valid')!;
  const fields = ['showReporterName', 'showReporterAvatar', 'allowExactLocation'] as const;
  const cases = [
    { id: 'legacy', saved: {}, sent: [false, false, false] },
    { id: 'declined', saved: { showReporterName: false, showReporterAvatar: false, allowExactLocation: false }, sent: [false, false, false] },
    { id: 'name-only', saved: { showReporterName: true }, sent: [true, false, false] },
    { id: 'avatar-only', saved: { showReporterAvatar: true }, sent: [false, true, false] },
    { id: 'location-only', saved: { allowExactLocation: true }, sent: [false, false, true] },
    { id: 'name-and-location', saved: { showReporterName: true, showReporterAvatar: false, allowExactLocation: true }, sent: [true, false, true] },
  ];
  for (const { id, saved } of cases) {
    await queue.enqueueReport('reporter', { ...report, id, ...saved });
  }

  const reloadedQueue = loadStorageQueue(data);
  const fixture = loadQueueRuntime(true, reloadedQueue);
  await fixture.runtime.flushReportQueue();
  assert.equal(fixture.submittedBodies.length, cases.length);
  for (const { id, saved, sent } of cases) {
    const body = fixture.submittedBodies.find((candidate) => candidate.reportId === id);
    assert.ok(body, id);
    assert.deepEqual(fields.map((field) => body[field]), sent, id);
    const stored = await reloadedQueue.getQueuedReport('reporter', id);
    assert.ok(stored, id);
    assert.equal(stored.status, 'synced', id);
    assert.deepEqual(fields.map((field) => stored[field]), fields.map((field) => saved[field]), id);
  }
});

test('outside coverage is final across reconnect-style flushes and does not block the next report', async () => {
  const fixture = loadQueueRuntime();
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, ['outside', 'valid']);
  assert.equal(fixture.reports.get('outside')?.terminalErrorCode, 'outside_coverage');
  assert.equal(fixture.reports.get('outside')?.status, 'pending');
  assert.match(fixture.reports.get('outside')?.lastError ?? '', /Not sent to any office/);
  assert.equal(fixture.reports.get('valid')?.status, 'synced');
  await fixture.runtime.flushReportQueue();
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, ['outside', 'valid']);
  assert.equal(fixture.timerCallbacks.size, 0);
});

test('transient delivery failures stay retryable and never acquire a terminal rejection', async () => {
  const fixture = loadQueueRuntime(false);
  await fixture.runtime.flushReportQueue();
  assert.equal(fixture.reports.get('outside')?.terminalErrorCode, undefined);
  assert.equal(fixture.timerCallbacks.size, 1);
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, ['outside', 'valid', 'outside']);
});

test('another account cannot flush the original account queue', async () => {
  const fixture = loadQueueRuntime();
  fixture.changeOwner('other-resident');
  await fixture.runtime.flushReportQueue();
  assert.equal(fixture.submittedIds.length, 0);
  assert.equal(fixture.reports.get('valid')?.status, 'pending');

  fixture.changeOwner('reporter');
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, ['outside', 'valid']);
  assert.deepEqual(fixture.submittedAuthorizations, ['Bearer token-for-reporter', 'Bearer token-for-reporter']);
});

test('an account change during the pending read stops submission', async () => {
  const fixture = loadQueueRuntime();
  fixture.whenReadingQueue(() => fixture.changeOwner('other-resident'));
  await fixture.runtime.flushReportQueue();
  assert.equal(fixture.submittedIds.length, 0);
  assert.equal(fixture.reports.get('valid')?.status, 'pending');
});

test('switching accounts during an upload stops the old flush even if the owner returns', async () => {
  const fixture = loadQueueRuntime();
  fixture.reports.delete('outside');
  const report = fixture.reports.get('valid')!;
  report.media = [{
    id: 'photo', type: 'photo', localUri: 'file:///synthetic.jpg', mimeType: 'image/jpeg',
    extension: 'jpg', durationSeconds: null, uploadStatus: 'pending',
  }];
  fixture.duringUpload(() => {
    fixture.changeOwner('other-resident');
    fixture.changeOwner('reporter');
  });
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.uploadAuthorizations, ['Bearer token-for-reporter']);
  assert.deepEqual(fixture.submittedIds, []);
  assert.deepEqual(fixture.deletedMedia, []);
  assert.equal(report.media[0].uploadStatus, 'pending');

  fixture.duringUpload();
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, ['valid']);
  assert.deepEqual(fixture.deletedMedia, ['photo']);
});

test('a late success records only the original owner receipt and stops the old flush', async () => {
  const fixture = loadQueueRuntime();
  const nextReport = { ...fixture.reports.get('valid')!, id: 'later', createdAt: '2026-10-30T08:02:00Z' };
  fixture.reports.delete('outside');
  fixture.reports.set(nextReport.id, nextReport);
  fixture.duringSubmission(() => fixture.changeOwner('other-resident'));
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, ['valid']);
  assert.deepEqual(fixture.submittedAuthorizations, ['Bearer token-for-reporter']);
  assert.equal(fixture.reports.get('valid')?.status, 'synced');
  assert.equal(fixture.reports.get('later')?.status, 'pending');
});

test('media upload uses the owner bearer and rechecks it after reading each derivative', async () => {
  let authorization: string | null = 'Bearer token-for-reporter';
  const uploads: { path: string; authorization?: string }[] = [];
  class FixtureFile {
    exists = true;
    size = 1;
    uri: string;
    constructor(uri: string) { this.uri = uri; }
    async arrayBuffer() {
      if (this.uri === 'file:///display.jpg') authorization = null;
      return new ArrayBuffer(1);
    }
  }
  const media = loadModule('../lib/reportMedia.ts', {
    'expo-image-picker': {},
    'expo-file-system': { File: FixtureFile },
    'expo-image-manipulator': {},
    'expo-video-thumbnails': {},
    './permissions': {},
    './mediaPolicy': mediaPolicy,
    './supabase': { supabase: { storage: { from: () => ({
      upload: async (path: string, _bytes: ArrayBuffer, options: { headers?: Record<string, string> }) => {
        uploads.push({ path, authorization: options.headers?.Authorization });
        return { error: null };
      },
    }) } } },
  }) as unknown as typeof import('../lib/reportMedia');

  const result = await media.uploadReportMedia({
    userId: 'reporter',
    reportId: 'report',
    media: {
      id: 'photo', type: 'photo', localUri: 'file:///original.jpg',
      displayLocalUri: 'file:///display.jpg', mimeType: 'image/jpeg', extension: 'jpg',
      durationSeconds: null,
    },
    getUploadAuthorization: async () => authorization,
  });
  assert.equal(result.storagePath, null);
  assert.equal(result.retryable, false);
  assert.deepEqual(uploads, [{
    path: 'reporter/report/photo/original.jpg',
    authorization: 'Bearer token-for-reporter',
  }]);
});

function loadStorageQueue(data: Map<string, string>) {
  return loadModule('../lib/reportQueue.ts', {
    '@react-native-async-storage/async-storage': {
      getItem: async (key: string) => data.get(key) ?? null,
      setItem: async (key: string, value: string) => { data.set(key, value); },
    },
  }) as unknown as typeof import('../lib/reportQueue');
}

test('owner queues isolate reads and writes while preserving older and unreadable records', async () => {
  const legacyKey = 'disasterlink.reportQueue.v1';
  const legacyValue = JSON.stringify([{ id: 'legacy', status: 'pending' }]);
  const corruptKey = 'disasterlink.reportQueue.v2.corrupt';
  const data = new Map([[legacyKey, legacyValue], [corruptKey, '{']]);
  const queue = loadStorageQueue(data);
  const report = loadQueueRuntime().reports.get('valid')!;
  await queue.enqueueReport('owner-a', report);
  assert.equal(JSON.parse(data.get('disasterlink.reportQueue.v2.owner-a')!)[0]?.ownerId, 'owner-a');
  assert.equal((await queue.getPendingReports('owner-a')).length, 1);
  assert.equal((await queue.getPendingReports('owner-b')).length, 0);
  assert.equal(await queue.getQueuedReport('owner-b', report.id), null);
  await queue.enqueueReport('owner-b', { ...report, title: 'Second report with the same ID' });
  await queue.markQueuedReportSynced('owner-a', report.id, '2026-10-30T08:15:00Z');
  assert.equal((await queue.getQueuedReport('owner-a', report.id))?.status, 'synced');
  assert.equal((await queue.getQueuedReport('owner-b', report.id))?.status, 'pending');
  await assert.rejects(queue.enqueueReport('corrupt', report));
  assert.equal(data.get(corruptKey), '{');
  assert.equal(data.get(legacyKey), legacyValue);
});

for (const wrongOwner of [undefined, 'owner-a']) {
  test(`owner-b cannot read, send or mutate a row with ${wrongOwner ? 'a conflicting' : 'no'} owner`, async () => {
    const report = loadQueueRuntime().reports.get('valid')!;
    report.media = [{
      id: 'photo', type: 'photo', localUri: 'file:///synthetic.jpg', mimeType: 'image/jpeg',
      extension: 'jpg', durationSeconds: null, uploadStatus: 'pending',
    }];
    const key = 'disasterlink.reportQueue.v2.owner-b';
    const raw = JSON.stringify([{ ...report, ownerId: wrongOwner }]);
    const data = new Map([[key, raw]]);
    const queue = loadStorageQueue(data);
    const fixture = loadQueueRuntime(true, queue);
    fixture.changeOwner('owner-b');
    await fixture.runtime.flushReportQueue();
    assert.equal(fixture.uploadAuthorizations.length, 0);
    assert.equal(fixture.submittedIds.length, 0);
    assert.equal(fixture.deletedMedia.length, 0);
    assert.equal((await queue.getPendingReports('owner-b')).length, 0);
    assert.equal(await queue.getQueuedReport('owner-b', report.id), null);
    await assert.rejects(queue.updateQueuedReport('owner-b', report.id, { lastError: 'fixture' }));
    await assert.rejects(queue.removeQueuedReport('owner-b', report.id));
    assert.equal(data.get(key), raw);
  });
}

for (const operation of ['sync', 'prune', 'enqueue'] as const) {
  test(`${operation} preserves a mixed queue containing an unsupported row`, async () => {
    const report = loadQueueRuntime().reports.get('valid')!;
    const key = 'disasterlink.reportQueue.v2.owner-b';
    const raw = JSON.stringify([
      { ...report, ownerId: 'owner-b' },
      { ...report, id: 'damaged', ownerId: 'owner-b', status: 'unknown' },
    ], null, 2);
    const data = new Map([[key, raw]]);
    const queue = loadStorageQueue(data);
    const actions = {
      sync: () => queue.markQueuedReportSynced('owner-b', report.id, report.createdAt),
      prune: () => queue.pruneSyncedReportHistory('owner-b'),
      enqueue: () => queue.enqueueReport('owner-b', { ...report, id: 'new' }),
    };
    await assert.rejects(actions[operation]());
    assert.equal(data.get(key), raw);
  });
}

test('queue updates reject owner and retry ID overrides but accept delivery errors', async () => {
  const report = loadQueueRuntime().reports.get('valid')!;
  const key = 'disasterlink.reportQueue.v2.owner-b';
  const data = new Map<string, string>();
  const queue = loadStorageQueue(data);
  await queue.enqueueReport('owner-b', report);
  const original = data.get(key);
  for (const override of [{ id: 'replacement' }, { ownerId: 'owner-a' }]) {
    const patch = { lastError: 'fixture', ...override };
    await assert.rejects(queue.updateQueuedReport('owner-b', report.id, patch));
    assert.equal(data.get(key), original);
  }
  await queue.updateQueuedReport('owner-b', report.id, { lastError: 'fixture' });
  assert.equal((await queue.getQueuedReport('owner-b', report.id))?.lastError, 'fixture');
});
