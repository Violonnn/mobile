import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import { officialReportMapMarker } from '../components/map/officialMapReports.ts';
import type { MapReportMarker } from '../lib/reports.ts';

type Element = { type: string; props: Record<string, unknown>; children: unknown[] };
const styles = new Proxy({}, { get: (_target, key) => key });

function loadComponent<Props>(path: string, dependencies: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const exports = {} as { default: (props: Props) => Element };
  runInNewContext(outputText, { exports, require(name: string) {
    assert.ok(name in dependencies, name);
    return dependencies[name];
  } });
  return exports.default;
}

function find(tree: unknown, matches: (node: Element) => boolean): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(child => find(child, matches));
  if (!tree || typeof tree !== 'object' || !('children' in tree)) return [];
  const node = tree as Element;
  return [...(matches(node) ? [node] : []), ...node.children.flatMap(child => find(child, matches))];
}

function byType(tree: Element, type: string): Element {
  const matches = find(tree, node => node.type === type);
  assert.equal(matches.length, 1, type);
  return matches[0];
}

function pressText(panel: Element, label: string) {
  const [button] = find(panel, node => node.type === 'TouchableOpacity' &&
    find(node.children, child => child.type === 'Text' && child.children.includes(label)).length > 0);
  assert.ok(button, label);
  (button.props.onPress as () => void)();
}

function loadMap(role: 'BDRRMO' | 'MDRRMO') {
  const calls: string[] = [];
  const state: unknown[] = [];
  let cursor = 0;
  const react = {
    Fragment: 'Fragment',
    createElement: (type: string, props: Record<string, unknown>, ...children: unknown[]): Element => ({ type, props, children }),
    useCallback: (callback: unknown) => callback,
    useMemo: (factory: () => unknown) => factory(),
    useEffect: () => {},
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
      return [state[index], (next: unknown) => { state[index] = typeof next === 'function' ? next(state[index]) : next; }];
    },
  };
  const native = {
    Animated: { View: 'Animated.View', Value: class {}, add() {} },
    PanResponder: { create: () => ({ panHandlers: {} }) }, StyleSheet: { create: (value: unknown) => value },
    useWindowDimensions: () => ({ width: 390, height: 840 }),
    Text: 'Text', View: 'View', TouchableOpacity: 'TouchableOpacity', ScrollView: 'ScrollView', ActivityIndicator: 'ActivityIndicator',
  };
  const shared = { react, 'react-native': native, '@expo/vector-icons': { Ionicons: 'Icon' },
    '../../styles/theme': { spacing: styles, colors: styles, fonts: styles, fontSizes: styles },
    '../../lib/reports': {
      formatReportLocation: () => 'Fixture location',
      getMapReportPresentation: () => ({ label: 'Pending', color: 'black' }),
    },
  };
  const roleLane = role === 'BDRRMO' ? 'map_barangay_response' : 'map_municipal_requests';
  const scope = { barangay_id: role === 'BDRRMO' ? 'local' : null };
  const item = (id: string) => ({ id, title: id, latitude: 10.25, longitude: 123.8, barangayId: 'local', lifecycleFacts: {} });
  const general = [item('general'), item('shared')];
  const response = { reports: [item('shared')], counts: { total: 21 }, loading: false, refreshing: false,
    hasMore: true, loadingMore: false, error: null as string | null,
    refresh: () => calls.push('response retry'), loadMore: () => { calls.push('response page'); response.reports.push(item('lane only')); },
  };
  const Screen = loadComponent<undefined>('../app/official/map.tsx', {
    ...shared,
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0, top: 0 }), SafeAreaView: 'SafeAreaView' },
    'expo-status-bar': { StatusBar: 'StatusBar' },
    'expo-router': { useFocusEffect() {}, useLocalSearchParams: () => ({}), useRouter: () => ({ push: (route: string) => calls.push(route) }) },
    '../../components/map/InteractiveMap': 'InteractiveMap', '../../components/map/HighlightedReportCallout': 'Callout',
    '../../components/map/ReportMapDetailSheet': 'DetailSheet', '../../components/map/EscalatedReportsPanel': 'Panel',
    '../../components/map/MayorMapPanel': 'MayorMapPanel', '../../components/official/MdrrmoHeader': 'MdrrmoHeader',
    '../../components/report/ReportEngagementProvider': { ReportEngagementProvider: 'ReportEngagementProvider' },
    '../../hooks/useOfficialReports': { useOfficialReportQueue: (actualScope: unknown, lane = 'all') => {
      assert.equal(actualScope, scope);
      if (lane === 'all') return { reports: general, error: null, loading: false };
      assert.equal(lane, roleLane);
      return response;
    } },
    '../../components/map/officialMapReports': { officialReportMapMarker }, '../../lib/reportLifecycle': {},
    '../../hooks/useMayorMapReports': { useMayorMapReports: () => ({ reports: [] }) },
    '../../hooks/useResources': { useResources: () => ({ facilities: [] }) },
    '../../hooks/useEvacuationCenters': { useEvacuationCenters: () => ({ centers: [] }) },
    '../../context/OfficialPortalContext': { useOfficialPortal: () => ({ officialKind: role, scope }) },
    '../../lib/resources': {}, '../../lib/reportPresentation': { scopedLifecyclePresentation: () => ({ stageLabel: 'Pending', tone: {} }) },
    '../../styles/screens/official.styles': { officialStyles: styles }, '../../styles/screens/residentMap.styles': { residentMapStyles: styles },
    '../../styles/components/officialBottomNav.styles': { officialNavMetrics: { barHeight: 48 } },
    '../../lib/officialReports': {}, '../../lib/mutableNumber': { createMutableNumber() {} },
    '../../components/ui/OfficialScreenSkeletons': {},
  });
  const Panel = loadComponent<Record<string, unknown>>('../components/map/EscalatedReportsPanel.tsx', {
    ...shared, '../../lib/formatTime': { formatPublishedAt: () => 'Date' },
    '../report/ReportDetailCard': { CommunityReportTags: 'CommunityReportTags' }, '../report/IncidentTypeBadge': 'IncidentTypeBadge',
    '../../styles/components/yourContributions.styles': { contributionStyles: styles },
  });
  const render = () => { cursor = 0; return Screen(undefined); };
  const panel = () => Panel(byType(render(), 'Panel').props);
  return { render, panel, calls, response };
}

