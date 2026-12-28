import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type { OfficialAccessScope } from '../lib/officialRegistration';
import type { PortalAccessResult } from '../lib/portalAccess';
import { createOfficialIncidentDraft } from '../lib/officialIncidentDraft.ts';

type AccessResult = { scope: OfficialAccessScope | null; error: string | null; denied?: boolean };
type Node = { type: unknown; props: Record<string, unknown>; children: Node[] };
const barangayScope: OfficialAccessScope = {
  role: 'officer', barangay_id: 'barangay-a', barangay_name: 'Fixture', email: 'official@example.test',
};

function loadLayout(kind: 'official' | 'resident' = 'official') {
  let cursor = 0;
  const state: unknown[] = [];
  const requests: ((result: AccessResult) => void)[] = [];
  const residentRequests: ((result: PortalAccessResult) => void)[] = [];
  const redirects: string[] = [];
  const timers = new Map<number, () => void>();
  const timeouts = new Map<number, () => void>();
  let nextTimer = 0;
  const effects: (() => void | (() => void))[] = [];
  let authListener: ((event: string, session: { user: { id: string } } | null) => void) | undefined;
  let foreground: ((state: string) => void) | undefined;
  let poll: (() => void) | undefined;
  const router = { replace: (href: string) => redirects.push(href) };
  const fetchAccess = () => new Promise<AccessResult>((resolve) => requests.push(resolve));
  const react = {
    Fragment: 'Fragment',
    createElement: (type: unknown, props: Node['props'] | null, ...children: Node[]) => ({ type, props: props ?? {}, children }),
    useEffect: (effect: () => void | (() => void)) => { effects.push(effect); },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in state)) state[index] = { current: initial };
      return state[index];
    },
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (next: unknown) => {
        state[index] = typeof next === 'function' ? next(state[index]) : next;
      }];
    },
  };
  const deps: Record<string, unknown> = {
    react,
    'react-native': {
      View: 'View', Text: 'Text', TouchableOpacity: 'RetryButton',
      AppState: {
        currentState: 'active',
        addEventListener(_event: string, listener: typeof foreground) {
          foreground = listener;
          return { remove() { foreground = undefined; } };
        },
      },
    },
    'expo-router': { useRouter: () => router },
    'expo-router/js-tabs': { Tabs: { Screen: 'Screen' } },
    '../../components/navigation/OfficialBottomNav': {},
    '../../components/navigation/BottomNav': {},
    '../../components/notifications/NewNotificationOverlay': {},
    '../../context/OfficialPortalContext': { OfficialPortalProvider: 'OfficialPortalProvider' },
    '../../lib/portalAccess': {
      checkPortalDestination: () => kind === 'official'
        ? Promise.resolve({ status: 'denied' })
        : new Promise<PortalAccessResult>((resolve) => residentRequests.push(resolve)),
    },
    '../../lib/officialIncidentDraft': { createOfficialIncidentDraft },
    '../../lib/profile': { clearMyProfileCache() {} },
    '../../lib/reportQueueFlush': { startReportQueueWatcher: () => () => {} },
    '../../context/ResidentDataContext': { ResidentDataProvider: 'ResidentDataProvider' },
    '../../context/NotificationsContext': { NotificationsProvider: 'NotificationsProvider' },
    '../../components/ui/ResidentScreenSkeletons': { HomeScreenSkeleton: 'Skeleton' },
    '../../components/ui/ReportModal': 'ReportModal',
    '../../hooks/useOfficialReports': { clearOfficialReportDetailCache() {} },
    '../../lib/officialRegistration': { fetchActiveOfficialAccess: fetchAccess },
    '../../lib/mediaUrlCache': { clearSignedMediaUrlCache() {} },
    '../../lib/supabase': { supabase: { auth: {
      onAuthStateChange(listener: typeof authListener) {
        authListener = listener;
        return { data: { subscription: { unsubscribe() { authListener = undefined; } } } };
      },
    } } },
    '../../styles/theme': { colors: {} },
    '../../styles/screens/official.styles': { officialStyles: {} },
    '../../components/ui/OfficialScreenSkeletons': { OfficialShellSkeleton: 'Skeleton' },
  };
  const file = kind === 'official' ? '../app/official/_layout.tsx' : '../app/(main)/_layout.tsx';
  const { outputText } = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  });
  const exports: { default?: () => Node } = {};
  runInNewContext(outputText, {
    React: react, AbortController, exports, require(name: string) { assert.ok(name in deps, name); return deps[name]; },
    setTimeout(callback: () => void, delay: number) {
      if (delay === 0) timers.set(++nextTimer, callback);
      else timeouts.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout(id: number) { timers.delete(id); timeouts.delete(id); },
    setInterval(callback: () => void) { poll = callback; return 1; },
    clearInterval() { poll = undefined; },
  });
  const renderTree = () => { cursor = 0; return exports.default!(); };
  const render = () => {
    const node = renderTree();
    return node.type === 'Fragment' ? node.children[0] : node;
  };
  render();
  const cleanups = effects.splice(0).map((effect) => effect());
  function drainTimers() {
    for (const [id, callback] of timers) { timers.delete(id); callback(); }
  }
  return {
    render, renderTree, redirects, drainTimers, cleanup: () => cleanups.forEach((dispose) => dispose?.()), requests,
    auth(event: string, ownerId: string | null) {
      authListener?.(event, ownerId ? { user: { id: ownerId } } : null);
      drainTimers();
    },
    foreground() { foreground?.('active'); drainTimers(); },
    poll() { poll?.(); drainTimers(); },
    expireCheck() { timeouts.values().next().value?.(); },
    async resolve(index: number, result: AccessResult) {
      assert.ok(requests[index], 'Expected an official scope lookup');
      requests[index](result);
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    async resolveResident(index: number, result: PortalAccessResult) {
      assert.ok(residentRequests[index], 'Expected a resident access lookup');
      residentRequests[index](result);
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

test('sign-out prevents a late scope result from mounting the official workspace', async () => {
  const layout = loadLayout();
  layout.auth('INITIAL_SESSION', 'official-a');
  layout.auth('SIGNED_OUT', null);
  await layout.resolve(0, { scope: barangayScope, error: null });
  assert.notEqual(layout.render().type, 'OfficialPortalProvider');
  assert.deepEqual(layout.redirects, ['/(auth)/official-login']);
  layout.cleanup?.();
});

test('resident foreground checks hide protected content and ignore a superseded allow', async () => {
  const layout = loadLayout('resident');
  const granted = { status: 'allowed', destination: '/(main)/home' } as const;
  layout.auth('INITIAL_SESSION', 'resident-a');
  await layout.resolveResident(0, granted);
  assert.equal(layout.render().type, 'ResidentDataProvider');
  const tabs = layout.render().children[0].children[0].children[0];
  const bar = (tabs.props.tabBar as (props: object) => Node)({});
  (bar.props.onReportPress as () => void)();
  const [workspace, modal] = layout.renderTree().children;
  assert.equal(modal.props.accessAllowed, true);
  assert.notEqual(workspace.props.key, modal.props.key, 'workspace and modal are keyed siblings');
  layout.foreground();
  assert.notEqual(layout.render().type, 'ResidentDataProvider');
  assert.equal(layout.renderTree().children[1].props.key, modal.props.key);
  assert.equal(layout.renderTree().children[1].props.accessAllowed, false);
  layout.auth('USER_UPDATED', 'resident-a');
  await layout.resolveResident(2, { status: 'denied' });
  await layout.resolveResident(1, granted);
  assert.notEqual(layout.render().type, 'ResidentDataProvider');
  assert.equal(layout.renderTree().children[1], null);
  assert.deepEqual(layout.redirects, ['/(auth)/login']);
  layout.cleanup();
});

test('a stale resident error cannot replace newer access and the current account can retry', async () => {
  const layout = loadLayout('resident');
  const granted = { status: 'allowed', destination: '/(main)/home' } as const;
  layout.auth('INITIAL_SESSION', 'resident-a');
  layout.auth('SIGNED_IN', 'resident-b');
  await layout.resolveResident(1, granted);
  await layout.resolveResident(0, { status: 'unavailable' });
  assert.equal(layout.render().props.ownerId, 'resident-b');
  layout.poll();
  await layout.resolveResident(2, { status: 'unavailable' });
  const errorScreen = layout.render();
  assert.notEqual(errorScreen.type, 'ResidentDataProvider');
  const retry = errorScreen.children[0].children.find((child) => child.type === 'RetryButton');
  assert.ok(retry);
  (retry.props.onPress as () => void)();
  layout.drainTimers();
  await layout.resolveResident(3, granted);
  assert.equal(layout.render().props.ownerId, 'resident-b');
  assert.deepEqual(layout.redirects, []);
  layout.cleanup();
});

test('a late scope lookup cannot replace the new account workspace', async () => {
  const layout = loadLayout();
  layout.auth('INITIAL_SESSION', 'official-a');
  layout.auth('SIGNED_IN', 'official-b');
  await layout.resolve(1, { scope: { ...barangayScope, barangay_id: 'barangay-b' }, error: null });
  const currentKey = layout.render().props.key;
  await layout.resolve(0, { scope: barangayScope, error: null });
  assert.equal(layout.render().props.key, currentKey);
  assert.deepEqual(layout.redirects, []);
  layout.cleanup?.();
});

test('transient access failure hides the workspace and a fresh check can recover it', async () => {
  const layout = loadLayout();
  layout.auth('INITIAL_SESSION', 'official-a');
  await layout.resolve(0, { scope: barangayScope, error: null });
  assert.equal(layout.render().type, 'OfficialPortalProvider');
  const draft = layout.render().props.draft as { fields: Map<string, unknown> };
  assert.ok(draft, 'The authorized scope must own the incident draft');
  draft.fields.set('route:title', 'Synthetic unfinished incident');
  draft.fields.set('route:media', [{ id: 'photo' }]);
  layout.foreground();
  assert.notEqual(layout.render().type, 'OfficialPortalProvider');
  await layout.resolve(1, { scope: null, error: 'Access unavailable' });
  assert.deepEqual(layout.redirects, []);
  assert.notEqual(layout.render().type, 'OfficialPortalProvider');
  const retry = layout.render().children[0].children.find((child) => child.type === 'RetryButton');
  assert.ok(retry);
  (retry.props.onPress as () => void)();
  layout.drainTimers();
  await layout.resolve(2, { scope: barangayScope, error: null });
  assert.equal(layout.render().type, 'OfficialPortalProvider');
  assert.equal(layout.render().props.draft, draft);
  assert.equal(draft.fields.get('route:title'), 'Synthetic unfinished incident');
  assert.deepEqual(draft.fields.get('route:media'), [{ id: 'photo' }]);
  layout.cleanup?.();
});

test('a periodic scope change remounts the workspace and a later denial hides it', async () => {
  const layout = loadLayout();
  layout.auth('INITIAL_SESSION', 'official-a');
  await layout.resolve(0, { scope: barangayScope, error: null });
  const firstKey = layout.render().props.key;
  const firstDraft = layout.render().props.draft;
  layout.poll();
  await layout.resolve(1, { scope: { ...barangayScope, barangay_id: 'barangay-b' }, error: null });
  assert.equal(layout.render().type, 'OfficialPortalProvider');
  assert.notEqual(layout.render().props.key, firstKey);
  assert.notEqual(layout.render().props.draft, firstDraft);
  layout.poll();
  await layout.resolve(2, { scope: null, error: null });
  assert.notEqual(layout.render().type, 'OfficialPortalProvider');
  assert.deepEqual(layout.redirects, ['/(auth)/official-login']);
  layout.cleanup?.();
});

test('a timed-out check hides content and ignores an eventual success', async () => {
  const layout = loadLayout();
  layout.auth('INITIAL_SESSION', 'official-a');
  await layout.resolve(0, { scope: barangayScope, error: null });
  layout.poll();
  layout.expireCheck();
  assert.notEqual(layout.render().type, 'OfficialPortalProvider');
  await layout.resolve(1, { scope: barangayScope, error: null });
  assert.notEqual(layout.render().type, 'OfficialPortalProvider');
  assert.deepEqual(layout.redirects, []);
  layout.poll();
  await layout.resolve(2, { scope: null, error: 'Access denied', denied: true });
  assert.deepEqual(layout.redirects, ['/(auth)/official-login']);
  layout.cleanup?.();
});

test('portal resolution never signs out on a delayed or ordinary authorization lookup error', async () => {
  let owner = 'resident-a';
  let signOuts = 0;
  const reads: ((result: { data: boolean | null; error: { code: string } | null; status: number }) => void)[] = [];
  const { outputText } = ts.transpileModule(readFileSync(new URL('../lib/portalAccess.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const session = () => ({ user: { id: owner } });
  const deps: Record<string, unknown> = {
    '@react-native-community/netinfo': { default: { fetch: async () => ({ isConnected: true }) } },
    './offlineIntake': { rememberResident: async () => {} },
    './auth': { getActiveSession: async () => session(), logout: async () => { signOuts += 1; } },
    './supabase': { supabase: {
      auth: { getSession: async () => ({ data: { session: session() }, error: null }) },
      rpc: () => new Promise((resolve) => reads.push(resolve)),
    } },
    './officialRegistration': {},
    './adminInvitePolicy': { isAuthorizationFailure: () => false },
  };
  runInNewContext(outputText, { exports, require(name: string) { assert.ok(name in deps, name); return deps[name]; } });
  const portal = exports as typeof import('../lib/portalAccess');
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const prior = portal.resolveSessionDestination();
  await settle();
  owner = 'resident-b';
  reads[0]({ data: null, error: { code: '08000' }, status: 503 });
  assert.equal(await prior, null);
  assert.equal(signOuts, 0);

  const unavailable = portal.checkPortalDestination(owner);
  await settle();
  reads[1]({ data: null, error: { code: '08000' }, status: 503 });
  assert.equal((await unavailable).status, 'unavailable');
  const retry = portal.checkPortalDestination(owner);
  await settle();
  reads[2]({ data: true, error: null, status: 200 });
  assert.equal((await retry).status, 'allowed');
  assert.equal(signOuts, 0);
});

test('offline resident access exposes only the draft action and drops it on account switch', async () => {
  const layout = loadLayout('resident');
  layout.auth('INITIAL_SESSION', 'resident-a');
  await layout.resolveResident(0, { status: 'draft', ownerId: 'resident-a' });
  assert.notEqual(layout.render().type, 'ResidentDataProvider');
  const action = layout.render().children[0].children[1];
  (action.props.onPress as () => void)();
  assert.equal(layout.renderTree().children[1].props.draftOnly, true);
  layout.auth('SIGNED_IN', 'resident-b');
  assert.ok(!layout.renderTree().children[1]);
  await layout.resolveResident(1, { status: 'denied' });
  assert.notEqual(layout.render().type, 'ResidentDataProvider');
  layout.cleanup();
});

test('the open report keeps its identity when the resident workspace falls back offline', async () => {
  const layout = loadLayout('resident');
  layout.auth('INITIAL_SESSION', 'resident-a');
  await layout.resolveResident(0, { status: 'allowed', destination: '/(main)/home' });
  const tabs = layout.render().children[0].children[0].children[0];
  const nav = (tabs.props.tabBar as (props: object) => Node)({});
  (nav.props.onReportPress as () => void)();
  const onlineModal = layout.renderTree().children[1];
  layout.foreground();
  const checkingModal = layout.renderTree().children[1];
  assert.equal(checkingModal.props.key, onlineModal.props.key);
  assert.equal(checkingModal.props.accessAllowed, false);
  assert.equal(checkingModal.props.accessChecking, true);
  await layout.resolveResident(1, { status: 'draft', ownerId: 'resident-a' });
  const offlineModal = layout.renderTree().children[1];
  assert.equal(offlineModal.props.key, onlineModal.props.key);
  assert.equal(offlineModal.props.accessAllowed, true);
  assert.equal(offlineModal.props.accessChecking, false);
  assert.equal(offlineModal.props.draftOnly, true);
  assert.notEqual(layout.render().type, 'ResidentDataProvider');
  layout.foreground();
  await layout.resolveResident(2, { status: 'unavailable' });
  const unavailableModal = layout.renderTree().children[1];
  assert.equal(unavailableModal.props.accessAllowed, false);
  assert.equal(unavailableModal.props.accessChecking, false);
  layout.foreground();
  layout.auth('SIGNED_IN', 'resident-b');
  assert.ok(!layout.renderTree().children[1]);
  await layout.resolveResident(3, { status: 'draft', ownerId: 'resident-a' });
  assert.ok(!layout.renderTree().children[1]);
  layout.cleanup();
});
