import { isIncidentType, type IncidentType } from './incidentTypes';
import { supabase } from './supabase';
import { RESIDENT_STAGE_TONES, residentStageTone, type LifecycleSummary, type StageTone } from './reportLifecycle';
import { mapPublicReportRows, resolvePublicPhotoRows, type PublicResidentReport } from './reportPublication';
import { mapPublicPhotoUrlPairs, publicPhotoPaths } from './publicPhotoPairs';

export type PublicIncidentStatusFilter = 'all' | 'confirmed' | 'response_ongoing' | 'resolved' | 'withdrawn';
export const PUBLIC_INCIDENT_STATUS_OPTIONS: { value: PublicIncidentStatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'response_ongoing', label: 'Response ongoing' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'withdrawn', label: 'Corrections' },
];

export function publicIncidentLifecycle(publicStatus: string): LifecycleSummary | null {
  if (!['confirmed', 'response_ongoing', 'resolved', 'withdrawn'].includes(publicStatus)) return null;
  return {
    primaryStage: publicStatus as 'confirmed' | 'response_ongoing' | 'resolved' | 'withdrawn',
    coordinationBadge: null,
    summaryMissing: false,
  };
}

export function publicIncidentLocationLabel(incident: PublicIncident): string {
  if (incident.publicLocationMode === 'exact_shared' && incident.exactLocation) {
    return `Exact location shared by the reporter Â· Brgy. ${incident.barangayName}`;
  }
  if (incident.publicLocationMode === 'exact_for_safety' && incident.exactLocation) {
    return `Safety location · ${incident.barangayName}: ${incident.exactLocation.reason}`;
  }
  if (incident.publicLocationMode === 'approximate_area' && incident.approximateArea) {
    return `Approximate location · Brgy. ${incident.barangayName}`;
  }
  return `Brgy. ${incident.barangayName} · Location kept private`;
}

/** Only reporter-consented and officially approved exact report locations may become resident map pins. */
export function publicIncidentHasMapLocation(incident: PublicIncident): boolean {
  if (!incident.exactLocation
      || !Number.isFinite(incident.exactLocation.latitude)
      || !Number.isFinite(incident.exactLocation.longitude)) return false;
  if (incident.publicLocationMode === 'exact_shared') return true;
  // Legacy official incident records have a separate safety exception that
  // requires an explicit reason; resident report posts never use this mode.
  return incident.publicLocationMode === 'exact_for_safety'
    && !incident.reportId
    && typeof incident.exactLocation.reason === 'string'
    && Boolean(incident.exactLocation.reason.trim());
}

/** Short label for compact rows; location precision stays in the detail view. */
export function publicIncidentBarangayLabel(incident: PublicIncident): string {
  return `Brgy. ${incident.barangayName}`;
}

export function publicIncidentStatusLabel(status: string): string {
  if (status === 'response_ongoing') return 'Response ongoing';
  if (status === 'resolved') return 'Resolved';
  if (status === 'withdrawn') return 'Confirmation withdrawn';
  return status === 'confirmed' ? 'Confirmed' : 'Incident update';
}

export function publicIncidentTone(status: string): StageTone {
  const lifecycle = publicIncidentLifecycle(status);
  return lifecycle ? residentStageTone(lifecycle) : RESIDENT_STAGE_TONES.confirmed;
}

export type PublicIncident = {
  incidentCaseId: string;
  /** Distinguishes individual screened resident posts that share one incident. */
  reportId?: string;
  reporterName?: string | null;
  reporterAvatarUrl?: string | null;
  incidentType: IncidentType | null;
  publicTypeLabel: string;
  /** Screened copy of the resident report. Officials publish it; it is never the raw report. */
  publicTitle: string | null;
  publicCaption: string | null;
  publicLandmark: string | null;
  engagement: IncidentEngagement;
  barangayName: string;
  publicLocationMode: 'barangay_only' | 'approximate_area' | 'exact_for_safety' | 'exact_shared';
  approximateArea: { latitude: number; longitude: number } | null;
  exactLocation: { latitude: number; longitude: number; reason: string } | null;
  publicStatus: string;
  confirmedAt: string | null;
  lastPublicUpdateAt: string | null;
  latestPublicUpdate: string | null;
  publicSummary: string | null;
  publicCorrection: string | null;
  linkedReportCount: number;
  publicPhotoIdentities: string[];
  publicPhotoThumbnails: (string | null)[];
  publicPhotoDisplays: (string | null)[];
  photoError: string | null;
};
export type PublicIncidentUpdate = { occurredAt: string; entryType: string; publicText: string };
export type IncidentEngagement = { upvoteCount: number; commentCount: number; hasUpvoted: boolean };
type PublicRow = Record<string, unknown>;

