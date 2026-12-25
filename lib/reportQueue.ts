import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CapturedMedia } from './reportMedia';
import type { GpsPosition } from './location';
import type { IncidentType } from './incidentTypes';

// Older rows without an owner stay on disk for verified recovery.
const OWNER_QUEUE_PREFIX = 'disasterlink.reportQueue.v2.';

// Serialize read-modify-write operations so uploads and delivery checks cannot
// accidentally overwrite each other's newer queue state.
let mutationChain: Promise<void> = Promise.resolve();

/** A media item plus its per-item upload state so retries are idempotent. */
export type QueuedMedia = CapturedMedia & {
  uploadStatus: 'pending' | 'uploaded';
  /** Set once the file lands in Storage; reused on retry (no re-upload). */
  storagePath?: string;
  displayStoragePath?: string | null;
  thumbnailStoragePath?: string | null;
};

export type QueuedReportStatus = 'pending' | 'synced' | 'draft';

/** A report persisted locally the moment the user taps Submit. */
export type QueuedReport = {
  /** Client-generated report id, reused across retries (idempotent DB insert). */
  id: string;
  title: string;
  description: string;
  /** Optional only for queue records created by older app versions. */
  incidentType?: IncidentType;
  incidentTypeOther?: string;
  position: GpsPosition;
  /** Original immutable GPS fix. Older queue rows fall back to position. */
  devicePosition?: GpsPosition;
  addressText?: string;
  /**
   * Selected barangay for BDRRMO routing. Optional so older AsyncStorage
   * queue records (pre-feature) still deserialize and sync via centroid fallback.
   */
  barangayId?: string;
  /** Sharing choices persist through offline delivery; old rows default private. */
  showReporterName?: boolean;
  showReporterAvatar?: boolean;
  allowExactLocation?: boolean;
  media: QueuedMedia[];
  status: QueuedReportStatus;
  createdAt: string;
  syncedAt?: string;
  cleanupPending?: 'receipt' | 'discard';
  draftRouteName?: string;
  /** Empty string identifies a draft saved with an explicit empty note. */
  draftLocationNote?: string;
  /** Set when delivery is offline, fails, or exceeds the validation window. */
  deliveryDelayedAt?: string;
  lastError?: string;
  /** A coverage rejection is final; reconnect/foreground must not resubmit it. */
  terminalErrorCode?: 'outside_coverage';
};

type OwnedQueuedReport = QueuedReport & { readonly ownerId: string };
type DeliveryPatch = Pick<QueuedReport, 'deliveryDelayedAt' | 'lastError' | 'terminalErrorCode'>;
const DELIVERY_FIELDS = new Set<string>(['deliveryDelayedAt', 'lastError', 'terminalErrorCode']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPosition(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.latitude === 'number' && Math.abs(value.latitude) <= 90 &&
    typeof value.longitude === 'number' && Math.abs(value.longitude) <= 180 &&
    (value.accuracyMeters === null || Number.isFinite(value.accuracyMeters));
}

function isQueuedMedia(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { id, type, localUri, mimeType, extension, durationSeconds, uploadStatus, storagePath } = value;
  return typeof id === 'string' && id.trim().length > 0 &&
    (type === 'photo' || type === 'video') &&
    typeof localUri === 'string' && localUri.length > 0 &&
    typeof mimeType === 'string' && typeof extension === 'string' &&
    (durationSeconds === null || Number.isFinite(durationSeconds)) &&
    (uploadStatus === 'pending' || (uploadStatus === 'uploaded' && typeof storagePath === 'string' && storagePath.length > 0)) &&
    [storagePath, value.displayLocalUri, value.thumbnailLocalUri]
      .every((field) => field === undefined || typeof field === 'string') &&
    [value.displayStoragePath, value.thumbnailStoragePath]
      .every((field) => field == null || typeof field === 'string') &&
    [value.fileSizeBytes, value.width, value.height, value.displayFileSizeBytes,
      value.displayWidth, value.displayHeight, value.thumbnailFileSizeBytes,
      value.thumbnailWidth, value.thumbnailHeight]
      .every((field) => field === undefined || Number.isFinite(field));
}

function isOwnedReport(value: unknown, ownerId: string): value is OwnedQueuedReport {
  if (!isRecord(value)) return false;
  const { id, title, description, position, devicePosition, media, status, createdAt, terminalErrorCode } = value;
  return ownerId.length > 0 && value.ownerId === ownerId &&
    typeof id === 'string' && id.trim().length > 0 &&
    typeof title === 'string' && typeof description === 'string' &&
    ((status === 'draft' && value.draftRouteName !== undefined && value.syncedAt === undefined && value.cleanupPending === undefined) ||
     (status === 'pending' && value.syncedAt === undefined &&
      (value.cleanupPending === undefined || (value.cleanupPending === 'discard' && terminalErrorCode === 'outside_coverage'))) ||
     (status === 'synced' && typeof value.syncedAt === 'string' && terminalErrorCode === undefined &&
      (value.cleanupPending === undefined || value.cleanupPending === 'receipt'))) &&
    (value.draftRouteName === undefined || (status === 'draft' && terminalErrorCode === undefined &&
      typeof value.draftRouteName === 'string' && value.draftRouteName.trim().length > 0 &&
      typeof value.barangayId === 'string' && value.barangayId.length > 0)) &&
    (value.draftLocationNote === undefined ||
      (status === 'draft' && typeof value.draftLocationNote === 'string' && value.draftLocationNote.length <= 160)) &&
    typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) &&
    [value.syncedAt, value.deliveryDelayedAt].every((date) =>
      date === undefined || (typeof date === 'string' && Number.isFinite(Date.parse(date)))) &&
    isPosition(position) && (devicePosition === undefined || isPosition(devicePosition)) &&
    Array.isArray(media) && media.every(isQueuedMedia) &&
    (terminalErrorCode === undefined || terminalErrorCode === 'outside_coverage') &&
    [value.incidentType, value.incidentTypeOther, value.addressText, value.barangayId,
      value.lastError]
      .every((field) => field === undefined || typeof field === 'string') &&
    [value.showReporterName, value.showReporterAvatar, value.allowExactLocation]
      .every((field) => field === undefined || typeof field === 'boolean');
}

