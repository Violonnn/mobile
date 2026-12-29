import { supabase } from './supabase';
import { formatNameWithMiddleInitial, normalizeName } from './validation/name';
import { getActiveSession } from './auth';
import {
  CapturedMedia,
  randomUuid,
  validateCapturedMedia,
} from './reportMedia';
import { enqueueReport, getPendingReports, type QueuedMedia } from './reportQueue';
import { flushReportQueue, notifyReportQueueChange } from './reportQueueFlush';
import type { GpsPosition } from './location';
import { fetchMyProfile } from './profile';
import { isIncidentType, type IncidentType } from './incidentTypes';
import { isProfilePhotoSchemaMissing } from './schemaCompatibility';
import { resolveSignedMediaUrls } from './mediaUrlCache';
import { colors } from '../styles/theme';
import { deriveLifecycle, lifecycleColor, residentLabel, residentStageTone, type LifecycleFacts, type LifecycleSummary } from './reportLifecycle';
import { scopedLifecyclePresentation } from './reportPresentation';

export type ReportMediaAttachment = {
  id: string;
  type: 'photo' | 'video';
  /** Detail URL: display image for photos, original file for videos. */
  url: string;
  /** Small list/card image. Null gives legacy videos a lightweight placeholder. */
  thumbnailUrl?: string | null;
  storagePath?: string | null;
  thumbnailStoragePath?: string | null;
  displayStoragePath?: string | null;
  durationSeconds: number | null;
  width?: number | null;
  height?: number | null;
  bucket?: 'report-media' | 'announcement-media';
  detailUrlResolved?: boolean;
};

export type MapReportReporter = {
  id: string;
  firstName: string;
  lastName: string;
  middleName: string | null;
  avatarPath: string | null;
};

export type MapReportMarker = {
  lifecycle?: LifecycleSummary;
  incidentCaseId?: string | null;
  reviewReasonCode?: string | null;
  publicSummary?: string | null;
  publicCorrection?: string | null;
  id: string;
  title: string;
  description: string;
  /** Null for legacy reports created before incident classification. */
  incidentType: IncidentType | null;
  incidentTypeOther: string | null;
  status: string;
  latitude: number;
  longitude: number;
  addressText: string | null;
  barangay_id: string | null;
  created_at: string;
  /** Creation or the newest qualifying status/official-comment activity. */
  latestActivityAt?: string;
  /** Most recent status transition, excluding comments and the initial report creation. */
  latestStatusUpdateAt?: string;
  reporter: MapReportReporter;
  media: ReportMediaAttachment[];
  /** Populated when private attachment rows or signed URLs cannot be read. */
  mediaError?: string | null;
  /** True only after the single-report detail query resolved full media. */
  mediaDetailLoaded?: boolean;
  // Denormalized engagement totals from public.reports (trigger-maintained).
  upvoteCount: number;
  commentCount: number;
  /** True while the report is still only in the local offline queue. */
  isPending?: boolean;
  /** Owner consent on queued reports; server-backed choices are loaded by authenticated RPC. */
  allowExactLocation?: boolean;
};

export type ReportStatusPresentation = {
  label: string;
  color: string;
  backgroundColor: string;
  activeStep: number;
  nextAction: string;
  coordinationLabel?: string | null;
};

/** Resident-facing presentation: washed stage colors shared by Home, Map and Community. */
export function getLifecyclePresentation(
  summary: LifecycleSummary,
  useScopedPresentation = false,
): ReportStatusPresentation {
  const activeStep = summary.primaryStage === 'resolved' ? 3
    : summary.primaryStage === 'response_ongoing' ? 2
    : summary.primaryStage === 'confirmed' ? 1 : 0;
  const tone = residentStageTone(summary);
  const scopedPresentation = useScopedPresentation
    ? scopedLifecyclePresentation(summary, { audience: 'resident' })
    : null;
  const nextAction = summary.primaryStage === 'resolved'
    ? summary.summaryMissing ? 'Outcome summary not yet posted' : 'Review the official outcome below'
    : summary.primaryStage === 'sending' ? 'Waiting to send your report'
    : summary.primaryStage === 'jurisdiction_check' ? useScopedPresentation
      ? 'MITCOM is checking the responsible office'
      : 'MDRRMO is checking the responsible office'
    : summary.primaryStage === 'being_assessed' ? 'Awaiting an official field finding'
    : summary.primaryStage === 'awaiting_review' ? 'Waiting for the responsible office to start review'
    : summary.primaryStage === 'under_review' ? 'The responsible office is reviewing your report'
    : summary.primaryStage === 'response_ongoing' ? 'A qualifying response action has been recorded'
    : summary.primaryStage === 'confirmed' ? 'No response action recorded yet'
    : 'See the report outcome below';
  return {
    label: scopedPresentation?.stageLabel ?? residentLabel(summary, { barangayName: null }),
    color: tone.color, backgroundColor: tone.softColor,
    activeStep,
    nextAction,
    ...(scopedPresentation
      ? { coordinationLabel: scopedPresentation.coordinationLabel }
      : {}),
  };
}

