// app/official/_layout.tsx
// Protected Expo Router Tabs for the official portal.
// The layout owns access checks for every child route.

import { useEffect, useRef, useState } from 'react';
import { AppState, Text, TouchableOpacity, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import OfficialBottomNav from '../../components/navigation/OfficialBottomNav';
import NewNotificationOverlay from '../../components/notifications/NewNotificationOverlay';
import { OfficialPortalProvider } from '../../context/OfficialPortalContext';
import { clearOfficialReportDetailCache } from '../../hooks/useOfficialReports';
import { clearSignedMediaUrlCache } from '../../lib/mediaUrlCache';
import { createOfficialIncidentDraft, type OfficialIncidentDraft } from '../../lib/officialIncidentDraft';
import { fetchActiveOfficialAccess, type OfficialAccessScope } from '../../lib/officialRegistration';
import { checkPortalDestination } from '../../lib/portalAccess';
import { supabase } from '../../lib/supabase';
import { officialStyles as styles } from '../../styles/screens/official.styles';
import { colors } from '../../styles/theme';
import { OfficialShellSkeleton } from '../../components/ui/OfficialScreenSkeletons';

const ACCESS_RECHECK_MS = 60_000;
const ACCESS_TIMEOUT_MS = 15_000;
type AccessState =
  | { status: 'checking' }
  | { status: 'allowed'; key: string; scope: OfficialAccessScope; draft: OfficialIncidentDraft }
  | { status: 'unavailable' };

function clearOfficialCaches(): void {
  clearOfficialReportDetailCache();
  clearSignedMediaUrlCache();
}

function OfficialTabs() {
  return (
    <View style={{ flex: 1 }}>
      <Tabs
        screenOptions={{
          headerShown: false,
          animation: 'none',
          sceneStyle: { backgroundColor: colors.background },
        }}
        tabBar={(props) => <OfficialBottomNav {...props} />}
      >
        <Tabs.Screen name="index" options={{ title: 'Command' }} />
        <Tabs.Screen name="incidents" options={{ title: 'Incidents' }} />
        <Tabs.Screen name="community" options={{ title: 'Community' }} />
        <Tabs.Screen name="map" options={{ title: 'Map' }} />
        <Tabs.Screen name="resources" options={{ title: 'Resources' }} />
        <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
        {/* SDK 58 redirects away from href: null routes. OfficialBottomNav
            omits these buttons and hides the bar while either route is open. */}
        <Tabs.Screen
          name="[id]"
          options={{ title: 'Report detail' }}
        />
        <Tabs.Screen
          name="log-incident"
          options={{ title: 'Log incident' }}
        />
      </Tabs>
      <NewNotificationOverlay />
    </View>
  );
}

export default function OfficialLayout() {
  const router = useRouter();
  const [access, setAccess] = useState<AccessState>({ status: 'checking' });
  const retry = useRef<() => void>(() => {});
  const retainedDraft = useRef<{ ownerId: string; key: string; draft: OfficialIncidentDraft } | null>(null);

  useEffect(() => {
    let ownerId: string | null | undefined;
    let foreground = AppState.currentState === 'active' || AppState.currentState == null;
    let scheduledCheck: ReturnType<typeof setTimeout> | undefined;
    let pendingCheck: { controller: AbortController; timeout: ReturnType<typeof setTimeout> } | undefined;

    const invalidate = (status: 'checking' | 'unavailable', discardDraft = false) => {
      if (discardDraft) retainedDraft.current = null;
      clearOfficialCaches();
      setAccess({ status });
    };

    const cancelCheck = () => {
      clearTimeout(scheduledCheck);
      scheduledCheck = undefined;
      if (pendingCheck) {
        clearTimeout(pendingCheck.timeout);
        pendingCheck.controller.abort();
        pendingCheck = undefined;
      }
    };

    const check = async (checkedOwnerId: string) => {
      const controller = new AbortController();
      const isCurrent = () => !controller.signal.aborted && ownerId === checkedOwnerId;
      const timeout = setTimeout(() => {
        cancelCheck();
        invalidate('unavailable');
      }, ACCESS_TIMEOUT_MS);
      pendingCheck = { controller, timeout };
      try {
        const { scope, error, denied } = await fetchActiveOfficialAccess(controller.signal);
        if (!isCurrent()) return;
        if (denied) {
          invalidate('checking', true);
          router.replace('/(auth)/official-login');
          return;
        }
        if (error) {
          invalidate('unavailable');
          return;
        }
        if (!scope) {
          invalidate('checking', true);
          const fallback = await checkPortalDestination(checkedOwnerId, controller.signal);
          if (!isCurrent()) return;
          if (fallback.status === 'unavailable' || (fallback.status === 'allowed' && fallback.destination === '/official')) {
            invalidate('unavailable');
          } else {
            router.replace(fallback.status === 'allowed' ? fallback.destination : '/(auth)/official-login');
          }
          return;
        }
        const key = JSON.stringify([checkedOwnerId, scope.role, scope.barangay_id]);
        if (retainedDraft.current?.key !== key) {
          clearOfficialCaches();
          retainedDraft.current = { ownerId: checkedOwnerId, key, draft: createOfficialIncidentDraft() };
        }
        const { draft } = retainedDraft.current;
        setAccess((current) => current.status === 'allowed' && current.key === key &&
          current.scope.email === scope.email && current.scope.barangay_name === scope.barangay_name
          ? current
          : { status: 'allowed', key, scope, draft });
      } catch {
        if (isCurrent()) invalidate('unavailable');
      } finally {
        clearTimeout(timeout);
        if (pendingCheck?.controller === controller) pendingCheck = undefined;
      }
    };

    const refresh = (hideContent: boolean) => {
      if (hideContent) {
        cancelCheck();
        invalidate('checking', retainedDraft.current?.ownerId !== ownerId);
      }
      if (!foreground || !ownerId || scheduledCheck !== undefined || pendingCheck) return;
      const checkedOwnerId = ownerId;
      // Supabase auth listeners run synchronously under the Auth lock.
      scheduledCheck = setTimeout(() => {
        scheduledCheck = undefined;
        void check(checkedOwnerId);
      }, 0);
    };
    retry.current = () => refresh(true);

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      const nextOwnerId = session?.user.id ?? null;
      const changed = ownerId !== nextOwnerId;
      ownerId = nextOwnerId;
      if (!nextOwnerId) {
        cancelCheck();
        invalidate('checking', true);
        router.replace('/(auth)/official-login');
      } else if (changed || event === 'USER_UPDATED') {
        refresh(true);
      } else if (event === 'TOKEN_REFRESHED') {
        refresh(false);
      }
    });
    const appState = AppState.addEventListener('change', (state) => {
      foreground = state === 'active';
      if (foreground) refresh(true);
    });
    const interval = setInterval(() => refresh(false), ACCESS_RECHECK_MS);

    return () => {
      subscription.unsubscribe();
      appState.remove();
      clearInterval(interval);
      cancelCheck();
      clearOfficialCaches();
    };
  }, [router]);

  if (access.status === 'unavailable') {
    return (
      <View style={{ flex: 1, justifyContent: 'center', backgroundColor: colors.background }}>
        <View style={styles.stateBox}>
          <Text style={styles.stateTitle} accessibilityRole="alert">Could not check official access</Text>
          <Text style={styles.stateBody}>Check your connection and try again.</Text>
          <TouchableOpacity
            style={styles.retryButton}
            accessibilityRole="button"
            onPress={() => retry.current()}
          >
            <Text style={styles.retryButtonText}>Try again</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }
  if (access.status !== 'allowed') {
    return (
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        <OfficialShellSkeleton />
      </View>
    );
  }

  return (
    <OfficialPortalProvider key={access.key} scope={access.scope} draft={access.draft}>
      <OfficialTabs />
    </OfficialPortalProvider>
  );
}