/** Preserve separate report posts while replacing refreshed versions of the same post. */
export function mergePublicIncidentPosts(current: PublicIncident[], incoming: PublicIncident[]): PublicIncident[] {
  return [...new Map([...current, ...incoming].map(incident => [
    incident.reportId ? `report:${incident.reportId}` : `incident:${incident.incidentCaseId}`, incident,
  ])).values()];
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function mapPublicIncidentRow(row: PublicRow, signed?: Awaited<ReturnType<typeof resolvePublicPhotoRows>>): PublicIncident {
  const publicLocationMode = row.public_location_mode === 'exact_for_safety'
    ? 'exact_for_safety' : row.public_location_mode === 'approximate_area' ? 'approximate_area' : 'barangay_only';
  const approximateArea = publicLocationMode === 'approximate_area' && row.approx_latitude != null && row.approx_longitude != null
    ? { latitude: Number(row.approx_latitude), longitude: Number(row.approx_longitude) } : null;
  const exactLocation = publicLocationMode === 'exact_for_safety' && row.exact_latitude != null && row.exact_longitude != null && optionalText(row.safety_location_reason)
    ? { latitude: Number(row.exact_latitude), longitude: Number(row.exact_longitude), reason: String(row.safety_location_reason) } : null;
  const photoPairs = signed ? mapPublicPhotoUrlPairs(
    row.public_photo_display_paths,
    row.public_photo_thumbnail_paths,
    signed.urls,
  ) : [];
  return {
    incidentCaseId: String(row.incident_case_id),
    incidentType: isIncidentType(row.incident_type) ? row.incident_type : null,
    publicTypeLabel: String(row.public_type_label ?? 'Incident'),
    publicTitle: optionalText(row.public_title),
    publicCaption: optionalText(row.public_caption),
    publicLandmark: optionalText(row.public_landmark),
    engagement: {
      upvoteCount: Number(row.support_count ?? 0),
      commentCount: Number(row.comment_count ?? 0),
      hasUpvoted: row.has_supported === true,
    },
    barangayName: String(row.barangay_name ?? 'Municipality'),
    publicLocationMode, approximateArea, exactLocation,
    publicStatus: String(row.public_status ?? 'confirmed'),
    confirmedAt: optionalText(row.confirmed_at), lastPublicUpdateAt: optionalText(row.last_public_update_at),
    latestPublicUpdate: optionalText(row.latest_public_update), publicSummary: optionalText(row.public_summary),
    publicCorrection: optionalText(row.public_correction), linkedReportCount: Number(row.linked_report_count ?? 0),
    publicPhotoIdentities: photoPairs.map((pair) => pair.identity),
    publicPhotoThumbnails: photoPairs.map((pair) => pair.thumbnailUrl),
    publicPhotoDisplays: photoPairs.map((pair) => pair.displayUrl),
    photoError: signed && publicPhotoPaths(row).some(path => !signed.urls.has(path)) ? signed.error : null,
  };
}

export function mapPublicReportToIncident(report: PublicResidentReport): PublicIncident {
  return {
    incidentCaseId: report.incidentCaseId,
    reportId: report.reportId,
    reporterName: report.reporterName,
    reporterAvatarUrl: report.reporterAvatarUrl,
    incidentType: report.incidentType,
    publicTypeLabel: report.publicTypeLabel,
    publicTitle: report.publicTitle,
    publicCaption: report.publicDescription,
    publicLandmark: null,
    engagement: report.engagement,
    barangayName: report.barangayName,
    publicLocationMode: report.publicLocationMode,
    approximateArea: report.approximateArea,
    exactLocation: report.exactLocation ? { ...report.exactLocation, reason: '' } : null,
    publicStatus: report.publicStatus,
    confirmedAt: report.confirmedAt ?? report.createdAt,
    lastPublicUpdateAt: report.latestPublicUpdateAt,
    latestPublicUpdate: report.latestPublicUpdate,
    publicSummary: report.publicSummary,
    publicCorrection: report.publicCorrection,
    linkedReportCount: 1,
    publicPhotoIdentities: report.publicPhotos.map((pair) => pair.identity),
    publicPhotoThumbnails: report.publicPhotos.map((pair) => pair.thumbnailUrl),
    publicPhotoDisplays: report.publicPhotos.map((pair) => pair.displayUrl),
    photoError: report.photoError,
  };
}

export async function fetchPublicIncidents(options?: {
  barangayId?: string | null;
  limit?: number;
  offset?: number;
  includeMedia?: boolean;
  signal?: AbortSignal;
}): Promise<{
  incidents: PublicIncident[]; error: string | null;
}> {
  try {
    const query = supabase.rpc('list_public_community_posts', {
      p_barangay_id: options?.barangayId ?? null,
      p_limit: Math.max(1, Math.min(options?.limit ?? 50, 100)),
      p_offset: Math.max(0, options?.offset ?? 0),
    });
    const { data, error } = await (options?.signal ? query.abortSignal(options.signal) : query);
    if (error) return { incidents: [], error: error.message };
    if (options?.signal?.aborted) return { incidents: [], error: 'Public report lookup interrupted.' };
    const posts = ((data ?? []) as { post_kind?: unknown; post_data?: unknown }[]).map(post => {
      const { post_kind: kind, post_data: data } = post;
      if ((kind !== 'report' && kind !== 'incident') || !data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Invalid public post');
      }
      const row = data as PublicRow;
      if (!optionalText(row.incident_case_id) || (kind === 'report' && !optionalText(row.report_id))) {
        throw new Error('Invalid public post identity');
      }
      return { kind, row };
    });
    const includeMedia = options?.includeMedia !== false;
    // Sign only paths from the public projection, once per page and bucket.
    const photos = includeMedia ? resolvePublicPhotoRows(posts.map(post => post.row)) : undefined;
    const [reports, signedPhotos] = await Promise.all([
      mapPublicReportRows(posts.filter(post => post.kind === 'report').map(post => post.row), { includeMedia, photos }),
      photos,
    ]);
    let reportIndex = 0;
    const incidents = posts.map(({ kind, row }) => kind === 'report'
      ? mapPublicReportToIncident(reports[reportIndex++]) : mapPublicIncidentRow(row, signedPhotos));
    return { incidents, error: null };
  } catch {
    return { incidents: [], error: 'Could not load incidents. Check your connection and try again.' };
  }
}

export async function fetchPublicIncident(incidentCaseId: string): Promise<{
  incident: PublicIncident | null; updates: PublicIncidentUpdate[]; error: string | null;
}> {
  try {
    const { data, error } = await supabase.rpc('get_public_incident', { p_incident_case_id: incidentCaseId });
    if (error || !data?.incident) return { incident: null, updates: [], error: error?.message ?? 'This incident is no longer publicly available.' };
    const row = data.incident as PublicRow;
    const incident = mapPublicIncidentRow(row, await resolvePublicPhotoRows([row]));
    const updates = ((data.updates ?? []) as PublicRow[]).filter((row) => optionalText(row.public_text)).map((row) => ({
      occurredAt: String(row.occurred_at), entryType: String(row.entry_type), publicText: String(row.public_text),
    }));
    return { incident, updates, error: null };
  } catch {
    return { incident: null, updates: [], error: 'Could not load this incident. Check your connection and try again.' };
  }
}

export async function fetchIncidentEngagement(incidentCaseId: string, toggleSupport = false): Promise<{
  engagement: IncidentEngagement | null; error: string | null;
}> {
  try {
    const { data, error } = await supabase.rpc(toggleSupport ? 'toggle_incident_upvote' : 'get_incident_engagement', { p_incident_case_id: incidentCaseId });
    return { engagement: error || !data ? null : {
      upvoteCount: Number(data.upvote_count ?? 0), commentCount: Number(data.comment_count ?? 0), hasUpvoted: data.has_upvoted === true,
    }, error: error?.message ?? null };
  } catch {
    return { engagement: null, error: 'Could not load incident support. Check your connection and try again.' };
  }
}
