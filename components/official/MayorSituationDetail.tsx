import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Image, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { formatPublishedAt } from '../../lib/formatTime';
import { resolveSignedMediaUrls } from '../../lib/mediaUrlCache';
import { goBackOrReplace } from '../../lib/navigation';
import { subscribeToReportPublicationChanges } from '../../lib/reportPublication';
import { supabase } from '../../lib/supabase';
import { officialStyles as styles } from '../../styles/screens/official.styles';
import { colors } from '../../styles/theme';

const PHOTO_REVALIDATION_MS = 15_000;

type Situation = {
  title: string;
  description: string;
  barangayName: string;
  status: string;
  createdAt: string;
  respondingOffice: string | null;
  timeline: { kind: string; at: string }[];
  photoPaths: string[];
};

export default function MayorSituationDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const [result, setResult] = useState<{ key: string; data: Situation | null; photos: string[] } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const requestKey = `${id}:${attempt}`;

  useFocusEffect(useCallback(() => {
    let generation = 0;
    let query: AbortController | undefined;
    let signingInProgress = false;
    setResult(null);
    async function revalidate() {
      const request = ++generation;
      query?.abort();
      const controller = new AbortController();
      query = controller;
      setResult((previous) => previous?.key === requestKey && previous.photos.length
        ? { ...previous, photos: [] } : previous);
      try {
        const { data, error } = await supabase.rpc('get_mayor_situation', { p_report_id: id })
          .abortSignal(controller.signal);
        const situation = error ? null : data as Situation | null;
        if (request !== generation) return;
        setResult({ key: requestKey, data: situation, photos: [] });
        if (!situation?.photoPaths.length || signingInProgress) return;
        signingInProgress = true;
        try {
          const signed = await resolveSignedMediaUrls({ bucket: 'report-media',
            storagePaths: situation.photoPaths, variant: 'public-photo' });
          if (request === generation) setResult({ key: requestKey, data: situation, photos: [...signed.urls.values()] });
        } finally {
          signingInProgress = false;
        }
      } catch {
        if (request === generation) setResult({ key: requestKey, data: null, photos: [] });
      }
    }
    const refresh = () => { void revalidate(); };
    refresh();
    const unsubscribe = subscribeToReportPublicationChanges(refresh);
    const interval = setInterval(refresh, PHOTO_REVALIDATION_MS);
    return () => {
      ++generation;
      query?.abort();
      clearInterval(interval);
      unsubscribe();
    };
  }, [id, requestKey]));

  const active = result?.key === requestKey ? result : null;
  const situation = active?.data;
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
      <ScrollView contentContainerStyle={{ padding: 20, gap: 16 }}>
        <TouchableOpacity accessibilityRole="button" onPress={() => goBackOrReplace(router, '/official/incidents')}>
          <Text style={styles.stateTitle}>Back to situations</Text>
        </TouchableOpacity>
        {!active ? <ActivityIndicator accessibilityLabel="Loading situation" /> : !situation ? (
          <View>
            <Text style={styles.stateTitle}>Situation unavailable</Text>
            <TouchableOpacity accessibilityRole="button" onPress={() => setAttempt((value) => value + 1)}>
              <Text style={styles.stateTitle}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            <Text accessibilityRole="header" style={styles.stateTitle}>{situation.title}</Text>
            <Text style={styles.stateBody}>{situation.description}</Text>
            <Text style={{ color: colors.text }}>{situation.barangayName} · {situation.status}</Text>
            <Text style={{ color: colors.text }}>{formatPublishedAt(situation.createdAt)}</Text>
            {situation.respondingOffice ? <Text style={{ color: colors.text }}>{situation.respondingOffice}</Text> : null}
            {situation.timeline.map(({ kind, at }) => (
              <Text key={`${kind}:${at}`} style={{ color: colors.text }}>{kind} · {formatPublishedAt(at)}</Text>
            ))}
            {active.photos.map((uri) => (
              <Image key={uri} source={{ uri }} accessibilityLabel="Approved public incident photo"
                style={{ width: '100%', aspectRatio: 4 / 3 }} resizeMode="contain" />
            ))}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
