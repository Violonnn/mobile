import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import { isOutsideCoverageError, readEdgeFunctionErrorCode, readEdgeFunctionErrorMessage } from '../lib/edgeFunctionErrors.ts';
import * as mediaPolicy from '../lib/mediaPolicy.ts';
import * as uuid from '../lib/uuid.ts';
import type { QueuedMedia, QueuedReport } from '../lib/reportQueue';

function loadModule(path: string, dependencies: Record<string, unknown>, globals = {}): Record<string, unknown> {
  const compiled = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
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
  let online = true;
  let activeOwner = 'reporter';
  let onReadPending: (() => void) | undefined;
  let onUpload: (() => void) | undefined;
  let onSubmit: (() => string | void) | undefined;
  let authChanged: ((event: string, session: { user: { id: string } } | null) => void) | undefined;
  const uploadAuthorizations: (string | null)[] = [];
  const deletedMedia: string[] = [];
  const timerCallbacks = new Map<number, () => void>();
  let nextTimerId = 0;
  const dependencies: Record<string, unknown> = {
    'react-native': { AppState: { addEventListener: () => ({ remove() {} }) } },
    '@react-native-community/netinfo': { __esModule: true, default: { fetch: async () => ({ isConnected: online, isInternetReachable: online }) } },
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
      const receipt = onSubmit?.() ?? id;
      if (id === 'outside') return {
        error: new Error(failWithCoverage ? 'Rejected' : 'Network request failed'),
        response: failWithCoverage ? new Response(JSON.stringify({ code: 'outside_coverage', error: 'Outside coverage. Not sent to any office.' }), { status: 422 }) : undefined,
      };
      return { data: { reportId: receipt }, error: null };
    } } } },
    './auth': { getActiveSession: async () => ({ user: { id: activeOwner }, access_token: `token-for-${activeOwner}` }) },
    './edgeFunctionErrors': { isOutsideCoverageError, readEdgeFunctionErrorCode, readEdgeFunctionErrorMessage },
    './reportMedia': {
      deletePersistedReportMedia(media: QueuedMedia) { deletedMedia.push(media.id); },
      isTransientMediaUploadError: (message: string) => message.includes('Network'),
      uploadReportMedia: async ({ getUploadAuthorization }: { getUploadAuthorization: () => Promise<string | null> }) => {
        const authorization = await getUploadAuthorization();
        uploadAuthorizations.push(authorization);
        await onUpload?.();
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
      resumeQueueCleanup: async (ownerId: string, remove: (media: QueuedMedia) => void) => {
        if (ownerId !== 'reporter') return;
        for (const row of reports.values()) {
          if (row.status === 'synced') row.media.splice(0).forEach(remove);
        }
      },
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
    Date, Error, console,
  });
  return {
    reports, submittedIds, submittedBodies, submittedAuthorizations, timerCallbacks, uploadAuthorizations, deletedMedia,
    setOnline(value: boolean) { online = value; },
    changeOwner(ownerId: string) {
      activeOwner = ownerId;
      authChanged?.('SIGNED_IN', { user: { id: ownerId } });
    },
    whenReadingQueue(callback?: () => void) { onReadPending = callback; },
    duringUpload(callback?: () => void) { onUpload = callback; },
    duringSubmission(callback?: () => string | void) { onSubmit = callback; },
    runtime: runtimeExports as unknown as { flushReportQueue: (owner?: string, manualId?: string) => Promise<void> },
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
  await fixture.runtime.flushReportQueue('reporter', 'outside');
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
    './uuid': uuid,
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

function loadStorageQueue(data: Map<string, string>, failReferences = () => false) {
  return loadModule('../lib/reportQueue.ts', {
    '@react-native-async-storage/async-storage': {
      getAllKeys: async () => {
        if (failReferences()) throw new Error('reference read failed');
        return [...data.keys()];
      },
      multiGet: async (keys: string[]) => keys.map(key => [key, data.get(key) ?? null]),
      removeItem: async (key: string) => { data.delete(key); },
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

function photoReport(): QueuedReport {
  return {
    ...loadQueueRuntime().reports.get('valid')!,
    media: [{
      id: 'photo', type: 'photo', localUri: 'file:///synthetic.jpg', mimeType: 'image/jpeg',
      extension: 'jpg', durationSeconds: null, uploadStatus: 'pending',
    }],
  };
}

for (const priorFailure of [false, true]) {
  test('enqueue during blocked upload drains once, prior failure: ' + priorFailure, async () => {
    const queue = loadStorageQueue(new Map());
    const fixture = loadQueueRuntime(false, queue);
    const report = photoReport();
    const priorIds = priorFailure ? ['outside'] : [];
    if (priorFailure) {
      await queue.enqueueReport('reporter', { ...report, id: 'outside', media: [], createdAt: '2026-10-30T08:00:00Z' });
    }
    await queue.enqueueReport('reporter', report);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.duringUpload(async () => {
      started.resolve();
      await release.promise;
    });
    const worker = fixture.runtime.flushReportQueue();
    await started.promise;
    await queue.enqueueReport('reporter', { ...report, id: 'later', media: [] });
    await fixture.runtime.flushReportQueue('reporter');
    assert.deepEqual(fixture.submittedIds, priorIds);
    release.resolve();
    await worker;
    assert.deepEqual(fixture.submittedIds, [...priorIds, 'valid', 'later']);
    assert.equal(fixture.timerCallbacks.size, priorFailure ? 1 : 0);
    assert.deepEqual(fixture.deletedMedia, ['photo']);
  });
}

for (const boundary of ['upload checkpoint', 'lost response', 'wrong receipt', 'receipt write', 'cleanup'] as const) {
  test('restart after ' + boundary + ' preserves operation identity and evidence', async () => {
    const data = new Map<string, string>();
    const queue = loadStorageQueue(data);
    await queue.enqueueReport('reporter', photoReport());
    const fail = async (): Promise<never> => { throw new Error('Network interrupted'); };
    const fixture = loadQueueRuntime(true, {
      ...queue,
      markMediaUploaded: boundary === 'upload checkpoint' ? fail : queue.markMediaUploaded,
      markQueuedReportSynced: boundary === 'receipt write' ? fail : queue.markQueuedReportSynced,
      pruneSyncedReportHistory: boundary === 'cleanup' ? fail : queue.pruneSyncedReportHistory,
    });
    if (boundary === 'wrong receipt') fixture.duringSubmission(() => 'unrelated');
    if (boundary === 'lost response') fixture.duringSubmission(() => { throw new Error('Network timeout'); });
    await fixture.runtime.flushReportQueue();
    const reloaded = loadStorageQueue(data);
    const stored = await reloaded.getQueuedReport('reporter', 'valid');
    assert.equal(stored?.status, boundary === 'cleanup' ? 'synced' : 'pending');
    assert.deepEqual(fixture.deletedMedia, boundary === 'cleanup' ? ['photo'] : []);
    const retry = loadQueueRuntime(true, reloaded);
    await retry.runtime.flushReportQueue();
    assert.deepEqual(retry.submittedIds, boundary === 'cleanup' ? [] : ['valid']);
    assert.equal(retry.uploadAuthorizations.length, boundary === 'upload checkpoint' ? 1 : 0);
    assert.equal((await reloaded.getQueuedReport('reporter', 'valid'))?.status, 'synced');
    assert.deepEqual([...fixture.deletedMedia, ...retry.deletedMedia], ['photo']);
  });
}

test('automatic retries stop after the backoff reaches its ceiling', async () => {
  const fixture = loadQueueRuntime(false);
  await fixture.runtime.flushReportQueue();
  for (let i = 0; i < 6; i++) {
    const [timer] = fixture.timerCallbacks;
    if (!timer) break;
    fixture.timerCallbacks.delete(timer[0]);
    timer[1]();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(fixture.timerCallbacks.size, 0);
  assert.equal(fixture.submittedIds.filter(id => id === 'outside').length, 6);
});

test('connectivity loss retains media and terminal rejection survives owner restart', async () => {
  const data = new Map<string, string>();
  const queue = loadStorageQueue(data);
  await queue.enqueueReport('reporter', { ...photoReport(), id: 'outside' });
  const fixture = loadQueueRuntime(true, queue);
  fixture.setOnline(false);
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.uploadAuthorizations, []);
  assert.ok((await queue.getQueuedReport('reporter', 'outside'))?.deliveryDelayedAt);
  fixture.setOnline(true);
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, ['outside']);
  assert.deepEqual(fixture.deletedMedia, []);
  const reload = loadStorageQueue(data);
  await reload.pruneSyncedReportHistory('reporter', 0);
  const restart = loadQueueRuntime(true, reload);
  await restart.runtime.flushReportQueue();
  assert.deepEqual(restart.submittedIds, []);
  assert.equal(restart.timerCallbacks.size, 0);
  const retained = await reload.getQueuedReport('reporter', 'outside');
  assert.equal(retained?.terminalErrorCode, 'outside_coverage');
  assert.equal(retained?.media[0].localUri, 'file:///synthetic.jpg');
});

test('storage failures preserve both rows and the mutation chain recovers', async () => {
  const report = photoReport();
  const original = JSON.stringify([{ ...report, ownerId: 'owner' }, { ...report, ownerId: 'owner', id: 'second', media: [] }]);
  let bytes = original;
  let fault = 'read';
  let writes = 0;
  const queue = loadModule('../lib/reportQueue.ts', {
    '@react-native-async-storage/async-storage': {
      getItem: async () => {
        if (fault === 'read') throw new Error('unavailable');
        return bytes;
      },
      setItem: async (_key: string, value: string) => {
        writes++;
        if (fault === 'write') throw new Error('full');
        bytes = value;
      },
    },
  }) as unknown as typeof import('../lib/reportQueue');
  const add = () => queue.enqueueReport('owner', { ...report, id: 'third', media: [] });
  for (const damaged of [original, '{', '{"version":3}', original.replace('08:01:00Z', 'broken'),
    original.replace('10.25', '100'), original.replace('second', 'valid'), original.replace('pending', 'unknown')]) {
    bytes = damaged;
    await assert.rejects(add());
    await assert.rejects(queue.updateQueuedReport('owner', 'valid', { lastError: 'failed' }));
    await assert.rejects(queue.pruneSyncedReportHistory('owner'));
    assert.equal(writes, 0);
    assert.equal(bytes, damaged);
    fault = '';
  }
  bytes = original;
  fault = 'write';
  await assert.rejects(add());
  assert.equal(bytes, original);
  fault = '';
  await add();
  assert.equal((await queue.getPendingReports('owner')).length, 3);
});

test('an operation ID cannot replace evidence or reopen an existing receipt', async () => {
  const queue = loadStorageQueue(new Map());
  const report = photoReport();
  await queue.enqueueReport('owner', report);
  await queue.markQueuedReportSynced('owner', report.id, report.createdAt);
  await assert.rejects(queue.enqueueReport('owner', { ...report, media: [] }));
  assert.equal((await queue.getQueuedReport('owner', report.id))?.status, 'synced');
});

test('offline cold start and expired directory never authorize routing', async () => {
  let now = 1000;
  let offline = false;
  const supabase = {
    auth: { getSession: () => ({ data: { session: { user: { id: 'owner' } } } }) },
    rpc: () => ({ error: { message: 'offline' } }),
    from: () => ({ select: () => ({ order: () => offline
      ? { error: { message: 'offline' } }
      : { data: [{ id: 'route', name: 'Fixture' }] } }) }),
  };
  const loadDirectory = () => loadModule('../lib/barangays.ts', { './offlineIntake': { rememberDirectory: async () => {} }, './supabase': { supabase } },
    { Date: { now: () => now } }) as unknown as typeof import('../lib/barangays');
  const directory = loadDirectory();
  assert.equal((await directory.fetchBarangays()).barangays.length, 1);
  offline = true;
  assert.equal((await directory.fetchBarangays()).barangays.length, 1);
  assert.equal((await loadDirectory().fetchBarangays()).error, 'offline');
  now += 12 * 60 * 60 * 1000;
  assert.equal((await directory.fetchBarangays()).error, 'offline');
  now = 1;
  assert.equal((await directory.fetchBarangays()).error, 'offline');
  const portal = loadModule('../lib/portalAccess.ts', {
    '@react-native-community/netinfo': { fetch: async () => ({ isConnected: false }) },
    './offlineIntake': { draftDirectory: async () => null, rememberResident: async () => {} },
    './supabase': { supabase }, './officialRegistration': {},
    './adminInvitePolicy': { isAuthorizationFailure: () => false },
  }) as unknown as typeof import('../lib/portalAccess');
  assert.equal((await portal.checkPortalDestination('owner')).status, 'unavailable');
  assert.equal((await portal.checkPortalDestination('other')).status, 'denied');
});

for (const kind of ['photo', 'video'] as const) {
  test('interrupted ' + kind + ' preparation preserves original draft bytes', async () => {
    const files = new Set(['camera', 'other-draft']);
    class Directory {
      uri = 'file:///drafts/';
      create() {}
    }
    class File {
      uri: string;
      size = 1;
      constructor(parent: Directory | string, name: string) {
        this.uri = typeof parent === 'string' ? parent : parent.uri + name;
      }
      get exists() { return files.has(this.uri); }
      copy(destination: File) { files.add(destination.uri); }
      delete() { files.delete(this.uri); }
    }
    const interrupt = () => { throw new Error('interrupted'); };
    const capture = loadModule('../lib/reportMedia.ts', {
      'expo-image-picker': {
        getCameraPermissionsAsync: () => ({ granted: true }),
        UIImagePickerControllerQualityType: { Medium: 1 },
        launchCameraAsync: () => ({ assets: [{ uri: 'camera', width: 50, height: 50, duration: 1000 }] }),
      },
      'expo-file-system': { Directory, File, Paths: { document: 'fixture' } },
      'expo-image-manipulator': { manipulateAsync: interrupt, SaveFormat: { JPEG: 'jpeg' } },
      'expo-video-thumbnails': { getThumbnailAsync: interrupt },
      './permissions': {}, './mediaPolicy': mediaPolicy, './supabase': {}, './uuid': { randomUuid: () => 'capture' },
    }) as unknown as typeof import('../lib/reportMedia');
    const ledger = new Map<string, string>();
    const queue = loadStorageQueue(ledger);
    const reserve = (item: QueuedMedia | Omit<QueuedMedia, 'uploadStatus'>) => queue.trackCapture('reporter', item);
    const result = await (kind === 'photo' ? capture.captureReportPhoto(reserve) : capture.captureReportVideo(reserve));
    assert.equal(result.media, null);
    assert.ok(result.error);
    assert.deepEqual([...files], ['camera', 'other-draft', 'file:///drafts/capture-original.' + (kind === 'photo' ? 'jpg' : 'mp4')]);
    const restart = loadStorageQueue(ledger);
    const [item] = await restart.interruptedCaptures('reporter');
    assert.ok(files.has(item.localUri));
    assert.equal(capture.deletePersistedReportMedia({ ...item, localUri: 'camera' }), false);
    await restart.discardCapture('reporter', item.id, capture.deletePersistedReportMedia);
    assert.deepEqual([...files], ['camera', 'other-draft']);
  });
}

test('official queue distinguishes incomplete metadata, partial signing and verified zero on retry', async () => {
  const rows = [
    { report_id: 'a', id: '1', type: 'photo', storage_path: 'private' },
    { report_id: 'b', id: '2', type: 'video', thumbnail_storage_path: 'poster' },
    { report_id: 'a', id: '3', type: 'photo', thumbnail_storage_path: 'thumb' },
    { report_id: 'a', id: '4', type: 'photo', thumbnail_storage_path: 'extra' },
    { report_id: 'c', id: '5', type: 'photo', storage_path: 'private' },
  ];
  let reads = 0;
  let signs = 0;
  const query = {
    select(_fields: string, options: { count: string }) {
      assert.equal(options.count, 'exact');
      return this;
    },
    in() { return this; },
    order(column: string) {
      assert.equal(column, 'position');
      reads++;
      if (reads === 1) return { data: null, error: { message: 'offline' } };
      if (reads === 2) return { data: rows.slice(0, 1), count: rows.length };
      if (reads === 5) return { error: { message: 'missing thumbnail_storage_path' } };
      if (reads === 6) return { data: [rows[0]], count: 1 };
      return { data: rows, count: rows.length };
    },
  };
  const official = loadModule('../lib/officialReports.ts', {
    'react-native': {}, './supabase': { supabase: { from: () => query } },
    './auth': {}, './reports': {}, './invites': {}, './incidentTypes': {}, './schemaCompatibility': {},
    './reportPublication': {}, './reportLifecycle': {}, './incidentCases': {}, './uuid': uuid,
    './mediaUrlCache': { resolveSignedMediaUrls: async ({ storagePaths }: { storagePaths: string[] }) => {
      if (!storagePaths.length) return { urls: new Map() };
      signs++;
      assert.deepEqual([...storagePaths], ['thumb', 'poster']);
      const urls = new Map([['poster', 'video-preview']]);
      if (signs > 1) urls.set('thumb', 'photo-preview');
      return { urls };
    } },
  }) as unknown as typeof import('../lib/officialReports');
  const fetch = () => official.fetchQueueMedia(['a', 'b', 'c', 'empty']);
  assert.equal((await fetch()).counts, null);
  assert.equal((await fetch()).counts, null);
  const partial = await fetch();
  assert.equal(partial.counts?.get('a'), 3);
  assert.equal(partial.counts?.get('empty'), 0);
  assert.equal(partial.thumbnails.get('a')?.thumbnailUrl, null);
  assert.equal(partial.thumbnails.get('b')?.thumbnailUrl, 'video-preview');
  assert.equal(partial.thumbnails.get('c')?.thumbnailUrl, null);
  assert.equal((await fetch()).thumbnails.get('a')?.thumbnailUrl, 'photo-preview');
  assert.equal(reads, 4);
  const legacy = await fetch();
  assert.equal(legacy.counts?.get('a'), 1);
  assert.equal(legacy.thumbnails.get('a')?.thumbnailUrl, null);
  assert.equal(reads, 6);
});

test('workflow queue distinguishes missing or malformed metadata from a confirmed empty page', async () => {
  let result: unknown = null;
  const counts = { unverified: 0, verified: 0, escalated: 0, resolved: 0, closed: 0, total: 0 };
  const official = loadModule('../lib/officialReports.ts', {
    'react-native': {}, './supabase': { supabase: { rpc: async () => ({ data: result, error: null }) } },
    './auth': {}, './reports': {}, './invites': { formatInviteKind: () => 'MDRRMO' }, './incidentTypes': {},
    './schemaCompatibility': {}, './reportPublication': {}, './reportLifecycle': {}, './incidentCases': {},
    './mediaUrlCache': {}, './uuid': uuid,
  }) as unknown as typeof import('../lib/officialReports');
  const scope = { role: 'officer', barangay_id: null, barangay_name: null, email: 'test@example.test' } as const;
  const load = () => official.fetchOfficialReportQueue(scope, { queue: 'map_municipal_requests' });
  assert.ok((await load()).error);
  result = { ids: [], counts: { total: 0 } };
  assert.ok((await load()).error);
  result = { ids: ['invalid'], counts };
  assert.ok((await load()).error);
  result = { ids: [], counts };
  const confirmed = await load();
  assert.equal(confirmed.error, null);
  assert.equal(confirmed.counts.total, 0);
});

test('resident map rejects malformed rows, foreign detail responses and missing coordinates', async () => {
  let data: unknown;
  const query = {
    select: () => query, order: () => query, eq: () => query,
    range: async () => ({ data, error: null }), maybeSingle: async () => ({ data, error: null }),
  };
  const reports = loadModule('../lib/reports.ts', {
    './supabase': { supabase: { from: () => query } }, './validation/name': {},
    './auth': { getActiveSession: async () => ({ user: { id: 'resident-a' } }) }, './reportMedia': {},
    './reportQueue': {}, './reportQueueFlush': {}, './profile': {}, './incidentTypes': {},
    './schemaCompatibility': { isProfilePhotoSchemaMissing: () => false }, './mediaUrlCache': {},
    '../styles/theme': { colors: {} }, './reportLifecycle': {}, './reportPresentation': {},
  }) as unknown as typeof import('../lib/reports');
  data = [{ reporter_id: 'resident-a' }];
  assert.ok((await reports.fetchMapReports({ includePending: false })).error);
  data = { id: 'report-a', reporter_id: 'resident-b', latitude: 10, longitude: 120 };
  assert.equal((await reports.fetchMapReportById('report-a', { ownOnly: true })).report, null);
  data = { id: 'report-a', reporter_id: 'resident-a', latitude: null, longitude: null };
  assert.match((await reports.fetchMapReportById('report-a', { ownOnly: true })).error ?? '', /invalid location/);
});

test('report UUID generation keeps both the platform and client-compatible paths', () => {
  const expected = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const native = loadModule('../lib/uuid.ts', {}, { crypto: { randomUUID: () => expected } }) as typeof uuid;
  const fallback = loadModule('../lib/uuid.ts', {}, { Math: { floor: Math.floor, random: () => 0.625 } }) as typeof uuid;
  assert.equal(native.randomUuid(), expected);
  assert.equal(fallback.randomUuid(), expected);
  assert.equal(uuid.isUuid(expected.toUpperCase()), true);
  assert.equal(uuid.isUuid(` ${expected}`), false);
});

test('resident and official media keep the same photo and duration limits and different evidence requirements', () => {
  const shared = { './permissions': {}, './mediaPolicy': mediaPolicy, './supabase': {}, './uuid': uuid };
  const resident = loadModule('../lib/reportMedia.ts', {
    ...shared, 'expo-image-picker': {}, 'expo-file-system': {}, 'expo-image-manipulator': {}, 'expo-video-thumbnails': {},
  }) as typeof import('../lib/reportMedia');
  const official = loadModule('../lib/officialReportSubmit.ts', {
    ...shared, './auth': {}, './reportPublication': {}, './edgeFunctionErrors': {}, './reportMedia': resident,
  }) as typeof import('../lib/officialReportSubmit');
  const media = (type: 'photo' | 'video', durationSeconds: number | null = null) => ({
    id: 'synthetic', type, durationSeconds, localUri: 'file:///synthetic', mimeType: 'synthetic', extension: 'synthetic',
  });
  assert.ok(resident.validateCapturedMedia([]));
  assert.equal(official.validateOptionalOfficialMedia([]), null);
  for (const validate of [resident.validateCapturedMedia, official.validateOptionalOfficialMedia]) {
    assert.equal(validate(Array(3).fill(media('photo'))), null);
    assert.match(validate(Array(4).fill(media('photo'))) ?? '', /3 photos/);
    assert.equal(validate([media('video', 29), media('video', 1)]), null);
    assert.match(validate([media('video', 29), media('video', 2)]) ?? '', /30 seconds/);
  }
});

test('a stale flush request cannot displace a second owner during upload', async () => {
  const queue = loadStorageQueue(new Map());
  await queue.enqueueReport('reporter', photoReport());
  await queue.enqueueReport('other', { ...photoReport(), id: 'second', media: [] });
  const fixture = loadQueueRuntime(true, queue);
  fixture.duringUpload(() => {
    fixture.changeOwner('other');
    void fixture.runtime.flushReportQueue('other');
    void fixture.runtime.flushReportQueue('reporter');
  });
  await fixture.runtime.flushReportQueue('reporter');
  assert.deepEqual(fixture.submittedIds, ['second']);
  assert.deepEqual(fixture.submittedAuthorizations, ['Bearer token-for-other']);
  assert.equal((await queue.getQueuedReport('reporter', 'valid'))?.status, 'pending');
  assert.deepEqual(fixture.deletedMedia, []);
});

test('contradictory receipt cannot report success or disappear behind twenty receipts', async () => {
  const row = { ...photoReport(), ownerId: 'reporter', status: 'synced', media: [] };
  const bytes = JSON.stringify([{ ...row, terminalErrorCode: 'outside_coverage' },
    ...Array.from({ length: 20 }, (_, i) => ({ ...row, id: String(i), syncedAt: '2026-12-20T00:00:00Z' }))]);
  const data = new Map([['disasterlink.reportQueue.v2.reporter', bytes]]);
  let writes = 0;
  data.set = () => { writes++; return data; };
  const queue = loadStorageQueue(data);
  assert.equal(await queue.getQueuedReport('reporter', row.id), null);
  await assert.rejects(queue.pruneSyncedReportHistory('reporter'));
  await assert.rejects(queue.enqueueReport('reporter', { ...photoReport(), id: 'new' }));
  await assert.rejects(queue.updateQueuedReport('reporter', row.id, {}));
  assert.equal(writes, 0);
});

test('enqueue cannot spend another operation retry budget or bypass backoff', async () => {
  const f = loadQueueRuntime(false);
  f.reports.delete('valid');
  await f.runtime.flushReportQueue('reporter');
  for (let i = 0; i < 5; i++) {
    await f.runtime.flushReportQueue('reporter');
    assert.equal(f.submittedIds.length, i + 1);
    const [[key, fire]] = f.timerCallbacks;
    f.timerCallbacks.delete(key);
    fire();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  f.reports.set('valid', { ...photoReport(), media: [] });
  f.duringSubmission(() => { throw new Error('Network timeout'); });
  await f.runtime.flushReportQueue('reporter');
  assert.equal(f.submittedIds.filter(id => id === 'outside').length, 6);
  assert.equal(f.timerCallbacks.size, 1);
});

test('receipt and confirmed discard survive deletion interruption without resending', async () => {
  for (const rejected of [true, false]) {
    const data = new Map<string, string>();
    const queue = loadStorageQueue(data);
    const row = photoReport();
    await queue.enqueueReport('reporter', row);
    if (rejected) {
      await queue.updateQueuedReport('reporter', row.id, { terminalErrorCode: 'outside_coverage' });
      await queue.resumeQueueCleanup('reporter', () => assert.fail('no consent'));
      await queue.discardRejected('reporter', row.id);
    } else {
      await queue.markQueuedReportSynced('reporter', row.id, row.createdAt);
    }
    await queue.pruneSyncedReportHistory('reporter', 0);
    await queue.resumeQueueCleanup('reporter', () => false);
    assert.ok((await queue.getQueuedReport('reporter', row.id))?.cleanupPending);
    const restart = loadQueueRuntime(true, loadStorageQueue(data));
    await restart.runtime.flushReportQueue();
    assert.deepEqual(restart.submittedIds, []);
    assert.deepEqual(restart.deletedMedia, ['photo']);
    assert.equal((await queue.getQueuedReport('reporter', row.id))?.status, rejected ? undefined : 'synced');
  }
});

test('capture recovery isolates owners and preserves references on cancellation or interruption', async () => {
  const data = new Map<string, string>();
  const queue = loadStorageQueue(data);
  const media = photoReport().media[0];
  await queue.trackCapture('reporter', media);
  assert.equal((await queue.interruptedCaptures('other')).length, 0);
  await queue.discardCapture('other', media.id, () => assert.fail('wrong owner'));
  await queue.discardCapture('reporter', media.id, () => false);
  const restart = loadStorageQueue(data);
  assert.equal((await restart.interruptedCaptures('reporter')).length, 1);
  let completed = 0;
  await restart.interruptedCaptures('reporter', () => { completed++; return true; });
  assert.equal(completed, 1);
  assert.equal((await restart.interruptedCaptures('reporter')).length, 0);
  await restart.trackCapture('reporter', media);
  await restart.enqueueReport('other', photoReport());
  await restart.discardCapture('reporter', media.id, () => assert.fail('shared'));
  assert.equal((await restart.interruptedCaptures('reporter')).length, 1);
});

test('offline form independently expires resident and directory proof and rejects corrupt or revoked state', async () => {
  let time = 100;
  const data = new Map<string, string>();
  const load = () => loadModule('../lib/offlineIntake.ts', {
    '@react-native-async-storage/async-storage': {
      getItem: async (key: string) => data.get(key) ?? null,
      setItem: async (key: string, value: string) => { data.set(key, value); },
    },
  }, { Date: { now: () => time } }) as unknown as typeof import('../lib/offlineIntake');
  const route = { id: '00000000-0000-4000-8000-000000000001', name: 'Fixture' };
  const intake = load();
  await intake.rememberResident('a', true);
  assert.equal(await intake.draftDirectory('a'), null);
  time++;
  await intake.rememberDirectory([route]);
  assert.equal((await load().draftDirectory('a'))?.length, 1);
  assert.equal(await load().draftDirectory('b'), null);
  time = 99;
  assert.equal(await intake.draftDirectory('a'), null);
  time = 100 + 43_200_000;
  assert.equal(await intake.draftDirectory('a'), null);
  await intake.rememberResident('a', true);
  assert.equal((await intake.draftDirectory('a'))?.length, 1);
  time++;
  assert.equal(await intake.draftDirectory('a'), null);
  await intake.rememberDirectory([route]);
  await intake.rememberResident('a', false);
  assert.equal(await intake.draftDirectory('a'), null);
  await intake.rememberResident('a', true);
  data.set('disasterlink.directory.v1', '{');
  assert.equal(await intake.draftDirectory('a'), null);
});

test('owner-bound offline draft needs explicit confirmation after restart and delivers once', async () => {
  const data = new Map<string, string>();
  const draft = { ...photoReport(), status: 'draft' as const, draftRouteName: 'Old route', barangayId: 'old',
    addressText: 'Old route (Behind the library)', draftLocationNote: 'Behind the library',
    showReporterName: false, showReporterAvatar: true, allowExactLocation: false };
  await loadStorageQueue(data).enqueueReport('reporter', draft);
  const queue = loadStorageQueue(data);
  const fixture = loadQueueRuntime(true, queue);
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, []);
  assert.equal((await queue.localDrafts('other')).length, 0);
  const route = { id: 'new', name: 'New route' };
  await assert.rejects(queue.confirmLocalDraft('other', draft.id, route));
  await queue.confirmLocalDraft('reporter', draft.id, route);
  await assert.rejects(queue.confirmLocalDraft('reporter', draft.id, route));
  await fixture.runtime.flushReportQueue();
  await fixture.runtime.flushReportQueue();
  assert.deepEqual(fixture.submittedIds, ['valid']);
  assert.equal(fixture.submittedBodies[0].barangayId, 'new');
  assert.equal(fixture.submittedBodies[0].addressText, 'New route (Behind the library)');
  assert.equal(fixture.submittedBodies[0].showReporterName, false);
  assert.equal(fixture.submittedBodies[0].showReporterAvatar, true);
  assert.equal(fixture.submittedBodies[0].allowExactLocation, false);
  assert.equal((await queue.localDrafts('reporter')).length, 0);
});

for (const interruption of ['storage', 'lost reply', 'offline'] as const) {
  test('second enqueue during upload with ' + interruption + ' survives without a concurrent send', async () => {
    const data = new Map<string, string>();
    const queue = loadStorageQueue(data);
    const first = photoReport();
    await queue.enqueueReport('reporter', first);
    const f = loadQueueRuntime(true, {
      ...queue,
      markMediaUploaded: interruption === 'storage'
        ? async () => { throw new Error('full'); } : queue.markMediaUploaded,
    });
    f.duringUpload(async () => {
      await queue.enqueueReport('reporter', { ...first, id: 'next', media: [] });
      if (interruption === 'offline') f.setOnline(false);
      await f.runtime.flushReportQueue('reporter');
      assert.deepEqual(f.submittedIds, []);
    });
    if (interruption === 'lost reply') f.duringSubmission(() => {
      f.duringSubmission();
      throw new Error('Network timeout');
    });
    await f.runtime.flushReportQueue('reporter');
    if (interruption === 'offline') {
      assert.ok((await queue.getQueuedReport('reporter', 'next'))?.deliveryDelayedAt);
      f.setOnline(true);
      await f.runtime.flushReportQueue('reporter');
    }
    assert.equal(f.submittedIds.filter(id => id === 'next').length, 1);
    const restart = loadQueueRuntime(true, loadStorageQueue(data));
    await restart.runtime.flushReportQueue('reporter');
    assert.deepEqual(restart.submittedIds, interruption === 'offline' ? [] : ['valid']);
    assert.equal(restart.timerCallbacks.size, 0);
    assert.deepEqual([...f.deletedMedia, ...restart.deletedMedia], ['photo']);
  });
}

test('a failed cleanup reference scan preserves the receipt while fresh work delivers', async () => {
  const data = new Map<string, string>();
  let fail = true;
  const queue = loadStorageQueue(data, () => fail);
  const old = photoReport();
  await queue.enqueueReport('reporter', old);
  await queue.markQueuedReportSynced('reporter', old.id, old.createdAt);
  await queue.enqueueReport('reporter', { ...old, id: 'fresh', media: [] });
  const fixture = loadQueueRuntime(true, queue);
  await fixture.runtime.flushReportQueue('reporter');
  assert.deepEqual(fixture.submittedIds, ['fresh']);
  assert.deepEqual(fixture.deletedMedia, []);
  assert.equal((await queue.getQueuedReport('reporter', old.id))?.cleanupPending, 'receipt');
  fail = false;
  await fixture.runtime.flushReportQueue('reporter');
  assert.deepEqual(fixture.submittedIds, ['fresh']);
  assert.deepEqual(fixture.deletedMedia, ['photo']);
  assert.equal(fixture.timerCallbacks.size, 0);
});

test('rerouting an old draft requires explicit review of combined location text', async () => {
  const data = new Map<string, string>();
  const original = loadStorageQueue(data);
  const draft = { ...photoReport(), status: 'draft' as const,
    draftRouteName: 'Old route', barangayId: 'old', addressText: 'Old route (Near the school)' };
  await original.enqueueReport('reporter', draft);
  const queue = loadStorageQueue(data);
  const route = { id: 'new', name: 'New route' };
  await assert.rejects(queue.confirmLocalDraft('reporter', draft.id, route));
  assert.equal((await queue.localDrafts('reporter'))[0].addressText, draft.addressText);
  await queue.confirmLocalDraft('reporter', draft.id, route, 'Near the school');
  const worker = loadQueueRuntime(true, queue);
  await worker.runtime.flushReportQueue();
  assert.deepEqual(worker.submittedIds, [draft.id]);
  assert.equal(worker.submittedBodies[0].addressText, 'New route (Near the school)');
});

type Rendered = { type: unknown; props: Record<string, unknown>; children: unknown[] };
function mountFixture(path: string, dependencies: Record<string, unknown>, stateful = true) {
  const state: unknown[] = [];
  const effects = new Map<number, { dependencies?: readonly unknown[]; cleanup?: () => void }>();
  const pendingEffects: (() => void)[] = [];
  let cursor = 0;
  const react = {
    useState(value: unknown) {
      const index = cursor++;
      if (!(index in state)) state[index] = value;
      return [state[index], (update: unknown) => {
        state[index] = typeof update === 'function' ? update(state[index]) : update;
      }];
    },
    useRef(value: unknown) {
      const index = cursor++;
      if (!(index in state)) state[index] = { current: value };
      return state[index];
    },
    useCallback(callback: unknown) {
      return callback;
    },
    useEffect(effect: () => void | (() => void), dependencies?: readonly unknown[]) {
      const index = cursor++;
      if (!stateful) return;
      const previous = effects.get(index);
      if (dependencies && dependencies.length === previous?.dependencies?.length &&
        dependencies.every((value, i) => Object.is(value, previous.dependencies?.[i]))) return;
      pendingEffects.push(() => {
        previous?.cleanup?.();
        effects.set(index, { dependencies, cleanup: effect() || undefined });
      });
    },
    Fragment: 'Fragment',
    createElement(type: unknown, props: object | null, ...children: unknown[]): unknown {
      return typeof type === 'function' ? type(props) : { type, props: props ?? {}, children };
    },
  };
  const module = loadModule(path, { react, ...dependencies });
  return {
    render(props: object): Rendered {
      cursor = 0;
      const result = (module.default as (props: object) => Rendered)(props);
      for (const effect of pendingEffects.splice(0)) effect();
      return result;
    },
    unmount() {
      effects.forEach(({ cleanup }) => cleanup?.());
      effects.clear();
    },
  };
}

function findNodes(tree: unknown, predicate: (node: Rendered) => boolean): Rendered[] {
  if (Array.isArray(tree)) return tree.flatMap(node => findNodes(node, predicate));
  if (!tree || typeof tree !== 'object' || !('children' in tree)) return [];
  const node = tree as Rendered;
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => findNodes(child, predicate))];
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const press = (node: Rendered) => (node.props.onPress as () => void)();

test('status changes announce once on iOS and use platform status semantics elsewhere', () => {
  const announced: string[] = [];
  const platform = { OS: 'ios' };
  const view = mountFixture('../components/ui/StatusText.tsx', {
    'react-native': { Text: 'Text', Platform: platform, AccessibilityInfo: {
      announceForAccessibility: (message: string) => announced.push(message),
    } },
  });
  view.render({ children: 'Report waiting to send' });
  view.render({ children: 'Report waiting to send' });
  view.render({ children: 'Report sent' });
  assert.deepEqual(announced, ['Report waiting to send', 'Report sent']);
  platform.OS = 'android';
  assert.equal(view.render({ children: 'Report not sent yet' }).props.accessibilityLiveRegion, 'polite');
  platform.OS = 'web';
  assert.equal(view.render({ children: 'Report not sent yet' }).props.role, 'status');
  view.unmount();
});

test('OTP exposes one labeled input and a focus outline while keeping digit cleanup', () => {
  const codes: string[] = [];
  const view = mountFixture('../components/register/OTPInput.tsx', {
    'react-native': { View: 'View', Text: 'Text', TextInput: 'TextInput', Pressable: 'Pressable', StyleSheet: { create: (value: unknown) => value } },
    '../../lib/layout': { getOtpDimensions: () => ({}) },
    '../../styles/screens/register.styles': { registerStyles: {}, registerColors: { primary: 'outline' } },
  });
  const render = () => view.render({ value: '', onChange: (code: string) => codes.push(code) });
  const tree = render();
  const inputs = findNodes(tree, node => node.type === 'TextInput');
  assert.equal(inputs.length, 1);
  const [input] = inputs;
  assert.equal(input.props.accessibilityLabel, 'Six-digit verification code');
  assert.equal(input.props.autoComplete, 'sms-otp');
  assert.equal(findNodes(tree, node => node.type === 'Pressable')[0].props['aria-hidden'], true);
  (input.props.onChangeText as (value: string) => void)('a12-3456-7');
  assert.deepEqual(codes, ['123456']);
  (input.props.onFocus as () => void)();
  assert.equal(findNodes(render(), node => node.props.pointerEvents === 'none').length, 1);
  (input.props.onBlur as () => void)();
  assert.equal(findNodes(render(), node => node.props.pointerEvents === 'none').length, 0);
  view.unmount();
});

function mountSavedEvidence(queue: typeof import('../lib/reportQueue'), worker: ReturnType<typeof loadQueueRuntime>) {
  let session = 'reporter';
  let confirmation: { text: string; onPress?: () => void }[] = [];
  const view = mountFixture('../components/report/SavedEvidence.tsx', {
    'react-native': { View: 'View', Text: 'Text', Pressable: 'Pressable', Alert: {
      alert(_title: string, _message: string, choices: typeof confirmation) { confirmation = choices; },
    } },
    '../../lib/auth': { getActiveSession: async () => ({ user: { id: session } }) },
    '../../lib/reportQueue': queue,
    '../../lib/reportMedia': { deletePersistedReportMedia: () => true,
      persistedReportPreview: (item: QueuedMedia) => item.id === 'missing' ? null : item },
    '../../lib/reportQueueFlush': { ...worker.runtime, onReportQueueChange: () => () => {}, notifyReportQueueChange() {} },
    '../../styles/theme': { colors: {} },
    './SavedDraft': 'SavedDraft', './MediaPreview': 'MediaPreview',
  });
  return { view, switchOwner: () => { session = 'other'; }, options: () => confirmation,
    render: () => view.render({ ownerId: 'reporter', activeIds: [], draftOnly: false }) };
}

test('offline delivery lets the resident leave a queued report safely', () => {
  let continued = false;
  const modal = mountFixture('../components/report/SuccessStep.tsx', {
    'react-native': { View: 'View', Text: 'Text', TouchableOpacity: 'TouchableOpacity', ActivityIndicator: 'Indicator' },
    '@expo/vector-icons': { Ionicons: 'Icon' },
    'react-native-reanimated': { __esModule: true, default: { View: 'AnimatedView' },
      useSharedValue: (value: unknown) => ({ value }), useAnimatedStyle: () => ({}) },
    '../../styles/screens/report.styles': { reportStyles: {}, reportColors: {} },
    '../ui/StatusText': 'StatusText',
  }, false);
  const tree = modal.render({ syncStatus: 'syncing', offline: true, canRetry: true,
    onDone: () => { continued = true; } });
  const [button] = findNodes(tree, node => node.props.accessibilityLabel === 'Continue using the app');
  assert.ok(button, 'the connection loss does not trap the resident in the delivery screen');
  press(button);
  assert.equal(continued, true);
  assert.equal(findNodes(tree, node => node.props.accessibilityLabel === 'Retry sending report').length, 0);
});

test('report access recheck keeps the native modal presented and removes private delivery content', () => {
  const address = { label: 'Synthetic private address' };
  const modal = mountFixture('../components/ui/ReportModal.tsx', {
    'react-native': { Modal: 'Modal', View: 'View', Text: 'Text', Pressable: 'Pressable',
      KeyboardAvoidingView: 'KeyboardAvoidingView', ScrollView: 'ScrollView', ActivityIndicator: 'Indicator',
      Platform: { OS: 'ios' }, useWindowDimensions: () => ({ height: 800, fontScale: 1 }) },
    '@expo/vector-icons': { Ionicons: 'Icon' },
    'react-native-reanimated': { __esModule: true, default: { View: 'AnimatedView' },
      LayoutAnimationConfig: 'LayoutAnimationConfig', SlideInRight: { duration() {} }, FadeOutLeft: { duration() {} } },
    '../../styles/screens/report.styles': { reportStyles: {}, reportColors: {} },
    '../../hooks/useReportFlow': { useReportFlow: () => ({
      step: 'success', queuedReportId: 'pending-report', syncStatus: 'syncing', address, barangays: [],
    }) },
    '../report/SavedEvidence': 'SavedEvidence', '../report/ReportProgress': 'ReportProgress',
    '../report/LocationStep': 'LocationStep', '../report/DetailsStep': 'DetailsStep',
    '../report/AttachmentsStep': 'AttachmentsStep', '../report/SuccessStep': 'SuccessStep',
    '../report/ReviewStep': 'ReviewStep', '../report/ReportBarangayPicker': 'ReportBarangayPicker',
    '../report/OutsideCoverageNotice': 'OutsideCoverageNotice',
  });
  let closed = false;
  const props = { ownerId: 'resident-a', visible: true, onClose: () => { closed = true; } };
  const online = modal.render(props);
  const [sending] = findNodes(online, node => node.type === 'SuccessStep');
  assert.equal(sending.props.address, address);
  assert.equal(online.props.visible, true);

  for (let check = 0; check < 2; check++) {
    const checking = modal.render({ ...props, accessAllowed: false, accessChecking: true });
    assert.equal(checking?.type, online.type, 'the native modal host survives the foreground check');
    assert.equal(checking.props.visible, true);
    assert.deepEqual(findNodes(checking, node => node.type === 'SuccessStep' || node.type === 'ReportBarangayPicker'), []);
    assert.equal(findNodes(checking, node => node.props.accessibilityLabel === 'Checking report access').length, 1);

    const offline = modal.render({ ...props, draftOnly: true });
    const [waiting] = findNodes(offline, node => node.type === 'SuccessStep');
    assert.equal(offline.type, online.type);
    assert.equal(offline.props.visible, true);
    assert.equal(waiting.props.address, address);
    assert.equal(waiting.props.syncStatus, 'syncing');
    assert.equal(waiting.props.offline, true);
    if (check === 1) (waiting.props.onDone as () => void)();
  }
  assert.equal(closed, true);
  assert.equal(modal.render({ ...props, accessAllowed: false }), null);
  modal.unmount();
});

for (const reopened of [false, true]) {
  test('rendered retry recovers an exhausted operation, reopened=' + reopened, async () => {
    const queue = loadStorageQueue(new Map());
    const report = { ...photoReport(), title: 'Flood', media: [] };
    await queue.enqueueReport('reporter', report);
    const worker = loadQueueRuntime(true, queue);
    worker.duringSubmission(() => { throw new Error('Network interrupted'); });
    await worker.runtime.flushReportQueue('reporter');
    for (let i = 0; i < 5; i++) {
      const [[key, fire]] = worker.timerCallbacks;
      worker.timerCallbacks.delete(key);
      fire();
      await settle();
    }
    assert.equal(worker.submittedIds.length, 6);
    assert.equal(worker.timerCallbacks.size, 0);
    await worker.runtime.flushReportQueue('reporter');
    assert.equal(worker.submittedIds.length, 6);
    worker.duringSubmission();
    if (reopened) {
      const saved = mountSavedEvidence(queue, worker);
      saved.render();
      await settle();
      const [button] = findNodes(saved.render(), node => node.props.accessibilityLabel === 'Retry sending Flood');
      press(button);
      await settle();
      saved.view.unmount();
    } else {
      const modal = mountFixture('../components/report/SuccessStep.tsx', {
        'react-native': { View: 'View', Text: 'Text', TouchableOpacity: 'TouchableOpacity', ActivityIndicator: 'Indicator' },
        '@expo/vector-icons': { Ionicons: 'Icon' },
        'react-native-reanimated': {
          default: { View: 'AnimatedView' }, __esModule: true,
          useSharedValue: (value: unknown) => ({ value }),
          useAnimatedStyle: () => ({}),
        },
        '../../styles/screens/report.styles': { reportStyles: {}, reportColors: {} },
        '../ui/StatusText': 'StatusText',
      }, false);
      const tree = modal.render({ syncStatus: 'delayed', canRetry: true, onRetry: () =>
        void worker.runtime.flushReportQueue('reporter', report.id) });
      const [button] = findNodes(tree, node => node.props.accessibilityLabel === 'Retry sending report');
      press(button);
      await settle();
    }
    assert.deepEqual(worker.submittedIds, Array(7).fill(report.id));
    assert.equal((await queue.getQueuedReport('reporter', report.id))?.status, 'synced');
  });
}

for (const captureFailure of ['enumeration', 'malformed'] as const) {
  test('reopened retry survives a capture ' + captureFailure + ' failure', async () => {
    const data = new Map<string, string>();
    let failEnumeration = false;
    const queue = loadStorageQueue(data, () => failEnumeration);
    const report = { ...photoReport(), title: 'Flood', media: [] };
    const rejected = { ...photoReport(), id: 'rejected', title: 'Rejected',
      terminalErrorCode: 'outside_coverage' as const };
    await queue.enqueueReport('reporter', report);
    await queue.enqueueReport('reporter', rejected);
    await queue.enqueueReport('other', { ...report, id: 'other-report' });
    const worker = loadQueueRuntime(true, queue);
    worker.duringSubmission(() => { throw new Error('Network interrupted'); });
    await worker.runtime.flushReportQueue('reporter');
    for (let i = 0; i < 5; i++) {
      const [[key, fire]] = worker.timerCallbacks;
      worker.timerCallbacks.delete(key);
      fire();
      await settle();
    }
    assert.deepEqual(worker.submittedIds, Array(6).fill(report.id));
    assert.equal(worker.timerCallbacks.size, 0);
    worker.duringSubmission();
    await worker.runtime.flushReportQueue('reporter');
    assert.equal(worker.submittedIds.length, 6);

    const capture = { ...rejected.media[0], id: 'unverified-capture', localUri: 'file:///unverified.jpg' };
    await queue.trackCapture('reporter', capture);
    const captureKey = [...data.keys()].find(key => key.endsWith('.unverified-capture'));
    assert.ok(captureKey);
    if (captureFailure === 'malformed') data.set(captureKey, '{');
    else failEnumeration = true;
    const rawCapture = data.get(captureKey);
    const saved = mountSavedEvidence(queue, worker);
    saved.render();
    await settle();

    const tree = saved.render();
    assert.match(JSON.stringify(tree), /Saved captures unavailable/);
    const retryButtons = findNodes(tree, node => String(node.props.accessibilityLabel).startsWith('Retry sending'));
    assert.deepEqual(retryButtons.map(node => node.props.accessibilityLabel), ['Retry sending Flood']);
    press(retryButtons[0]);
    await settle();

    assert.deepEqual(worker.submittedIds, Array(7).fill(report.id));
    assert.equal((await queue.getQueuedReport('reporter', report.id))?.status, 'synced');
    assert.equal((await queue.getQueuedReport('reporter', rejected.id))?.terminalErrorCode, 'outside_coverage');
    assert.equal((await queue.getQueuedReport('other', 'other-report'))?.status, 'pending');
    assert.deepEqual(worker.uploadAuthorizations, []);
    assert.deepEqual(worker.deletedMedia, []);
    assert.equal(data.get(captureKey), rawCapture);
    assert.equal(worker.timerCallbacks.size, 0);
    saved.view.unmount();
  });
}

test('capture refresh retries capture enumeration without reloading report controls', async () => {
  const data = new Map<string, string>();
  let failEnumeration = true;
  const storage = loadStorageQueue(data, () => failEnumeration);
  const report = { ...photoReport(), title: 'Flood', media: [], deliveryDelayedAt: '2026-10-30T08:02:00Z' };
  await storage.enqueueReport('reporter', report);
  await storage.trackCapture('reporter', photoReport().media[0]);
  let queueReads = 0;
  let captureReads = 0;
  const queue = {
    ...storage,
    async getPendingReports(...args: Parameters<typeof storage.getPendingReports>) {
      queueReads++;
      return storage.getPendingReports(...args);
    },
    async interruptedCaptures(...args: Parameters<typeof storage.interruptedCaptures>) {
      captureReads++;
      return storage.interruptedCaptures(...args);
    },
  };
  const worker = loadQueueRuntime(true, queue);
  const saved = mountSavedEvidence(queue, worker);
  saved.render();
  await settle();
  const [retry] = findNodes(saved.render(), node => node.type === 'Pressable' &&
    JSON.stringify(node).includes('Saved captures unavailable'));
  assert.equal(queueReads, 1);
  assert.equal(captureReads, 1);
  failEnumeration = false;
  press(retry);
  saved.render();
  await settle();
  const tree = saved.render();
  assert.match(JSON.stringify(tree), /Inspect photo 1 from Unfinished photo 1/);
  assert.match(JSON.stringify(tree), /Retry sending Flood/);
  assert.equal(queueReads, 1);
  assert.equal(captureReads, 2);
  assert.deepEqual(worker.submittedIds, []);
  saved.view.unmount();
});

test('unreadable queue keeps report controls closed', async () => {
  const data = new Map([['disasterlink.reportQueue.v2.reporter', '{']]);
  const queue = loadStorageQueue(data);
  const worker = loadQueueRuntime(true, queue);
  const saved = mountSavedEvidence(queue, worker);
  saved.render();
  await settle();
  const tree = saved.render();
  assert.match(JSON.stringify(tree), /Saved reports unavailable/);
  assert.equal(findNodes(tree, node => String(node.props.accessibilityLabel).startsWith('Retry sending')).length, 0);
  assert.deepEqual(worker.submittedIds, []);
  assert.equal(data.get('disasterlink.reportQueue.v2.reporter'), '{');
  saved.view.unmount();
});

test('recovered evidence opens for its owner and reports incomplete files before confirmed discard', async () => {
  const data = new Map<string, string>();
  const queue = loadStorageQueue(data);
  const row = photoReport();
  await queue.enqueueReport('reporter', row);
  await queue.updateQueuedReport('reporter', row.id, { terminalErrorCode: 'outside_coverage' });
  await queue.trackCapture('reporter', { ...row.media[0], id: 'missing', localUri: 'file:///missing.jpg' });
  const reloaded = loadStorageQueue(data);
  const worker = loadQueueRuntime(true, reloaded);
  const saved = mountSavedEvidence(reloaded, worker);
  saved.render();
  await settle();
  const viewButtons = () => findNodes(saved.render(), node => String(node.props.accessibilityLabel).startsWith('Inspect'));
  press(viewButtons()[0]);
  await settle();
  const [preview] = findNodes(saved.render(), node => node.type === 'MediaPreview');
  assert.equal((preview.props.media as QueuedMedia).id, 'photo');
  (preview.props.onClose as () => void)();
  press(viewButtons()[1]);
  await settle();
  assert.match(JSON.stringify(saved.render()), /incomplete or unavailable/);
  const [discard] = findNodes(saved.render(), node => node.type === 'Pressable' && JSON.stringify(node).includes('Discard from device'));
  press(discard);
  assert.equal(saved.options()[0].text, 'Cancel');
  assert.equal((await reloaded.getQueuedReport('reporter', row.id))?.cleanupPending, undefined);
  saved.switchOwner();
  saved.options()[1].onPress?.();
  press(viewButtons()[0]);
  await settle();
  assert.equal(findNodes(saved.render(), node => node.type === 'MediaPreview')[0].props.media, null);
  assert.equal((await reloaded.getQueuedReport('reporter', row.id))?.cleanupPending, undefined);
  assert.deepEqual(worker.submittedIds, []);
  saved.view.unmount();
});

test('saved draft confirmation requires a live resident profile for the current owner', async () => {
  const queue = loadStorageQueue(new Map());
  const draft = { ...photoReport(), status: 'draft' as const, barangayId: 'route', draftRouteName: 'Local' };
  await queue.enqueueReport('reporter', draft);
  const worker = loadQueueRuntime(true, queue);
  let owner = 'reporter';
  let profileStatus: string | undefined;
  let switchDuringLookup = false;
  const portal = loadModule('../lib/portalAccess.ts', {
    '@react-native-community/netinfo': {},
    './offlineIntake': {},
    './officialRegistration': {},
    './adminInvitePolicy': {},
    './supabase': { supabase: {
      auth: { getSession: async () => ({ data: { session: { user: { id: owner }, access_token: owner } } }) },
      rpc: (name: string) => ({
        setHeader(key: string, value: string) {
          assert.equal(name, 'has_active_profile');
          assert.equal(key, 'Authorization');
          assert.equal(value, 'Bearer reporter');
          return { data: true };
        },
      }),
      from: () => ({ select: () => ({ eq: (_name: string, id: string) => ({ setHeader(key: string, value: string) {
        assert.equal(key, 'Authorization');
        assert.equal(value, 'Bearer reporter');
        return this;
      }, maybeSingle: async () => {
        assert.equal(id, 'reporter');
        if (switchDuringLookup) {
          owner = 'other';
          worker.changeOwner('other');
        }
        return { data: profileStatus ? { id, role: 'resident', status: profileStatus } : null };
      } }) }) }),
    } },
  });
  let accept: (() => void) | undefined;
  const view = mountFixture('../components/report/SavedDraft.tsx', {
    'react-native': { Text: 'Text', TextInput: 'TextInput', Pressable: 'Pressable', View: 'View', Alert: {
      alert(_title: string, _message: string, choices: { onPress?: () => void }[]) { accept = choices[1].onPress; },
    } },
    '../../lib/barangays': { fetchBarangays: async () => ({ barangays: [{ id: 'route', name: 'Local' }] }) },
    '../../lib/portalAccess': portal,
    '../../lib/reportQueue': queue,
    '../../lib/reportQueueFlush': { ...worker.runtime, notifyReportQueueChange() {} },
    '../../styles/theme': { colors: {} },
    './ReportBarangayPicker': 'Picker',
  });
  const render = () => view.render({ ownerId: 'reporter', draftOnly: false, report: draft });
  const submit = async () => {
    const [start] = findNodes(render(), node => node.type === 'Pressable');
    press(start);
    await settle();
    const [picker] = findNodes(render(), node => node.type === 'Picker');
    (picker.props.onSelect as (id: string) => void)('route');
    assert.ok(accept);
    accept();
    await settle();
  };
  await submit();
  profileStatus = 'suspended';
  await submit();
  profileStatus = 'active';
  switchDuringLookup = true;
  await submit();
  assert.equal((await queue.localDrafts('reporter')).length, 1);
  assert.deepEqual(worker.uploadAuthorizations, []);
  assert.deepEqual(worker.submittedIds, []);
  switchDuringLookup = false;
  owner = 'reporter';
  worker.changeOwner(owner);
  await submit();
  assert.equal((await queue.getQueuedReport('reporter', draft.id))?.status, 'synced');
  assert.deepEqual(worker.submittedIds, [draft.id]);
});
