import { useEffect, useRef, useState } from 'react';
import { AppState, Text, TouchableOpacity, View } from 'react-native';
import { useRouter, type Href } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import BottomNav from '../../components/navigation/BottomNav';
import NewNotificationOverlay from '../../components/notifications/NewNotificationOverlay';
import { HomeScreenSkeleton } from '../../components/ui/ResidentScreenSkeletons';
import ReportModal from '../../components/ui/ReportModal';
import { NotificationsProvider } from '../../context/NotificationsContext';
import { ResidentDataProvider } from '../../context/ResidentDataContext';
import { startReportQueueWatcher } from '../../lib/reportQueueFlush';
import { clearSignedMediaUrlCache } from '../../lib/mediaUrlCache';
import { checkPortalDestination } from '../../lib/portalAccess';
import { clearMyProfileCache } from '../../lib/profile';
import { supabase } from '../../lib/supabase';
import { colors } from '../../styles/theme';
import { officialStyles as accessStyles } from '../../styles/screens/official.styles';

const ACCESS_RECHECK_MS = 60_000;
const ACCESS_TIMEOUT_MS = 15_000;
type ResidentAccess = { status: 'checking' | 'unavailable' } | { status: 'allowed' | 'draft'; ownerId: string };

// Tab order defines left→right layout in the custom bar:
// home | feed | (report action button) | map | profile
export default function MainLayout() {
  const router = useRouter();
  const [access, setAccess] = useState<ResidentAccess>({ status: 'checking' });
  const [reportOwner, setReportOwner] = useState<string | null>(null);
  const retry = useRef<() => void>(() => {});
  const sessionOwnerId = access.status === 'allowed' ? access.ownerId : null;

  useEffect(() => {
    let ownerId: string | null | undefined;
    let foreground = AppState.currentState === 'active' || AppState.currentState == null;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let active: { controller: AbortController; timeout: ReturnType<typeof setTimeout> } | undefined;

    const hide = (status: 'checking' | 'unavailable') => {
      clearMyProfileCache();
      clearSignedMediaUrlCache();
      setAccess({ status });
    };
    const cancel = () => {
      clearTimeout(scheduled);
      scheduled = undefined;
      if (active) {
        clearTimeout(active.timeout);
        active.controller.abort();
        active = undefined;
      }
    };
    const refresh = (hideContent: boolean) => {
      if (hideContent) {
        cancel();
        hide('checking');
      }
      if (!foreground || !ownerId || active || scheduled !== undefined) return;
      const checkedOwner = ownerId;
      scheduled = setTimeout(async () => {
        scheduled = undefined;
        const controller = new AbortController();
        const timeout = setTimeout(() => {
          cancel();
          hide('unavailable');
        }, ACCESS_TIMEOUT_MS);
        active = { controller, timeout };
        try {
          const result = await checkPortalDestination(checkedOwner, controller.signal);
          if (controller.signal.aborted || ownerId !== checkedOwner) return;
          if (result.status === 'unavailable') {
            hide('unavailable');
          } else if (result.status === 'draft' && result.ownerId === checkedOwner) {
            setAccess({ status: 'draft', ownerId: checkedOwner });
          } else if (result.status === 'allowed' && result.destination === ('/(main)/home' as Href)) {
            setAccess({ status: 'allowed', ownerId: checkedOwner });
          } else {
            hide('checking');
            setReportOwner(null);
            router.replace(result.status === 'allowed' ? result.destination : '/(auth)/login');
          }
        } finally {
          clearTimeout(timeout);
          if (active?.controller === controller) active = undefined;
        }
      }, 0);
    };
    retry.current = () => refresh(true);
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      const nextOwner = session?.user.id ?? null;
      const changed = nextOwner !== ownerId;
      ownerId = nextOwner;
      if (changed) setReportOwner(null);
      if (!ownerId) {
        cancel();
        hide('checking');
        router.replace('/(auth)/login');
      } else if (changed || event === 'USER_UPDATED' || event === 'TOKEN_REFRESHED') {
        refresh(true);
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
      cancel();
      clearMyProfileCache();
      clearSignedMediaUrlCache();
    };
  }, [router]);

  // Flush any queued reports on launch, reconnect, and app foreground.
  useEffect(() => {
    if (!sessionOwnerId) return;
    const stop = startReportQueueWatcher();
    return stop;
  }, [sessionOwnerId]);

  const workspace = access.status === 'unavailable' || access.status === 'draft' ? (
      <View style={{ flex: 1, justifyContent: 'center', backgroundColor: colors.background }}>
        <View style={accessStyles.stateBox}>
          <Text style={accessStyles.stateTitle} accessibilityRole="alert">{access.status === 'draft' ? 'Offline reporting' : 'Could not check resident access'}</Text>
          {access.status === 'draft' && (
            <TouchableOpacity accessibilityRole="button" style={accessStyles.retryButton} onPress={() => setReportOwner(access.ownerId)}>
              <Text style={accessStyles.retryButtonText}>Prepare a local report</Text>
            </TouchableOpacity>
          )}
          <Text style={accessStyles.stateBody}>Check your connection and try again.</Text>
          <TouchableOpacity accessibilityRole="button" style={accessStyles.retryButton} onPress={() => retry.current()}>
            <Text style={accessStyles.retryButtonText}>Try again</Text>
          </TouchableOpacity>
        </View>
      </View>
  ) : !sessionOwnerId ? (
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        <HomeScreenSkeleton />
      </View>
  ) : (
    <ResidentDataProvider key={sessionOwnerId} ownerId={sessionOwnerId}>
      <NotificationsProvider>
        <View style={{ flex: 1 }}>
          {/* SDK 58 replaces the ignored freezeOnBlur option with React Activity. */}
          <Tabs
            activityEnabled
            screenOptions={{
              headerShown: false,
              animation: 'none',
              sceneStyle: { backgroundColor: colors.background },
            }}
            tabBar={(props) => <BottomNav {...props} ownerId={sessionOwnerId} onReportPress={() => setReportOwner(sessionOwnerId)} />}
          >
            <Tabs.Screen name="home" />
            <Tabs.Screen name="feed" />
            <Tabs.Screen name="map" />
            <Tabs.Screen name="profile" />
          </Tabs>
          <NewNotificationOverlay />
        </View>
      </NotificationsProvider>
    </ResidentDataProvider>
  );
  return (
    <>
      {workspace}
      {reportOwner && (
        <ReportModal
          key={`report-${reportOwner}`}
          ownerId={reportOwner}
          visible
          draftOnly={access.status === 'draft'}
          accessAllowed={sessionOwnerId === reportOwner || (access.status === 'draft' && access.ownerId === reportOwner)}
          accessChecking={access.status === 'checking'}
          onClose={() => setReportOwner((current) => current === reportOwner ? null : current)}
          onSubmitted={() => router.navigate('/(main)/map')}
        />
      )}
    </>
  );
}