for (const role of ['BDRRMO', 'MDRRMO'] as const) {
  test(`${role} queues retain general markers and locate and open a later-page card`, () => {
    const { render, panel, calls } = loadMap(role);
    assert.equal(byType(render(), 'Panel').props.totalCount, 21);
    pressText(panel(), 'Load more reports');
    assert.deepEqual(calls, ['response page']);
    const [card] = find(panel(), node => node.props?.accessibilityLabel === 'Locate pending report: lane only');
    assert.ok(card);
    (card.props.onPress as () => void)();
    const located = render();
    const map = byType(located, 'InteractiveMap');
    assert.deepEqual(Array.from(map.props.markers as MapReportMarker[], marker => marker.id), ['general', 'shared', 'lane only']);
    assert.deepEqual({ ...map.props.focusTarget as object }, { reportId: 'lane only', latitude: 10.25, longitude: 123.8 });
    const callout = byType(located, 'Callout');
    (callout.props.onOpenDetails as () => void)();
    const details = byType(render(), 'DetailSheet');
    assert.equal(details.props.visible, true);
    assert.equal((details.props.reports as MapReportMarker[])[0].id, 'lane only');
    const [review] = find(panel(), node => node.props?.accessibilityLabel === `${role === 'BDRRMO' ? 'Manage' : 'Review'} report: lane only`);
    assert.ok(review);
    (review.props.onPress as (event: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
    assert.equal(calls.at(-1), '/official/lane only');
  });

  test(`${role} queue retry and confirmed empty are independent of general markers`, () => {
    const { render, panel, calls, response } = loadMap(role);
    response.reports = [];
    response.counts.total = 0;
    response.hasMore = false;
    const emptyTitle = role === 'BDRRMO' ? 'No local reports awaiting action' : 'No incoming requests';
    const hasText = (tree: Element, value: string) => find(tree, node => node.type === 'Text' && node.children.includes(value)).length > 0;
    response.error = 'Test request failed';
    assert.equal(hasText(panel(), emptyTitle), false);
    pressText(panel(), 'Try again');
    assert.deepEqual(calls, ['response retry']);
    response.refreshing = true;
    assert.equal(hasText(panel(), emptyTitle), false);
    response.refreshing = false;
    response.error = null;
    assert.equal(hasText(panel(), emptyTitle), true);
    assert.equal((byType(render(), 'InteractiveMap').props.markers as MapReportMarker[]).length, 2);
  });
}
