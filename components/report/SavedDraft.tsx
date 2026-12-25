import React, { useState } from 'react';
import { Alert, Pressable, Text, TextInput, View } from 'react-native';
import { fetchBarangays, type BarangayOption } from '../../lib/barangays';
import { verifyResidentDraftOwner } from '../../lib/portalAccess';
import { confirmLocalDraft, needsDraftLocationReview, type QueuedReport } from '../../lib/reportQueue';
import { flushReportQueue, notifyReportQueueChange } from '../../lib/reportQueueFlush';
import { colors } from '../../styles/theme';
import ReportBarangayPicker from './ReportBarangayPicker';

export default function SavedDraft({ ownerId, report, draftOnly }: {
  ownerId: string; report: QueuedReport; draftOnly: boolean;
}) {
  const [choices, setChoices] = useState<BarangayOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [locationReview, setLocationReview] = useState<BarangayOption | null>(null);
  const [correctedNote, setCorrectedNote] = useState('');
  const check = async (selection?: BarangayOption, reviewedNote?: string) => {
    if (busy || draftOnly) return;
    setBusy(true);
    setError('');
    try {
      const current = await fetchBarangays({ force: true });
      if (current.error || !current.barangays.length) {
        setError('Could not verify routing. Please retry.');
        return;
      }
      if (!selection || !current.barangays.some(row => row.id === selection.id && row.name === selection.name)) {
        setChoices(current.barangays);
        if (selection || !current.barangays.some(row => row.id === report.barangayId && row.name === report.draftRouteName)) {
          setError('The directory changed. Select a current barangay.');
        }
        return;
      }
      if (!(await verifyResidentDraftOwner(ownerId))) {
        setError('Reconnect and verify resident access before sending.');
        return;
      }
      await confirmLocalDraft(ownerId, report.id, selection, reviewedNote);
      notifyReportQueueChange();
      void flushReportQueue(ownerId);
    } catch {
      setError('Could not confirm this draft. Retry to refresh.');
    } finally {
      setBusy(false);
    }
  };
  const confirm = (route: BarangayOption, reviewedNote?: string) => {
    if (reviewedNote === undefined && needsDraftLocationReview(report, route)) {
      setLocationReview(route);
      setCorrectedNote('');
      return;
    }
    Alert.alert('Send report to ' + route.name + '?', report.title, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Send', onPress: () => void check(route, reviewedNote) },
    ]);
  };
  return (
    <View style={{ padding: 12, backgroundColor: colors.offWhite }}>
      <Text>Local draft · {report.draftRouteName}</Text>
      <Text>{report.title}</Text>
      <Text>{report.description}</Text>
      <Text>{report.media.length} attachments · Not sent</Text>
      {error ? <Text accessibilityRole="alert">{error}</Text> : null}
      {!draftOnly && <Pressable accessibilityRole="button" disabled={busy}
        style={{ paddingVertical: 14 }} onPress={() => void check()}>
        <Text style={{ color: colors.navigationActive }}>{busy ? 'Checking...' : 'Check barangay and send'}</Text>
      </Pressable>}
      {!draftOnly && locationReview && (
        <View>
          <Text>Review your saved location for {locationReview.name}.</Text>
          <Text>Previous location: {report.addressText}</Text>
          <TextInput
            accessibilityLabel="Location note for the new barangay"
            placeholder="Enter any landmark or directions to keep"
            style={{ padding: 12, color: colors.text }}
            value={correctedNote}
            onChangeText={setCorrectedNote}
            maxLength={160}
          />
          <Pressable accessibilityRole="button" disabled={busy}
            onPress={() => confirm(locationReview, correctedNote)}>
            <Text>{correctedNote.trim() ? 'Use this location note' : 'Continue without a location note'}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => setLocationReview(null)}>
            <Text>Cancel location review</Text>
          </Pressable>
        </View>
      )}
      <ReportBarangayPicker visible={choices.length > 0} barangays={choices}
        selectedBarangayId={report.barangayId ?? null} loading={busy} error={null}
        onClose={() => setChoices([])} onRetry={() => void check()}
        onSelect={id => {
          const route = choices.find(row => row.id === id);
          if (route) confirm(route);
        }} />
    </View>
  );
}