/** Resident palette for map reports, including rows that only have legacy status. */
export function getMapReportPresentation(
  report: Pick<MapReportMarker, 'status' | 'lifecycle'>,
  audience?: 'resident',
): ReportStatusPresentation {
  if (report.lifecycle) {
    return getLifecyclePresentation(report.lifecycle, audience === 'resident');
  }

  const normalizedStatus = report.status.trim().toLocaleLowerCase();
  const legacyStatus = normalizedStatus === 'verified' || normalizedStatus === 'escalated'
    || normalizedStatus === 'resolved' || normalizedStatus === 'closed'
    ? normalizedStatus
    : 'unverified';
  const summary = deriveLifecycle({
    status: legacyStatus,
    reviewOutcome: null,
    reviewClaimedByName: null,
    reviewClaimedAt: null,
    jurisdictionStatus: null,
    incidentVerification: null,
    incidentState: null,
    coordination: null,
    leadOffice: null,
    municipalFinding: null,
    hasQualifyingResponseAction: false,
    legacyResolution: legacyStatus === 'resolved',
    withdrawn: false,
    legacyEscalation: legacyStatus === 'escalated',
  });
  return getLifecyclePresentation(summary, audience === 'resident');
}

export type ResidentTimelineEntry = {
  occurredAt: string;
  entryType: string;
  publicText: string;
  responsibleOfficeLabel: string;
};

const SYSTEM_GENERATED_TIMELINE_OFFICE_MESSAGES = new Set([
  'routing_changed', 'jurisdiction_checked', 'incident_created', 'transfer_requested',
  'transfer_accepted', 'request_returned', 'support_requested', 'support_accepted', 'request_cancelled',
]);

export async function fetchResidentReportTimeline(reportId: string): Promise<{ entries: ResidentTimelineEntry[]; error: string | null }> {
  try {
    const { data, error } = await supabase.rpc('list_resident_report_timeline', { p_report_id: reportId });
    const entries = ((data ?? []) as Record<string, unknown>[]).map((row) => {
      const entryType = String(row.entry_type);
      const rawPublicText = String(row.public_text);
      // Keep authored progress and correction text intact while updating system office labels.
      const publicText = SYSTEM_GENERATED_TIMELINE_OFFICE_MESSAGES.has(entryType)
        ? rawPublicText.replace(/\b(?:MDRRMO|MDRMMO)\b/gi, 'MITCOM')
        : rawPublicText;

      return {
        occurredAt: String(row.occurred_at),
        entryType,
        publicText: entryType === 'incident_created' && /^incident recorded\.?$/i.test(publicText.trim())
          ? 'Officials opened an incident case'
          : publicText,
        responsibleOfficeLabel: String(row.responsible_office_label).replace(/\b(?:MDRRMO|MDRMMO)\b/gi, 'MITCOM'),
      };
    });

    return { entries, error: error?.message ?? null };
  } catch {
    return { entries: [], error: 'Could not load your report timeline. Try again.' };
  }
}

async function addResidentLifecycle(reports: MapReportMarker[]): Promise<{ reports: MapReportMarker[]; error: string | null }> {
  const reportIds = reports.filter((report) => !report.isPending).map((report) => report.id);
  const stateRows = new Map<string, Record<string, unknown>>();
  for (const batch of chunkItems(reportIds, REPORT_PAGE_SIZE)) {
    const { data, error } = await supabase.rpc('list_resident_report_states', { p_report_ids: batch });
    if (error) return { reports: [], error: `Could not load report progress: ${error.message}` };
    for (const row of (data ?? []) as Record<string, unknown>[]) stateRows.set(String(row.report_id), row);
  }
  return { reports: reports.map((report) => {
    const state = stateRows.get(report.id);
    if (!state && !report.isPending) return report;
    const facts = state?.lifecycle_facts as LifecycleFacts | undefined;
    return { ...report,
      lifecycle: facts ? deriveLifecycle(facts) : { primaryStage: 'sending' as const, coordinationBadge: null, summaryMissing: false },
      incidentCaseId: state?.incident_case_id ? String(state.incident_case_id) : null,
      reviewReasonCode: state?.review_reason_code ? String(state.review_reason_code) : null,
      publicSummary: state?.public_summary ? String(state.public_summary) : null,
      publicCorrection: state?.public_correction ? String(state.public_correction) : null,
    };
  }), error: null };
}

