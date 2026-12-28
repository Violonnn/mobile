import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';

import { fetchPublicIncidents, mergePublicIncidentPosts, type IncidentEngagement, type PublicIncident } from '../lib/publicIncidents';
import { subscribeToReportPublicationChanges } from '../lib/reportPublication';

export function usePublicIncidents(options?: { barangayId?: string | null; enabled?: boolean; loadAll?: boolean; includeMedia?: boolean }) {
  const barangayId = options?.barangayId ?? null;
  const enabled = options?.enabled ?? true;
  const loadAll = options?.loadAll ?? false;
  const includeMedia = options?.includeMedia ?? true;
  const [incidents, setIncidents] = useState<PublicIncident[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const scopeKey = `${barangayId ?? 'all'}:${loadAll}:${includeMedia}`;
  const [loadedScopeKey, setLoadedScopeKey] = useState<string | null>(null);
  const focused = useRef(false);
  const request = useRef<AbortController | null>(null);
  const nextOffset = useRef(0);
  const pageSize = loadAll ? 100 : 50;
  const refresh = useCallback(async (supersede: boolean) => {
    if (!enabled || !focused.current || (request.current && !supersede)) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const fetchedIncidents: PublicIncident[] = [];
    let offset = 0;
    let resultError: string | null = null;
    try {
      while (true) {
        const result = await fetchPublicIncidents({ barangayId, limit: pageSize, offset, includeMedia, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (result.error) {
          resultError = result.error;
          break;
        }
        fetchedIncidents.push(...result.incidents);
        offset += result.incidents.length;
        if (!loadAll || result.incidents.length < pageSize) break;
      }
      nextOffset.current = offset;
      setLoading(false);
      setLoadedScopeKey(scopeKey);
      setError(resultError);
      // A failed refresh must not keep withdrawn information from prior pages.
      setIncidents(mergePublicIncidentPosts([], fetchedIncidents));
      setHasMore(!loadAll && !resultError && offset === pageSize);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoadingMore(false);
      }
    }
  }, [barangayId, enabled, includeMedia, loadAll, pageSize, scopeKey]);
  const reload = useCallback(() => refresh(true), [refresh]);
  const loadMore = useCallback(async () => {
    if (!enabled || !focused.current || loadAll || request.current || !hasMore || loadedScopeKey !== scopeKey) return;
    const controller = new AbortController();
    request.current = controller;
    setLoadingMore(true);
    try {
      const result = await fetchPublicIncidents({ barangayId, limit: pageSize, offset: nextOffset.current, includeMedia, signal: controller.signal });
      if (controller.signal.aborted) return;
      setError(result.error);
      if (result.error) return;
      // Count RPC rows, including duplicates introduced by changes between pages.
      nextOffset.current += result.incidents.length;
      setIncidents((current) => mergePublicIncidentPosts(current, result.incidents));
      setHasMore(result.incidents.length === pageSize);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoadingMore(false);
      }
    }
  }, [barangayId, enabled, hasMore, includeMedia, loadAll, loadedScopeKey, pageSize, scopeKey]);
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    focused.current = true;
    void refresh(false);
    // Public changes are delivered through a privacy-limited RPC, rather than
    // subscribing residents to private incident tables. Poll while focused.
    const timer = setInterval(() => void refresh(false), 60_000);
    return () => {
      focused.current = false;
      clearInterval(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [enabled, refresh]));
  useEffect(() => subscribeToReportPublicationChanges(() => {
    if (!enabled) return;
    // Do not keep a withdrawn name, photo, location, or post visible during refresh.
    setIncidents([]);
    setLoading(true);
    setHasMore(false);
    void reload();
  }), [enabled, reload]);
  /** Keeps feed cards in sync after a support toggle or comment without a full reload. */
  const patchEngagement = useCallback((incidentCaseId: string, engagement: IncidentEngagement) => {
    setIncidents((current) => current.map((incident) =>
      incident.incidentCaseId === incidentCaseId ? { ...incident, engagement } : incident));
  }, []);
  const scopeIsCurrent = enabled && loadedScopeKey === scopeKey;
  return { incidents: scopeIsCurrent ? incidents : [], loading: loading || !scopeIsCurrent,
    loadingMore, error: scopeIsCurrent ? error : null, hasMore: scopeIsCurrent && hasMore, reload, loadMore,
    patchEngagement };
}