function requireOwnedQueue(value: unknown, ownerId: string): OwnedQueuedReport[] {
  // A partial rewrite could erase evidence needed to recover a damaged row.
  if (!Array.isArray(value) || !value.every((report) => isOwnedReport(report, ownerId))) {
    throw new Error('Could not verify the saved report queue.');
  }
  // Duplicate identities or shared files make receipt-based deletion unsafe.
  const ids = new Set<string>();
  const files = new Set<string>();
  for (const report of value) {
    if (ids.has(report.id)) throw new Error('Ambiguous queued report.');
    ids.add(report.id);
    const mediaIds = new Set<string>();
    for (const item of report.media) {
      if (mediaIds.has(item.id)) throw new Error('Ambiguous queued media.');
      mediaIds.add(item.id);
      for (const uri of [item.localUri, item.displayLocalUri, item.thumbnailLocalUri]) {
        if (!uri) continue;
        if (files.has(uri)) throw new Error('Shared queued attachment.');
        files.add(uri);
      }
    }
  }
  return value;
}

async function readAll(ownerId: string): Promise<OwnedQueuedReport[]> {
  const raw = await AsyncStorage.getItem(OWNER_QUEUE_PREFIX + ownerId);
  if (raw === null) return [];
  return requireOwnedQueue(JSON.parse(raw), ownerId);
}

async function mutateReports(
  ownerId: string,
  createNextReports: (reports: OwnedQueuedReport[]) => OwnedQueuedReport[],
): Promise<void> {
  const operation = mutationChain.then(async () => {
    const reports = await readAll(ownerId);
    const next = requireOwnedQueue(createNextReports(reports), ownerId);
    await AsyncStorage.setItem(OWNER_QUEUE_PREFIX + ownerId, JSON.stringify(next));
  });

  // Keep future mutations usable even if this particular operation fails.
  mutationChain = operation.catch(() => undefined);
  await operation;
}

/** Persist a freshly submitted report at the front of the queue. */
export async function enqueueReport(ownerId: string, report: QueuedReport): Promise<void> {
  await mutateReports(ownerId, (reports) => [{ ...report, ownerId }, ...reports]);
  // A crash here leaves both references. The queue always wins recovery.
  for (const item of report.media) {
    await AsyncStorage.removeItem(captureKey(ownerId, item.id)).catch(() => undefined);
  }
}