/** @deprecated Prefer getLifecyclePresentation with the recorded lifecycle facts. */
export function getReportStatusPresentation(status: string): ReportStatusPresentation {
  const normalizedStatus = status.trim().toLocaleLowerCase();
  const legacyStatus = normalizedStatus === 'verified' || normalizedStatus === 'escalated'
    || normalizedStatus === 'resolved' || normalizedStatus === 'closed' ? normalizedStatus : 'unverified';
  const summary = deriveLifecycle({
    status: legacyStatus, reviewOutcome: null, reviewClaimedByName: null, reviewClaimedAt: null,
    jurisdictionStatus: null, incidentVerification: null, incidentState: null, coordination: null,
    leadOffice: null, municipalFinding: null, hasQualifyingResponseAction: false,
    legacyResolution: legacyStatus === 'resolved', withdrawn: false, legacyEscalation: legacyStatus === 'escalated',
  });
  // Official dashboards still call this legacy helper, so it keeps the official status colors.
  return { ...getLifecyclePresentation(summary), color: lifecycleColor(summary), backgroundColor: colors.primaryLight };
}

export type SubmitReportInput = {
  title: string;
  description: string;
  position: GpsPosition;
  /** Immutable device GPS fix captured before the incident pin can move. */
  devicePosition: GpsPosition;
  incidentType: IncidentType;
  incidentTypeOther?: string;
  /** Reverse-geocoded barangay label for the pin. */
  addressText?: string;
  /** Optional user-provided location detail (landmark, floor, etc.). */
  locationNote?: string;
  /** Resident-confirmed barangay used for BDRRMO routing. */
  barangayId: string;
  media: CapturedMedia[];
  showReporterName?: boolean;
  showReporterAvatar?: boolean;
  allowExactLocation?: boolean;
};

const REPORT_MEDIA_BUCKET = 'report-media';
const REPORT_PAGE_SIZE = 200;
const REPORT_MEDIA_BATCH_SIZE = 100;
const REPORT_ACTIVITY_BATCH_SIZE = 100;
const REPORTS_MAP_LEGACY_SELECT =
  'id, title, description, incident_type, incident_type_other, status, latitude, longitude, barangay_id, created_at, address_text, upvote_count, comment_count, reporter_id, reporter_first_name, reporter_last_name, reporter_middle_name';
const REPORTS_MAP_SELECT = `${REPORTS_MAP_LEGACY_SELECT}, reporter_avatar_path`;

function chunkItems<Item>(items: Item[], batchSize: number): Item[][] {
  const batches: Item[][] = [];
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += batchSize) {
    batches.push(items.slice(itemIndex, itemIndex + batchSize));
  }
  return batches;
}

type ReportFeedActivityRow = {
  report_id: unknown;
  latest_status_activity_at: unknown;
  latest_status_update_at: unknown;
  latest_official_comment_at: unknown;
};

function recordLatestActivity(
  latestActivityByReport: Map<string, string>,
  reportId: string,
  timestamp: unknown,
): void {
  const value = String(timestamp ?? '');
  const valueTime = Date.parse(value);
  if (!reportId || !Number.isFinite(valueTime)) return;

  const currentTime = Date.parse(latestActivityByReport.get(reportId) ?? '');
  if (!Number.isFinite(currentTime) || valueTime > currentTime) {
    latestActivityByReport.set(reportId, value);
  }
}

