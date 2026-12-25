import React, { useEffect, useRef, useState } from 'react';
import { Image, Pressable, Text, View, type ImageStyle, type StyleProp } from 'react-native';
import { fetchQueueMedia } from '../../lib/officialReports';
import { mdrrmoReportsStyles as styles } from '../../styles/screens/mdrrmoReports.styles';

type Evidence = { id: string; count: number | null; url: string | null };

type Props = Evidence & {
  style: StyleProp<ImageStyle>;
  onCount?: (count: number | null) => void;
  renderCount?: (count: number | null) => React.ReactNode;
  source?: object;
};

export default function QueueEvidence(props: Props) {
  const [snapshot, setSnapshot] = useState({ source: props.source, revision: 0 });
  if (props.source !== snapshot.source) {
    setSnapshot({ source: props.source, revision: snapshot.revision + 1 });
  }
  return <Preview key={JSON.stringify([props.id, props.count, props.url, snapshot.revision])} {...props} />;
}

function Preview({ id, count, url, style, onCount, renderCount }: Props) {
  const [preview, setPreview] = useState({ count, url });
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  useEffect(() => () => { busy.current = false; }, []);

  const retry = async () => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      const result = await fetchQueueMedia([id], true);
      if (!busy.current) return;
      const next = result.counts?.get(id) ?? null;
      setPreview({ count: next, url: result.thumbnails.get(id)?.thumbnailUrl ?? null });
      onCount?.(next);
    } finally {
      if (busy.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  };

  const withCount = (content: React.ReactNode) => renderCount ? <>{content}{renderCount(preview.count)}</> : content;

  if (preview.url) return withCount(
    <Image source={{ uri: preview.url }} style={style} resizeMode="cover"
      onError={() => setPreview(current => current.url === preview.url ? { ...current, url: null } : current)} />
  );
  if (preview.count === 0) return withCount(
    <View style={styles.mediaPlaceholder}><Text style={styles.mediaPlaceholderText}>No attachments</Text></View>
  );
  const label = preview.count === null ? 'Attachments unavailable' : preview.count + ' · Preview unavailable';
  return withCount(
    <Pressable accessibilityRole="button" accessibilityLabel={label + '. Retry preview'}
      style={[styles.mediaPlaceholder, { minHeight: 48 }]} disabled={loading}
      onPress={event => { event.stopPropagation(); void retry(); }}>
      <Text style={[styles.mediaPlaceholderText, { textAlign: 'center' }]}>{label}</Text>
      <Text style={styles.mediaPlaceholderText}>{loading ? 'Loading...' : 'Retry'}</Text>
    </Pressable>
  );
}
