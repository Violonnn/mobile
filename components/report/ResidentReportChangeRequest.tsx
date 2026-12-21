import React, { useRef, useState } from 'react';
import { Alert, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { randomUuid } from '../../lib/reportMedia';
import { supabase } from '../../lib/supabase';
import { colors, spacing } from '../../styles/theme';

type Kind = 'correction' | 'withdrawal';

export default function ResidentReportChangeRequest({ reportId }: { reportId: string }) {
  const [kind, setKind] = useState<Kind | null>(null);
  const [reason, setReason] = useState('');
  const [feedback, setFeedback] = useState('');
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const requestId = useRef<string | null>(null);

  function edit(nextKind: Kind | null, nextReason: string) {
    requestId.current = null;
    setKind(nextKind);
    setReason(nextReason);
    setFeedback('');
  }

  async function submit() {
    const note = reason.trim();
    if (!kind || !note || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setFeedback('');
    const id = requestId.current ?? randomUuid();
    requestId.current = id;
    try {
      const { data, error } = await supabase.rpc('request_resident_report_change', {
        p_request_id: id, p_report_id: reportId, p_kind: kind, p_reason: note,
      });
      if (error || data !== id) throw new Error('Request unavailable');
      edit(null, '');
      setFeedback('Request sent for review.');
    } catch {
      setFeedback('Could not send your request. Try again.');
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  function confirm() {
    if (kind !== 'withdrawal') { void submit(); return; }
    Alert.alert('Request withdrawal?', 'Your report and evidence will be kept for review.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Send request', onPress: () => void submit() },
    ]);
  }

  const actionStyle = { color: colors.primary, paddingVertical: spacing.sm };
  return <View style={{ gap: spacing.sm }}>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md }}>
      <TouchableOpacity accessibilityRole='button' disabled={sending} onPress={() => edit('correction', '')}>
        <Text style={actionStyle}>Request correction</Text>
      </TouchableOpacity>
      <TouchableOpacity accessibilityRole='button' disabled={sending} onPress={() => edit('withdrawal', '')}>
        <Text style={actionStyle}>Request withdrawal</Text>
      </TouchableOpacity>
    </View>
    {kind ? <>
      <TextInput accessibilityLabel={kind === 'correction' ? 'Correction reason' : 'Withdrawal reason'}
        placeholder={kind === 'correction' ? 'Describe the correction' : 'Reason for withdrawal'}
        value={reason} onChangeText={(value) => edit(kind, value)} maxLength={1000} multiline editable={!sending}
        style={{ borderWidth: 1, borderColor: colors.border, padding: spacing.sm, color: colors.text }} />
      <TouchableOpacity accessibilityRole='button' disabled={sending || !reason.trim()} onPress={confirm}>
        <Text style={actionStyle}>{sending ? 'Sending request…' : 'Send request'}</Text>
      </TouchableOpacity>
    </> : null}
    {feedback ? <Text accessibilityLiveRegion='polite' style={{ color: colors.text }}>{feedback}</Text> : null}
  </View>;
}