export async function fetchLatestReportActivity(reportIds: string[]): Promise<{
  latestActivityByReport: Map<string, string>;
  latestStatusUpdateByReport: Map<string, string>;
  error: string | null;
}> {
  const latestActivityByReport = new Map<string, string>();
  const latestStatusUpdateByReport = new Map<string, string>();

  for (const reportIdBatch of chunkItems(reportIds, REPORT_ACTIVITY_BATCH_SIZE)) {
    const result = await supabase
      .from('report_feed_activity')
      .select(
        'report_id, latest_status_activity_at, latest_status_update_at, latest_official_comment_at',
      )
      .in('report_id', reportIdBatch);
    if (result.error) {
      return {
        latestActivityByReport,
        latestStatusUpdateByReport,
        error: result.error.message,
      };
    }

    const rows = (result.data ?? []) as ReportFeedActivityRow[];
    for (const row of rows) {
      const reportId = String(row.report_id ?? '');
      recordLatestActivity(
        latestActivityByReport,
        reportId,
        row.latest_status_activity_at,
      );
      recordLatestActivity(
        latestActivityByReport,
        reportId,
        row.latest_official_comment_at,
      );

      const statusUpdate = String(row.latest_status_update_at ?? '');
      if (reportId && Number.isFinite(Date.parse(statusUpdate))) {
        latestStatusUpdateByReport.set(reportId, statusUpdate);
      }
    }
  }

  return {
    latestActivityByReport,
    latestStatusUpdateByReport,
    error: null,
  };
}

/** Build a display name; middle name is abbreviated to its initial only. */
export function formatReporterName(reporter: MapReportReporter): string {
  return (
    formatNameWithMiddleInitial(reporter.firstName, reporter.middleName, reporter.lastName) ||
    'Resident'
  );
}

/** First initial for avatar fallback (no profile photo stored yet). */
export function reporterInitial(reporter: MapReportReporter): string {
  return normalizeName(reporter.firstName).charAt(0).toLocaleUpperCase() || 'R';
}

/** Human-readable location label for a map report. */
export function formatReportLocation(report: MapReportMarker): string {
  if (report.addressText?.trim()) return report.addressText.trim();
  return `${report.latitude.toFixed(5)}, ${report.longitude.toFixed(5)}`;
}

function isMapReportRow(value: unknown): value is Record<string, unknown> & { id: string; reporter_id: string } {
  return Boolean(value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' && value.id
    && 'reporter_id' in value && typeof value.reporter_id === 'string' && value.reporter_id);
}

function numericCoordinate(value: unknown): number {
  return typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
}

