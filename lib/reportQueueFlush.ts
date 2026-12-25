import { AppState, type AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { supabase } from './supabase';
import { getActiveSession } from './auth';
import { isOutsideCoverageError, readEdgeFunctionErrorCode, readEdgeFunctionErrorMessage } from './edgeFunctionErrors';
import {
  deletePersistedReportMedia,
  isTransientMediaUploadError,
  uploadReportMedia,
} from './reportMedia';
import {
  getPendingReports,
  markMediaUploaded,
  markQueuedReportDeliveryDelayed,
  markQueuedReportSynced,
  resumeQueueCleanup,
  pruneSyncedReportHistory,
  updateQueuedReport,
  type QueuedReport,
} from './reportQueue';

let isFlushing = false;
let listenersBound = false;
let watcherGeneration = 0;
const requestedOwners = new Set<string | undefined>();
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
type Retry = { index: number; timer?: ReturnType<typeof setTimeout>; ready: boolean };
const retries = new Map<string, Retry>();
const deliveryValidationTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

const DELIVERY_VALIDATION_DELAY_MS = 30_000;

type FlushListener = () => void;
const listeners = new Set<FlushListener>();

/** Notify UI (e.g. the success screen sync chip) that queue state changed. */
export function onReportQueueChange(listener: FlushListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emitChange(): void {
  listeners.forEach((l) => {
    try {
      l();
    } catch {
      // ignore listener errors
    }
  });
}

/** Call after enqueue so the map can show a pending pin immediately. */
export function notifyReportQueueChange(): void {
  emitChange();
}

function clearDeliveryValidation(ownerId: string, reportId: string): void {
  const key = `${ownerId}/${reportId}`;
  const timer = deliveryValidationTimers.get(key);
  if (timer) clearTimeout(timer);
  deliveryValidationTimers.delete(key);
}

async function markReportDeliveryDelayed(ownerId: string, reportId: string): Promise<void> {
  if ((await getActiveSession())?.user.id !== ownerId) return;
  const didChange = await markQueuedReportDeliveryDelayed(
    ownerId,
    reportId,
    new Date().toISOString(),
  );
  if (!didChange) return;

  emitChange();
}

function scheduleDeliveryValidation(
  ownerId: string,
  reportId: string,
  reportCreatedAt: string,
): void {
  const key = `${ownerId}/${reportId}`;
  if (deliveryValidationTimers.has(key)) return;

  const reportCreatedAtMs = Date.parse(reportCreatedAt);
  const elapsedDeliveryMs = Number.isFinite(reportCreatedAtMs)
    ? Math.max(0, Date.now() - reportCreatedAtMs)
    : 0;
  const remainingValidationMs = Math.max(
    0,
    DELIVERY_VALIDATION_DELAY_MS - elapsedDeliveryMs,
  );

  const timer = setTimeout(() => {
    deliveryValidationTimers.delete(key);
    void markReportDeliveryDelayed(ownerId, reportId).catch(() => emitChange());
  }, remainingValidationMs);
  deliveryValidationTimers.set(key, timer);
}

/**
 * Upload any still-pending media for one report, then insert the report row.
 * Idempotent: already-uploaded media is skipped, and the same reportId is
 * reused so a retry resumes instead of restarting.
 */
async function syncReport(
  report: QueuedReport,
  ownerId: string,
  getAuthorization: () => Promise<string | null>,
): Promise<{ synced: boolean; error: string | null; retryable: boolean; terminalErrorCode?: 'outside_coverage' } | null> {
  const uploaded: {
    id: string;
    type: 'photo' | 'video';
    storagePath: string;
    displayStoragePath: string | null;
    thumbnailStoragePath: string | null;
    durationSeconds: number | null;
    fileSizeBytes: number | null;
    width: number | null;
    height: number | null;
  }[] = [];

  for (const item of report.media) {
    if (!(await getAuthorization())) return null;
    if (item.uploadStatus === 'uploaded' && item.storagePath) {
      uploaded.push({
        id: item.id,
        type: item.type,
        storagePath: item.storagePath,
        displayStoragePath: item.displayStoragePath ?? null,
        thumbnailStoragePath: item.thumbnailStoragePath ?? null,
        durationSeconds: item.durationSeconds,
        fileSizeBytes: item.fileSizeBytes ?? null,
        width: item.width ?? null,
        height: item.height ?? null,
      });
      continue;
    }

    const {
      storagePath,
      displayStoragePath,
      thumbnailStoragePath,
      error,
      retryable,
    } = await uploadReportMedia({
      userId: ownerId,
      reportId: report.id,
      media: item,
      getUploadAuthorization: getAuthorization,
    });
    if (!(await getAuthorization())) return null;
    if (error || !storagePath) {
      return {
        synced: false,
        error: error ?? 'Media upload failed.',
        retryable,
      };
    }

    await markMediaUploaded(ownerId, report.id, item.id, {
      storagePath,
      displayStoragePath,
      thumbnailStoragePath,
    });
    emitChange();
    uploaded.push({
      id: item.id,
      type: item.type,
      storagePath,
      displayStoragePath,
      thumbnailStoragePath,
      durationSeconds: item.durationSeconds,
      fileSizeBytes: item.fileSizeBytes ?? null,
      width: item.width ?? null,
      height: item.height ?? null,
    });
  }

  try {
    const authorization = await getAuthorization();
    if (!authorization) return null;
    const { data, error, response } = await supabase.functions.invoke(
      'create-report',
      {
        headers: { Authorization: authorization },
        body: {
          reportId: report.id,
          title: report.title,
          description: report.description,
          incidentType: report.incidentType,
          incidentTypeOther: report.incidentTypeOther,
          latitude: report.position.latitude,
          longitude: report.position.longitude,
          deviceLatitude:
            report.devicePosition?.latitude ?? report.position.latitude,
          deviceLongitude:
            report.devicePosition?.longitude ?? report.position.longitude,
          gpsAccuracyMeters:
            report.devicePosition?.accuracyMeters ??
            report.position.accuracyMeters ??
            undefined,
          addressText: report.addressText || undefined,
          // Omit for legacy queue rows so the server uses centroid fallback.
          barangayId: report.barangayId || undefined,
          showReporterName: report.showReporterName === true,
          showReporterAvatar: report.showReporterAvatar === true,
          allowExactLocation: report.allowExactLocation === true,
          media: uploaded,
        },
      },
    );

    if (error) {
      const errorCode = await readEdgeFunctionErrorCode(error, response);
      const message = await readEdgeFunctionErrorMessage(
        error,
        response,
        'Could not submit your report. Please try again.',
      );
      return {
        synced: false,
        error: message,
        retryable: !isOutsideCoverageError(errorCode) && isTransientMediaUploadError(message),
        terminalErrorCode: isOutsideCoverageError(errorCode) ? 'outside_coverage' : undefined,
      };
    }

    if (data?.reportId !== report.id) {
      return { synced: false, error: null, retryable: true };
    }
    return { synced: true, error: null, retryable: false };
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Unknown error';
    return {
      synced: false,
      error: detail,
      retryable: isTransientMediaUploadError(detail),
    };
  }
}

function clearRetry(key: string): void {
  const retry = retries.get(key);
  if (retry?.timer) clearTimeout(retry.timer);
  retries.delete(key);
}

function scheduleAutomaticRetry(ownerId: string, id: string): void {
  const key = ownerId + '/' + id;
  const retry = retries.get(key) ?? { index: 0, ready: true };
  if (!retry.ready) return;
  retry.ready = false;
  retries.set(key, retry);
  if (retry.index >= RETRY_DELAYS_MS.length) return;
  retry.timer = setTimeout(() => {
    retry.ready = true;
    retry.timer = undefined;
    void flushReportQueue(ownerId);
  }, RETRY_DELAYS_MS[retry.index++]);
}

/**
 * Attempt to flush every pending report. Safe to call repeatedly and
 * concurrently — a single in-flight flush is enforced.
 */
export async function flushReportQueue(expectedOwnerId?: string, manualId?: string): Promise<void> {
  if (expectedOwnerId && manualId) clearRetry(expectedOwnerId + '/' + manualId);
  requestedOwners.add(expectedOwnerId);
  if (isFlushing) return;
  isFlushing = true;
  const drain: FlushState = { attempted: new Set() };
  try {
    while (requestedOwners.size) {
      // A stale caller must not overwrite another account's wake-up.
      const requests = new Set(requestedOwners);
      requestedOwners.clear();
      try {
        await flushPass(requests, drain);
      } catch {
        // Storage or connectivity failed. Leave the durable snapshot for retry.
        if (drain.ownerId) scheduleAutomaticRetry(drain.ownerId, drain.operation ?? '');
        emitChange();
      }
    }
  } finally {
    isFlushing = false;
  }
}

type FlushState = {
  attempted: Set<string>;
  ownerId?: string;
  operation?: string;
};

async function flushPass(requests: Set<string | undefined>, drain: FlushState): Promise<void> {
  let ownerId: string | undefined;
  const generation = watcherGeneration;
  let accountChanged = false;
  const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT' || (ownerId && session?.user.id !== ownerId)) {
      accountChanged = true;
    }
  });

  try {
    ownerId = (await getActiveSession())?.user.id;
    if (!ownerId || generation !== watcherGeneration || accountChanged || (!requests.has(undefined) && !requests.has(ownerId))) return;
    drain.ownerId = ownerId;
    drain.operation = undefined;
    const queueOwnerId = ownerId;
    const getAuthorization = async () => {
      if (accountChanged || generation !== watcherGeneration) return null;
      const session = await getActiveSession();
      return generation === watcherGeneration && !accountChanged && session?.user.id === queueOwnerId
        ? `Bearer ${session.access_token}`
        : null;
    };
    // Receipt cleanup is best effort. A failed scan keeps the durable intent for a later pass.
    await resumeQueueCleanup(queueOwnerId, deletePersistedReportMedia).catch(() => undefined);
    const rows = await getPendingReports(queueOwnerId, { strict: true });
    if (!rows.length) clearRetry(queueOwnerId + '/');
    const live = new Set(rows.map(row => queueOwnerId + '/' + row.id));
    for (const key of retries.keys()) {
      if (key.startsWith(queueOwnerId + '/') && key !== queueOwnerId + '/' && !live.has(key)) clearRetry(key);
    }
    emitChange();
    const pending = rows.filter(report => {
      const key = queueOwnerId + '/' + report.id;
      const retry = retries.get(key);
      return !report.terminalErrorCode && (retry ? retry.ready : !drain.attempted.has(key));
    });
    if (pending.length === 0) return;
    if (!(await getAuthorization())) return;

    pending.forEach((report) => {
      if (!report.deliveryDelayedAt) {
        scheduleDeliveryValidation(queueOwnerId, report.id, report.createdAt);
      }
    });

    const net = await NetInfo.fetch();
    clearRetry(queueOwnerId + '/');
    if (net.isConnected === false || net.isInternetReachable === false) {
      for (const report of pending) {
        clearDeliveryValidation(queueOwnerId, report.id);
        if (accountChanged) return;
        await markReportDeliveryDelayed(queueOwnerId, report.id);
      }
      return;
    }

    for (const report of pending) {
      if (!(await getAuthorization())) return;
      drain.operation = report.id;
      drain.attempted.add(queueOwnerId + '/' + report.id);
      // Clear a stale failure while a new manual/reconnect retry is active.
      await updateQueuedReport(queueOwnerId, report.id, { lastError: undefined });
      emitChange();

      const result = await syncReport(report, queueOwnerId, getAuthorization);
      if (!result) return;
      const { synced, error, retryable, terminalErrorCode } = result;
      if (synced) {
        clearDeliveryValidation(queueOwnerId, report.id);
        // A confirmed response belongs to the captured owner even after a switch.
        if (await markQueuedReportSynced(queueOwnerId, report.id, new Date().toISOString())) {
          await resumeQueueCleanup(queueOwnerId, deletePersistedReportMedia).catch(() => undefined);
        }
        emitChange();
        clearRetry(queueOwnerId + '/' + report.id);
        await pruneSyncedReportHistory(queueOwnerId).catch(() => undefined);
      } else {
        if (!(await getAuthorization())) return;
        if (retryable) scheduleAutomaticRetry(queueOwnerId, report.id);
        else clearRetry(queueOwnerId + '/' + report.id);
        clearDeliveryValidation(queueOwnerId, report.id);
        await updateQueuedReport(queueOwnerId, report.id, {
          deliveryDelayedAt:
            report.deliveryDelayedAt ?? new Date().toISOString(),
          lastError: retryable ? undefined : (error ?? 'Sync failed.'),
          terminalErrorCode,
        });
        emitChange();
        // Keep going: one failing report must not block the rest of the
        // queue (it would otherwise pin every later report to this device).
      }
    }
  } finally {
    subscription.unsubscribe();
    if (accountChanged || generation !== watcherGeneration) {
      drain.ownerId = undefined;
      if (ownerId) {
        for (const key of retries.keys()) if (key.startsWith(ownerId + '/')) clearRetry(key);
        for (const key of deliveryValidationTimers.keys()) {
          if (key.startsWith(ownerId + '/')) clearDeliveryValidation(ownerId, key.slice(ownerId.length + 1));
        }
      }
    }
  }
}

/**
 * Bind connectivity + app-foreground triggers once. Expo Go cannot run true
 * background tasks, so we flush on reconnect and whenever the app becomes
 * active (covers launch + returning from background).
 */
export function startReportQueueWatcher(): () => void {
  if (listenersBound) return () => {};
  listenersBound = true;

  const netSub = NetInfo.addEventListener((state) => {
    if (state.isConnected && state.isInternetReachable !== false) {
      void flushReportQueue();
    }
  });

  const appSub = AppState.addEventListener(
    'change',
    (status: AppStateStatus) => {
      if (status === 'active') void flushReportQueue();
    },
  );

  // A new resident shell can mount while the previous owner's request settles.
  void flushReportQueue();

  return () => {
    watcherGeneration++;
    netSub();
    appSub.remove();
    retries.forEach((_, key) => clearRetry(key));
    deliveryValidationTimers.forEach((timer) => clearTimeout(timer));
    deliveryValidationTimers.clear();
    requestedOwners.clear();
    listenersBound = false;
  };
}