/** All reports still waiting to sync (oldest first for FIFO flushing). */
export async function getPendingReports(ownerId: string, options?: { strict: boolean }): Promise<QueuedReport[]> {
  await mutationChain;
  const reports = options?.strict ? await readAll(ownerId) : await readAll(ownerId).catch(() => []);
  return reports
    .filter((r) => r.status === 'pending' && !r.draftRouteName)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Look up a single queued report by id. */
export async function getQueuedReport(
  ownerId: string,
  id: string,
  options?: { strict: boolean },
): Promise<QueuedReport | null> {
  await mutationChain;
  const reports = options?.strict ? await readAll(ownerId) : await readAll(ownerId).catch(() => []);
  return reports.find((r) => r.id === id) ?? null;
}

/** Update delivery feedback while keeping report identity and receipt immutable. */
export async function updateQueuedReport(
  ownerId: string,
  id: string,
  patch: DeliveryPatch,
): Promise<void> {
  if ('id' in patch || 'ownerId' in patch || Object.keys(patch).some((key) => !DELIVERY_FIELDS.has(key))) {
    throw new Error('Invalid queued report delivery update.');
  }
  await mutateReports(ownerId, (reports) =>
    reports.map((report) =>
      report.id === id ? { ...report, ...patch } : report,
    ),
  );
}

/** Mark a pending report delayed without racing a completed delivery update. */
export async function markQueuedReportDeliveryDelayed(
  ownerId: string,
  id: string,
  delayedAt: string,
): Promise<boolean> {
  let didChange = false;

  await mutateReports(ownerId, (reports) =>
    reports.map((report) => {
      if (
        report.id !== id ||
        report.status === 'synced' ||
        report.deliveryDelayedAt
      ) {
        return report;
      }

      didChange = true;
      return {
        ...report,
        deliveryDelayedAt: delayedAt,
      };
    }),
  );

  return didChange;
}

/** Mark sent only after the complete report submission is confirmed. */
export async function markQueuedReportSynced(
  ownerId: string,
  id: string,
  syncedAt: string,
): Promise<boolean> {
  let didChange = false;

  await mutateReports(ownerId, (reports) =>
    reports.map((report) => {
      if (report.id !== id || report.status !== 'pending' || report.terminalErrorCode) return report;

      didChange = true;
      return {
        ...report,
        status: 'synced',
        syncedAt,
        cleanupPending: report.media.length ? 'receipt' : undefined,
        deliveryDelayedAt: undefined,
        lastError: undefined,
      };
    }),
  );

  return didChange;
}

/** Record that one media item finished uploading so retries skip it. */
export async function markMediaUploaded(
  ownerId: string,
  reportId: string,
  mediaId: string,
  paths: {
    storagePath: string;
    displayStoragePath: string | null;
    thumbnailStoragePath: string | null;
  },
): Promise<void> {
  await mutateReports(ownerId, (reports) =>
    reports.map((report) => {
      if (report.id !== reportId) return report;
      return {
        ...report,
        media: report.media.map((mediaItem) =>
          mediaItem.id === mediaId
            ? {
                ...mediaItem,
                uploadStatus: 'uploaded' as const,
                ...paths,
              }
            : mediaItem,
        ),
      };
    }),
  );
}

/** Drop a report from the queue once it is confirmed synced/removed. */
export async function removeQueuedReport(ownerId: string, id: string): Promise<void> {
  await mutateReports(ownerId, (reports) =>
    reports.filter((report) => report.id !== id || report.status !== 'synced' || report.cleanupPending),
  );
}

/** Keep every pending report and limit completed local history. */
export async function pruneSyncedReportHistory(ownerId: string, maxSyncedRows = 20): Promise<void> {
  await mutateReports(ownerId, (reports) => {
    const pending = reports.filter((report) => report.status !== 'synced' || report.cleanupPending);
    const synced = reports
      .filter((report) => report.status === 'synced' && !report.cleanupPending)
      .sort((first, second) =>
        (second.syncedAt ?? second.createdAt).localeCompare(
          first.syncedAt ?? first.createdAt,
        ),
      )
      .slice(0, maxSyncedRows);
    return [...pending, ...synced];
  });
}

// The receipt or explicit discard intent must survive a crash before file removal.
export async function discardRejected(ownerId: string, id: string): Promise<void> {
  await mutateReports(ownerId, reports => reports.map(row =>
    row.id === id && row.terminalErrorCode === 'outside_coverage'
      ? { ...row, cleanupPending: 'discard' } : row));
}

export async function resumeQueueCleanup(
  ownerId: string,
  remove: (item: QueuedMedia) => boolean | void,
): Promise<void> {
  await mutationChain;
  const pending = (await readAll(ownerId)).filter(row => row.cleanupPending);
  if (!pending.length) return;
  const shared = await referencedFiles(ownerId, false);
  const ready = new Set(pending.filter(row => !row.media.some(shared)).map(row => row.id));
  if (!ready.size) return;
  await mutateReports(ownerId, reports => reports.flatMap(row => {
    if (!row.cleanupPending || !ready.has(row.id) || !row.media.every(item => remove(item) !== false)) return [row];
    if (row.cleanupPending === 'discard') return [];
    return [{ ...row, cleanupPending: undefined }];
  }));
}

const capturePrefix = 'disasterlink.capture.v1.';
function captureKey(owner: string, id: string) {
  return capturePrefix + owner + '.' + id;
}

export async function trackCapture(owner: string, media: CapturedMedia) {
  const key = captureKey(owner, media.id);
  if (!owner || await AsyncStorage.getItem(key) !== null) throw new Error('Cannot reserve attachment.');
  await AsyncStorage.setItem(key, JSON.stringify({ owner, media: { ...media, uploadStatus: 'pending' } }));
}

export async function interruptedCaptures(
  owner: string,
  resumeDiscard?: (item: QueuedMedia) => boolean,
): Promise<QueuedMedia[]> {
  await mutationChain;
  const queued = new Set((await readAll(owner)).flatMap(row => row.media.map(item => item.id)));
  const files: QueuedMedia[] = [];
  const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(captureKey(owner, '')));
  for (const [key, raw] of await readBatches(keys)) {
    if (raw === null) continue;
    const record = JSON.parse(raw);
    if (record?.owner !== owner || !isQueuedMedia(record.media) || key !== captureKey(owner, record.media.id)) {
      throw new Error('Cannot verify saved evidence.');
    }
    if (queued.has(record.media.id)) continue;
    if (record.discard === true && resumeDiscard && !(await referencedFiles(owner, true))(record.media)
      && resumeDiscard(record.media)) {
      await AsyncStorage.removeItem(key);
      continue;
    }
    files.push(record.media);
  }
  return files;
}