/** Fetch pins for the interactive map (includes reporter, location, media). */
export async function fetchMapReports(options?: {
  ownOnly?: boolean;
  barangayId?: string | null;
  includePending?: boolean;
  /** Read every RLS-authorized page. Intended for virtualized list screens. */
  loadAll?: boolean;
  /** Add status-change and official-comment timestamps for resident feed sorting. */
  includeLatestActivity?: boolean;
  /** List screens request thumbnails; maps leave this false to load no media. */
  includeMediaSummaries?: boolean;
  /** Server-side row cap for the current page. */
  limit?: number;
  offset?: number;
}): Promise<{
  reports: MapReportMarker[];
  error: string | null;
}> {
  const session = options?.ownOnly || options?.includePending !== false
    ? await getActiveSession()
    : null;
  if (options?.ownOnly && !session?.user.id) return { reports: [], error: 'Sign in to view your reports.' };
  const fetchRows = async (selectFields: string) => {
    const rows: Record<string, unknown>[] = [];
    let pageStart = 0;

    while (true) {
      let reportQuery = supabase
        .from('reports_map')
        .select(selectFields)
        .order('created_at', { ascending: false })
        .order('id', { ascending: true });

      if (options?.ownOnly) reportQuery = reportQuery.eq('reporter_id', session!.user.id);

      if (options?.barangayId) {
        reportQuery = reportQuery.eq('barangay_id', options.barangayId);
      }

      const requestedLimit = Math.max(
        1,
        Math.min(options?.limit ?? REPORT_PAGE_SIZE, REPORT_PAGE_SIZE),
      );
      reportQuery = options?.loadAll
        ? reportQuery.range(pageStart, pageStart + REPORT_PAGE_SIZE - 1)
        : reportQuery.range(
            options?.offset ?? 0,
            (options?.offset ?? 0) + requestedLimit - 1,
          );

      const pageResult = await reportQuery;
      if (pageResult.error) {
        return { data: null, error: pageResult.error };
      }

      const pageRows: unknown = pageResult.data ?? [];
      if (!Array.isArray(pageRows) || !pageRows.every(isMapReportRow)
        || (options?.ownOnly && pageRows.some(row => row.reporter_id !== session?.user.id))) {
        return { data: null, error: { message: 'Could not read your report list. Try again.' } };
      }
      rows.push(...pageRows);

      if (!options?.loadAll || pageRows.length === 0) break;

      // Advance by the rows actually returned because the server may enforce a
      // lower maximum page size than the client requested.
      pageStart += pageRows.length;
    }

    return { data: rows, error: null };
  };

  let result = await fetchRows(REPORTS_MAP_SELECT);
  if (result.error && isProfilePhotoSchemaMissing(result.error.message)) {
    result = await fetchRows(REPORTS_MAP_LEGACY_SELECT);
  }
  const { data, error } = result;

  if (error) {
    return { reports: [], error: error.message };
  }

  const baseRows = (data ?? []).filter(
    (row) =>
      Number.isFinite(numericCoordinate(row.latitude)) &&
      Number.isFinite(numericCoordinate(row.longitude)),
  );

  const reportIds = baseRows.map((row) => String(row.id));
  const activityPromise = options?.includeLatestActivity
    ? fetchLatestReportActivity(reportIds)
    : Promise.resolve({
        latestActivityByReport: new Map<string, string>(),
        latestStatusUpdateByReport: new Map<string, string>(),
        error: null,
      });
  const mediaByReport = new Map<string, ReportMediaAttachment[]>();
  let mediaLoadError: string | null = null;

  // Media is optional for pins — never wipe the whole map if signing fails.
  if (options?.includeMediaSummaries && reportIds.length > 0) {
    const mediaRows: {
      id: unknown;
      report_id: unknown;
      type: unknown;
      storage_path: unknown;
      thumbnail_storage_path?: unknown;
      display_storage_path?: unknown;
      width?: unknown;
      height?: unknown;
      duration_seconds: unknown;
    }[] = [];

    // Keep each PostgREST URL bounded when a community has many reports.
    for (const reportIdBatch of chunkItems(reportIds, REPORT_MEDIA_BATCH_SIZE)) {
      let mediaResult = await supabase
        .from('report_media')
        .select('id, report_id, type, storage_path, thumbnail_storage_path, display_storage_path, duration_seconds, width, height, position')
        .in('report_id', reportIdBatch)
        .order('position', { ascending: true });

      if (
        mediaResult.error &&
        /thumbnail_storage_path|display_storage_path|width|height/i.test(
          mediaResult.error.message,
        )
      ) {
        mediaResult = await supabase
          .from('report_media')
          .select('id, report_id, type, storage_path, duration_seconds, position')
          .in('report_id', reportIdBatch)
          .order('position', { ascending: true }) as unknown as typeof mediaResult;
      }
      const { data: mediaBatch, error: mediaQueryError } = mediaResult;

      if (mediaQueryError) {
        mediaLoadError = `Could not load some report attachments: ${mediaQueryError.message}`;
        continue;
      }

      mediaRows.push(...(mediaBatch ?? []));
    }

    const paths = mediaRows
      .map((row) => String(row.thumbnail_storage_path ?? ''))
      .filter(Boolean);
    const signedResult = await resolveSignedMediaUrls({
      bucket: REPORT_MEDIA_BUCKET,
      storagePaths: paths,
      variant: 'thumbnail',
    });
    if (signedResult.error) {
      mediaLoadError = `Could not open some report thumbnails: ${signedResult.error}`;
    }

    for (const row of mediaRows) {
      const reportId = String(row.report_id);
      const storagePath = String(row.storage_path);
      const thumbnailStoragePath = row.thumbnail_storage_path
        ? String(row.thumbnail_storage_path)
        : null;
      const thumbnailUrl = thumbnailStoragePath
        ? signedResult.urls.get(thumbnailStoragePath) ?? null
        : null;

      const list = mediaByReport.get(reportId) ?? [];
      list.push({
        id: String(row.id),
        type: row.type === 'video' ? 'video' : 'photo',
        url: thumbnailUrl ?? '',
        thumbnailUrl,
        storagePath,
        thumbnailStoragePath,
        displayStoragePath: row.display_storage_path
          ? String(row.display_storage_path)
          : null,
        durationSeconds:
          row.duration_seconds == null ? null : Number(row.duration_seconds),
        width: row.width == null ? null : Number(row.width),
        height: row.height == null ? null : Number(row.height),
        detailUrlResolved: false,
      });
      mediaByReport.set(reportId, list);
    }
  }

  const activityResult = await activityPromise;
  if (activityResult.error) {
    return {
      reports: [],
      error: `Could not load report activity: ${activityResult.error}`,
    };
  }

  const serverReports: MapReportMarker[] = baseRows.map((row) => ({
    id: String(row.id),
    title: String(row.title ?? ''),
    description: String(row.description ?? ''),
    incidentType: isIncidentType(row.incident_type) ? row.incident_type : null,
    incidentTypeOther: row.incident_type_other
      ? String(row.incident_type_other)
      : null,
    status: String(row.status ?? 'unverified'),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    addressText: row.address_text ? String(row.address_text) : null,
    barangay_id: row.barangay_id ? String(row.barangay_id) : null,
    created_at: String(row.created_at ?? ''),
      latestActivityAt:
        activityResult.latestActivityByReport.get(String(row.id)) ??
      String(row.created_at ?? ''),
    latestStatusUpdateAt: activityResult.latestStatusUpdateByReport.get(String(row.id)),
    reporter: {
      id: String(row.reporter_id ?? ''),
      firstName: String(row.reporter_first_name ?? ''),
      lastName: String(row.reporter_last_name ?? ''),
      middleName: row.reporter_middle_name ? String(row.reporter_middle_name) : null,
      avatarPath: row.reporter_avatar_path ? String(row.reporter_avatar_path) : null,
    },
    media: mediaByReport.get(String(row.id)) ?? [],
    mediaError: mediaLoadError,
    mediaDetailLoaded: false,
    upvoteCount: Number(row.upvote_count ?? 0),
    commentCount: Number(row.comment_count ?? 0),
  }));

  let pendingMarkers: MapReportMarker[] = [];
  if (options?.includePending !== false && session?.user.id) {
    // Only resident-facing maps use the device-local upload queue. Official
    // maps show database-authorized records exclusively.
    const ownerId = session.user.id;
    const pending = await getPendingReports(ownerId, { strict: true }).catch(() => null);
    if (!pending) return { reports: [], error: 'Saved reports are unavailable. Retry to refresh the map.' };
    const serverIds = new Set(serverReports.map((r) => r.id));
    const { profile: loadedProfile } = await fetchMyProfile();
    if ((await getActiveSession())?.user.id !== ownerId) return { reports: [], error: null };
    const profile = loadedProfile?.id === ownerId ? loadedProfile : null;
    pendingMarkers = pending
      .filter((queued) => !queued.terminalErrorCode)
      .filter((queued) => !serverIds.has(queued.id))
      .filter(
        (queued) =>
          !options?.barangayId || queued.barangayId === options.barangayId,
      )
      .map((queued) => ({
        id: queued.id,
        title: queued.title,
        description: queued.description,
        incidentType: queued.incidentType ?? null,
        incidentTypeOther: queued.incidentTypeOther ?? null,
        status: 'unverified',
        latitude: queued.position.latitude,
        longitude: queued.position.longitude,
        addressText: queued.addressText ?? null,
        barangay_id: queued.barangayId ?? null,
        created_at: queued.createdAt,
        latestActivityAt: queued.createdAt,
        reporter: {
          id: ownerId,
          firstName: profile?.first_name?.trim() || 'Resident',
          lastName: profile?.last_name?.trim() || '',
          middleName: profile?.middle_name?.trim() || null,
          avatarPath: profile?.avatar_path ?? null,
        },
        media: queued.media.map((item) => ({
          id: item.id,
          type: item.type,
          url:
            item.type === 'photo'
              ? item.displayLocalUri ?? item.localUri
              : item.localUri,
          thumbnailUrl:
            item.thumbnailLocalUri ??
            (item.type === 'photo' ? item.localUri : null),
          storagePath: null,
          thumbnailStoragePath: null,
          displayStoragePath: null,
          durationSeconds: item.durationSeconds,
          width: item.width ?? null,
          height: item.height ?? null,
          detailUrlResolved: true,
        })),
        upvoteCount: 0,
        commentCount: 0,
        isPending: true,
        allowExactLocation: queued.allowExactLocation === true,
        mediaDetailLoaded: true,
      }));
  }

  const reports = [...pendingMarkers, ...serverReports].sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
  );

  return addResidentLifecycle(reports);
}

