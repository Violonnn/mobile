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

export type QueuedReportStatus = 'pending' | 'synced';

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
    Number.isFinite(value.latitude) && Number.isFinite(value.longitude) &&
    (value.accuracyMeters === null || Number.isFinite(value.accuracyMeters));
}

function isQueuedMedia(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { id, type, localUri, mimeType, extension, durationSeconds, uploadStatus, storagePath } = value;
  return typeof id === 'string' && id.length > 0 &&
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
    typeof id === 'string' && id.length > 0 &&
    typeof title === 'string' && typeof description === 'string' &&
    (status === 'pending' || status === 'synced') &&
    typeof createdAt === 'string' &&
    isPosition(position) && (devicePosition === undefined || isPosition(devicePosition)) &&
    Array.isArray(media) && media.every(isQueuedMedia) &&
    (terminalErrorCode === undefined || terminalErrorCode === 'outside_coverage') &&
    [value.incidentType, value.incidentTypeOther, value.addressText, value.barangayId,
      value.syncedAt, value.deliveryDelayedAt, value.lastError]
      .every((field) => field === undefined || typeof field === 'string') &&
    [value.showReporterName, value.showReporterAvatar, value.allowExactLocation]
      .every((field) => field === undefined || typeof field === 'boolean');
}

function requireOwnedQueue(value: unknown, ownerId: string): OwnedQueuedReport[] {
  // A partial rewrite could erase evidence needed to recover a damaged row.
  if (!Array.isArray(value) || !value.every((report) => isOwnedReport(report, ownerId))) {
    throw new Error('Could not verify the saved report queue.');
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
  await mutateReports(ownerId, (reports) => {
    const withoutDuplicate = reports.filter((item) => item.id !== report.id);
    return [{ ...report, ownerId }, ...withoutDuplicate];
  });
}

/** All reports still waiting to sync (oldest first for FIFO flushing). */
export async function getPendingReports(ownerId: string): Promise<QueuedReport[]> {
  await mutationChain;
  const reports = await readAll(ownerId).catch(() => []);
  return reports
    .filter((r) => r.status === 'pending')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Look up a single queued report by id. */
export async function getQueuedReport(
  ownerId: string,
  id: string,
): Promise<QueuedReport | null> {
  await mutationChain;
  const reports = await readAll(ownerId).catch(() => []);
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
      if (report.id !== id || report.status === 'synced') return report;

      didChange = true;
      return {
        ...report,
        status: 'synced',
        syncedAt,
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
    reports.filter((report) => report.id !== id),
  );
}

/** Keep every pending report and limit completed local history. */
export async function pruneSyncedReportHistory(ownerId: string, maxSyncedRows = 20): Promise<void> {
  await mutateReports(ownerId, (reports) => {
    const pending = reports.filter((report) => report.status === 'pending');
    const synced = reports
      .filter((report) => report.status === 'synced')
      .sort((first, second) =>
        (second.syncedAt ?? second.createdAt).localeCompare(
          first.syncedAt ?? first.createdAt,
        ),
      )
      .slice(0, maxSyncedRows);
    return [...pending, ...synced];
  });
}
