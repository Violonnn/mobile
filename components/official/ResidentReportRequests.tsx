import React, { useCallback, useState } from 'react';
import { Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { formatPublishedAt } from '../../lib/formatTime';
import { supabase } from '../../lib/supabase';
import { officialStyles as styles } from '../../styles/screens/official.styles';
import { WorkflowButton, WorkflowFeedback } from './WorkflowForm';

type Request = { id: string; kind: 'correction' | 'withdrawal'; reason: string; created_at: string };

export default function ResidentReportRequests({ reportId }: { reportId: string }) {
  const [result, setResult] = useState<{ key: string; requests: Request[] | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const requestKey = `${reportId}:${attempt}`;

  useFocusEffect(useCallback(() => {
    let active = true;
    setResult(null);
    void (async () => {
      try {
        const { data, error } = await supabase.rpc('list_resident_report_change_requests', { p_report_id: reportId });
        if (error) throw error;
        if (active) setResult({ key: requestKey, requests: (data ?? []) as Request[] });
      } catch {
        if (active) setResult({ key: requestKey, requests: null });
      }
    })();
    return () => { active = false; };
  }, [reportId, requestKey]));

  if (result?.key !== requestKey) return null;
  const { requests } = result;
  if (!requests) return <View style={styles.card}>
    <WorkflowFeedback busy={false} error='Could not load resident requests.' />
    <WorkflowButton label='Retry requests' onPress={() => setAttempt((value) => value + 1)} secondary />
  </View>;
  if (!requests.length) return null;
  return <View style={styles.card}>
    <Text accessibilityRole='header' style={styles.stateTitle}>Recent resident requests</Text>
    {requests.map((request) => <View key={request.id} style={styles.timelineItem}>
      <Text style={styles.timelineTitle}>{request.kind === 'correction' ? 'Correction requested' : 'Withdrawal requested'}</Text>
      <Text style={styles.timelineMeta}>{formatPublishedAt(request.created_at)}</Text>
      <Text style={styles.timelineNote}>{request.reason}</Text>
    </View>)}
  </View>;
}