/**
 * Refresh one opened report without reloading the feed or every map marker.
 * This is intentionally separate from fetchMapReports: detail pull-to-refresh
 * should only query and re-sign media for the report the user is viewing.
 */
export async function fetchMapReportById(
  reportId: string,
  options?: { ownOnly?: boolean },
): Promise<{ report: MapReportMarker | null; error: string | null }> {
  const session = options?.ownOnly ? await getActiveSession() : null;
  if (options?.ownOnly && !session?.user.id) return { report: null, error: 'Sign in to view your report.' };
  const fetchReport = (selectFields: string) => {
    let query = supabase
      .from('reports_map')
      .select(selectFields)
      .eq('id', reportId);
    if (options?.ownOnly) query = query.eq('reporter_id', session!.user.id);
    return query.maybeSingle();
  };

  let reportResult = await fetchReport(REPORTS_MAP_SELECT);
  if (reportResult.error && isProfilePhotoSchemaMissing(reportResult.error.message)) {
    reportResult = await fetchReport(REPORTS_MAP_LEGACY_SELECT);
  }
  const { error } = reportResult;
  const row: unknown = reportResult.data;

  if (error) return { report: null, error: error.message };
  if (!isMapReportRow(row) || row.id.toLowerCase() !== reportId.trim().toLowerCase()
    || (options?.ownOnly && row.reporter_id !== session?.user.id)) {
    return { report: null, error: 'This report is no longer available.' };
  }

  const latitude = numericCoordinate(row.latitude);
  const longitude = numericCoordinate(row.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return { report: null, error: 'This report has an invalid location.' };
  }

  const activityPromise = fetchLatestReportActivity([reportId]);
  const media: ReportMediaAttachment[] = [];
  let mediaResult = await supabase
    .from('report_media')
    .select('id, type, storage_path, thumbnail_storage_path, display_storage_path, duration_seconds, file_size_bytes, width, height, position')
    .eq('report_id', reportId)
    .order('position', { ascending: true });

  if (
    mediaResult.error &&
    /thumbnail_storage_path|display_storage_path|file_size_bytes|width|height/i.test(
      mediaResult.error.message,
    )
  ) {
    mediaResult = await supabase
      .from('report_media')
      .select('id, type, storage_path, duration_seconds, position')
      .eq('report_id', reportId)
      .order('position', { ascending: true }) as unknown as typeof mediaResult;
  }
  const { data: mediaRows, error: mediaQueryError } = mediaResult;

  let mediaError: string | null = mediaQueryError
    ? `Could not load report attachments: ${mediaQueryError.message}`
    : null;
  const detailPaths = (mediaRows ?? []).map((mediaRow) => {
    const isVideo = mediaRow.type === 'video';
    return isVideo
      ? String(mediaRow.storage_path)
      : String(mediaRow.display_storage_path ?? mediaRow.storage_path);
  });
  const thumbnailPaths = (mediaRows ?? [])
    .map((mediaRow) => String(mediaRow.thumbnail_storage_path ?? ''))
    .filter(Boolean);
  if (detailPaths.length > 0) {
    const [detailResult, thumbnailResult] = await Promise.all([
      resolveSignedMediaUrls({
        bucket: REPORT_MEDIA_BUCKET,
        storagePaths: detailPaths,
        variant: 'detail',
      }),
      resolveSignedMediaUrls({
        bucket: REPORT_MEDIA_BUCKET,
        storagePaths: thumbnailPaths,
        variant: 'thumbnail',
      }),
    ]);

    if (detailResult.error) {
      mediaError = `Could not open report attachments: ${detailResult.error}`;
    }

    (mediaRows ?? []).forEach((mediaRow) => {
      const storagePath = String(mediaRow.storage_path);
      const displayStoragePath = mediaRow.display_storage_path
        ? String(mediaRow.display_storage_path)
        : null;
      const thumbnailStoragePath = mediaRow.thumbnail_storage_path
        ? String(mediaRow.thumbnail_storage_path)
        : null;
      const detailPath = mediaRow.type === 'video'
        ? storagePath
        : displayStoragePath ?? storagePath;
      const url = detailResult.urls.get(detailPath);
      if (!url) return;
      media.push({
        id: String(mediaRow.id),
        type: mediaRow.type === 'video' ? 'video' : 'photo',
        url,
        thumbnailUrl: thumbnailStoragePath
          ? thumbnailResult.urls.get(thumbnailStoragePath) ?? null
          : null,
        storagePath,
        thumbnailStoragePath,
        displayStoragePath,
        durationSeconds:
          mediaRow.duration_seconds == null
            ? null
            : Number(mediaRow.duration_seconds),
        width: mediaRow.width == null ? null : Number(mediaRow.width),
        height: mediaRow.height == null ? null : Number(mediaRow.height),
        detailUrlResolved: true,
      });
    });
  }

  const activityResult = await activityPromise;

  const lifecycleResult = await addResidentLifecycle([{
      id: String(row.id),
      title: String(row.title ?? ''),
      description: String(row.description ?? ''),
      incidentType: isIncidentType(row.incident_type) ? row.incident_type : null,
      incidentTypeOther: row.incident_type_other
        ? String(row.incident_type_other)
        : null,
      status: String(row.status ?? 'unverified'),
      latitude,
      longitude,
      addressText: row.address_text ? String(row.address_text) : null,
      barangay_id: row.barangay_id ? String(row.barangay_id) : null,
      created_at: String(row.created_at ?? ''),
      latestStatusUpdateAt: activityResult.error
        ? undefined
        : activityResult.latestStatusUpdateByReport.get(reportId),
      reporter: {
        id: String(row.reporter_id ?? ''),
        firstName: String(row.reporter_first_name ?? ''),
        lastName: String(row.reporter_last_name ?? ''),
        middleName: row.reporter_middle_name
          ? String(row.reporter_middle_name)
          : null,
        avatarPath: row.reporter_avatar_path ? String(row.reporter_avatar_path) : null,
      },
      media,
      mediaError,
      mediaDetailLoaded: true,
      upvoteCount: Number(row.upvote_count ?? 0),
      commentCount: Number(row.comment_count ?? 0),
    }]);
  return { report: lifecycleResult.reports[0] ?? null, error: lifecycleResult.error };
}

