import React, { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { getActiveSession } from '../../lib/auth';
import { discardCapture, discardRejected, getPendingReports, interruptedCaptures, localDrafts, resumeQueueCleanup, type QueuedReport } from '../../lib/reportQueue';
import { deletePersistedReportMedia, persistedReportPreview, type CapturedMedia } from '../../lib/reportMedia';
import { flushReportQueue, notifyReportQueueChange, onReportQueueChange } from '../../lib/reportQueueFlush';
import { colors } from '../../styles/theme';
import MediaPreview from './MediaPreview';
import SavedDraft from './SavedDraft';

type Entry = { id: string; capture: boolean; label: string; media: CapturedMedia[] };
type Saved = { drafts: QueuedReport[]; waiting: QueuedReport[]; rejected: Entry[] };
type Props = { draftOnly: boolean; ownerId: string; activeIds: string[] };

export default function SavedEvidence(props: Props) {
  return <OwnerEvidence key={props.ownerId + '/' + props.draftOnly} {...props} />;
}

function OwnerEvidence({ ownerId, activeIds, draftOnly }: Props) {
  const [saved, setSaved] = useState<Saved>({ drafts: [], waiting: [], rejected: [] });
  const [captures, setCaptures] = useState<Entry[] | null>([]);
  const [queueFailed, setQueueFailed] = useState(false);
  const [queueRefresh, setQueueRefresh] = useState(0);
  const [captureRefresh, setCaptureRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<CapturedMedia | null>(null);
  const [message, setMessage] = useState('');
  const mounted = useRef(false);
  const actionInProgress = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const drafts = await localDrafts(ownerId);
      const reports = draftOnly ? [] : await getPendingReports(ownerId, { strict: true });
      if (!active) return;
      setSaved({
        drafts,
        waiting: reports.filter(row => !row.terminalErrorCode && (row.deliveryDelayedAt || row.lastError)),
        rejected: reports.filter(row => row.terminalErrorCode).map(row => ({
          id: row.id, capture: false,
          label: row.title + '. ' + (row.lastError ?? 'Outside coverage. Not sent.'),
          media: row.media,
        })),
      });
      setQueueFailed(false);
    };
    void load().catch(() => { if (active) setQueueFailed(true); });
    return () => { active = false; };
  }, [ownerId, queueRefresh, draftOnly]);

  // Capture enumeration can fail independently of the verified owner queue.
  useEffect(() => {
    if (draftOnly) return;
    let active = true;
    void interruptedCaptures(ownerId, deletePersistedReportMedia).then(items => {
      if (!active) return;
      setCaptures(items.map((item, index) => ({
        id: item.id, capture: true, label: 'Unfinished ' + item.type + ' ' + (index + 1),
        media: [item],
      })));
    }).catch(() => { if (active) setCaptures(null); });
    return () => { active = false; };
  }, [ownerId, captureRefresh, draftOnly]);

  useEffect(() => onReportQueueChange(() => {
    setQueueRefresh(n => n + 1);
    setCaptureRefresh(n => n + 1);
  }), []);

  const runForOwner = async (action: () => void | Promise<void>) => {
    if (draftOnly || !mounted.current || actionInProgress.current) return;
    actionInProgress.current = true;
    setBusy(true);
    setMessage('');
    try {
      if ((await getActiveSession())?.user.id !== ownerId || !mounted.current) return;
      await action();
    } catch {
      if (mounted.current) setMessage('Could not access saved evidence. Try again.');
    } finally {
      actionInProgress.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const discard = (entry: Entry) => runForOwner(async () => {
    if (entry.capture) await discardCapture(ownerId, entry.id, deletePersistedReportMedia);
    else {
      await discardRejected(ownerId, entry.id);
      await resumeQueueCleanup(ownerId, deletePersistedReportMedia);
    }
    notifyReportQueueChange();
  });

  const inspect = (item: CapturedMedia) => runForOwner(() => {
    const local = persistedReportPreview(item);
    if (local) setPreview(local);
    else setMessage('This attachment is incomplete or unavailable on this device.');
  });

  const previewUnavailable = () => {
    setPreview(null);
    setMessage('Could not open this saved attachment.');
  };

  if (queueFailed) return (
    <Pressable accessibilityRole="button" onPress={() => {
      setQueueRefresh(n => n + 1);
      setCaptureRefresh(n => n + 1);
    }} style={{ padding: 14 }}>
      <Text accessibilityRole="alert">Saved reports unavailable. Retry</Text>
    </Pressable>
  );

  return <>
    {saved.drafts.map(report => <SavedDraft key={report.id} report={report} draftOnly={draftOnly} ownerId={ownerId} />)}
    {!draftOnly && saved.waiting.map(report => (
      <View key={report.id} style={{ padding: 12, backgroundColor: colors.offWhite }}>
        <Text>{report.title || 'Saved report'} is waiting to send.</Text>
        <Pressable accessibilityRole="button" disabled={busy} style={{ paddingVertical: 14 }}
          accessibilityLabel={'Retry sending ' + (report.title || 'saved report')}
          onPress={() => void runForOwner(() => flushReportQueue(ownerId, report.id))}>
          <Text style={{ color: colors.navigationActive }}>Try sending again</Text>
        </Pressable>
      </View>
    ))}
    {!draftOnly && captures === null && (
      <Pressable accessibilityRole="button" onPress={() => setCaptureRefresh(n => n + 1)} style={{ padding: 14 }}>
        <Text accessibilityRole="alert">Saved captures unavailable. Retry</Text>
      </Pressable>
    )}
    {!draftOnly && [...saved.rejected, ...(captures ?? [])].filter(entry => !activeIds.includes(entry.id)).map(entry => (
      <EvidenceEntry key={entry.id} entry={entry} busy={busy} onInspect={inspect} onDiscard={discard} />
    ))}
    {message ? <Text accessibilityRole="alert">{message}</Text> : null}
    <MediaPreview media={preview} onClose={() => setPreview(null)} onUnavailable={previewUnavailable} />
  </>;
}

function EvidenceEntry({ entry, busy, onInspect, onDiscard }: {
  entry: Entry;
  busy: boolean;
  onInspect: (item: CapturedMedia) => void;
  onDiscard: (entry: Entry) => void;
}) {
  return (
    <View style={{ padding: 12, backgroundColor: colors.offWhite }}>
      <Text>{entry.label}</Text>
      {entry.media.map((item, index) => (
        <Pressable key={item.id} disabled={busy} accessibilityRole="button" style={{ paddingVertical: 14 }}
          accessibilityLabel={'Inspect ' + item.type + ' ' + (index + 1) + ' from ' + entry.label}
          onPress={() => onInspect(item)}>
          <Text style={{ color: colors.navigationActive }}>View {item.type} {index + 1}</Text>
        </Pressable>
      ))}
      <Pressable disabled={busy} accessibilityRole="button" style={{ paddingVertical: 14 }}
        onPress={() => Alert.alert('Permanently discard local evidence?', entry.label, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Discard', style: 'destructive', onPress: () => onDiscard(entry) },
        ])}>
        <Text style={{ color: colors.navigationActive }}>Discard from device</Text>
      </Pressable>
    </View>
  );
}