async function readBatches(keys: string[]) {
  const records: [string, string | null][] = [];
  for (let index = 0; index < keys.length; index += 32) {
    const batch = keys.slice(index, index + 32);
    const result = await AsyncStorage.multiGet(batch);
    if (result.length !== batch.length) throw new Error('Cannot verify file references.');
    for (const [key, raw] of result) records.push([key, raw]);
  }
  return records;
}

// Include older queues and captures. Never rewrite a different owner's data.
async function referencedFiles(owner: string, includeOwn: boolean) {
  const keys = (await AsyncStorage.getAllKeys()).filter(key =>
    (key.startsWith('disasterlink.reportQueue.') || key.startsWith(capturePrefix)) &&
    (includeOwn || key !== OWNER_QUEUE_PREFIX + owner));
  const records = await readBatches(keys);
  return (item: QueuedMedia) => records.some(([key, raw]) =>
    key !== captureKey(owner, item.id) && raw !== null &&
    (raw.includes(item.id) || raw.includes(item.localUri) ||
      (item.displayLocalUri && raw.includes(item.displayLocalUri)) ||
      (item.thumbnailLocalUri && raw.includes(item.thumbnailLocalUri))));
}

export async function discardCapture(owner: string, id: string, remove: (item: QueuedMedia) => boolean) {
  const item = (await interruptedCaptures(owner)).find(candidate => candidate.id === id);
  if (!item || (await referencedFiles(owner, true))(item)) return;
  const key = captureKey(owner, item.id);
  await AsyncStorage.setItem(key, JSON.stringify({ owner, media: item, discard: true }));
  if (remove(item)) await AsyncStorage.removeItem(key);
}

export async function localDrafts(ownerId: string) {
  await mutationChain;
  return (await readAll(ownerId)).filter(report => report.draftRouteName);
}

export function needsDraftLocationReview(draft: QueuedReport, route: { id: string; name: string }) {
  return (draft.barangayId !== route.id || draft.draftRouteName !== route.name) &&
    draft.draftLocationNote === undefined && Boolean(draft.addressText?.trim());
}

export async function confirmLocalDraft(
  ownerId: string,
  id: string,
  route: { id: string; name: string },
  reviewedLocationNote?: string,
) {
  await mutateReports(ownerId, rows => {
    const draft = rows.find(row => row.id === id);
    if (!draft?.draftRouteName || !route.id || !route.name) throw new Error('Draft changed.');
    if (needsDraftLocationReview(draft, route) && reviewedLocationNote === undefined) {
      throw new Error('Review the saved location before changing routes.');
    }
    const routeChanged = route.id !== draft.barangayId || route.name !== draft.draftRouteName;
    const note = (reviewedLocationNote ?? draft.draftLocationNote)?.trim();
    const addressText = routeChanged
      ? note ? route.name + ' (' + note + ')' : route.name
      : draft.addressText;
    if ((addressText?.length ?? 0) > 300) throw new Error('Location is too long.');
    return rows.map(row => row !== draft ? row : {
      ...row, status: 'pending', draftRouteName: undefined, draftLocationNote: undefined, barangayId: route.id,
      addressText,
    });
  });
}