/**
 * Persist a report to the local offline queue, then kick off a background flush.
 * The user's work is safe the moment this resolves; uploads + the create-report
 * Edge Function run afterwards and retry idempotently on reconnect. Title is
 * required; description is required.
 */
export async function enqueueResidentReport(
  ownerId: string,
  input: SubmitReportInput,
  draftRouteName?: string,
): Promise<{ reportId: string | null; error: string | null }> {
  const title = input.title.trim();
  const description = input.description.trim();
  const incidentTypeOther = input.incidentTypeOther?.trim();

  if (!title) {
    return { reportId: null, error: 'Title is required.' };
  }
  if (!description) {
    return { reportId: null, error: 'Description of the report is required.' };
  }
  if (input.incidentType === 'other' && !incidentTypeOther) {
    return { reportId: null, error: 'Specify the incident type.' };
  }

  const barangayId = input.barangayId.trim();
  if (!barangayId) {
    return { reportId: null, error: 'Select a barangay before submitting.' };
  }

  const mediaError = validateCapturedMedia(input.media);
  if (mediaError) return { reportId: null, error: mediaError };

  const session = await getActiveSession();
  if (!session?.user?.id) {
    return { reportId: null, error: 'Sign in to submit a report.' };
  }
  if (session.user.id !== ownerId) {
    return { reportId: null, error: 'Your account changed. Open the report form again.' };
  }

  // Fold the optional user location note into the stored address_text so it
  // lands in the reports table alongside the geocoded label.
  const label = input.addressText?.trim();
  const note = input.locationNote?.trim();
  const addressText = note
    ? label
      ? `${label} (${note})`
      : note
    : label || undefined;

  const reportId = randomUuid();
  const media: QueuedMedia[] = input.media.map((item) => ({
    ...item,
    uploadStatus: 'pending',
  }));

  try {
    await enqueueReport(ownerId, {
      id: reportId,
      draftRouteName,
      draftLocationNote: draftRouteName ? note ?? '' : undefined,
      title,
      description,
      position: input.position,
      devicePosition: input.devicePosition,
      incidentType: input.incidentType,
      incidentTypeOther:
        input.incidentType === 'other' ? incidentTypeOther : undefined,
      addressText,
      barangayId,
      showReporterName: input.showReporterName === true,
      showReporterAvatar: input.showReporterAvatar === true,
      allowExactLocation: input.allowExactLocation === true,
      media,
      status: draftRouteName ? 'draft' : 'pending',
      createdAt: new Date().toISOString(),
    });
  } catch {
    return { reportId: null, error: 'Could not save your report locally.' };
  }

  if (draftRouteName) return { reportId, error: null };
  // Let the map show a pending pin immediately, then upload in the background.
  notifyReportQueueChange();
  void flushReportQueue(ownerId);

  return { reportId, error: null };
}
