import { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { isIncidentType } from '../lib/incidentTypes';
import { subscribeToReportPublicationChanges } from '../lib/reportPublication';
import type { MapReportMarker } from '../lib/reports';
import { supabase } from '../lib/supabase';

export function useMayorMapReports(enabled = true) {
  const [reports, setReports] = useState<MapReportMarker[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  const generation = useRef(0);
  const reload = useCallback(async () => {
    if (!enabled) return;
    const current = ++generation.current;
    try {
      const { data, error: failure } = await supabase.rpc('list_mayor_situation_map');
      if (current !== generation.current) return;
      if (failure) throw failure;
      setReports((data ?? []).map((row: Record<string, unknown>): MapReportMarker => ({
        id: String(row.id), title: String(row.title), description: String(row.barangay_name),
        incidentType: isIncidentType(row.incident_type) ? row.incident_type : null,
        incidentTypeOther: null, status: String(row.status), latitude: Number(row.latitude), longitude: Number(row.longitude),
        barangay_id: typeof row.barangay_id === 'string' ? row.barangay_id : null, created_at: String(row.created_at),
        addressText: null, reporter: { id: '', firstName: '', lastName: '', middleName: null, avatarPath: null },
        media: [], upvoteCount: 0, commentCount: 0,
      })));
      setError(null);
    } catch {
      if (current !== generation.current) return;
      setReports([]);
      setError('Could not load municipal map situations.');
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [enabled]);

  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    void reload();
    const unsubscribe = subscribeToReportPublicationChanges(() => { void reload(); });
    return () => { ++generation.current; unsubscribe(); };
  }, [enabled, reload]));

  return { reports, error, loading, reload };
}
