import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createOfficialIncidentDraft } from '../lib/officialIncidentDraft.ts';
import { createLocationRequestTracker } from '../lib/reportLocation.ts';
import type { GpsPosition } from '../lib/location';

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const staleFix = { latitude: 10, longitude: 123, accuracyMeters: 5 };
const approximateFix = { latitude: 11, longitude: 124, accuracyMeters: 80 };
const selectedFix = { latitude: 12, longitude: 125, accuracyMeters: 5 };

function fixture(slot: 'modal' | 'route') {
  const draft = createOfficialIncidentDraft();
  const requests: ((result: { position: GpsPosition; address: null; error: null }) => void)[] = [];
  let uuid = 0;
  function mount(retainTab = false) {
    let cursor = 0;
    let state: unknown[] = [];
    const tabState: unknown[] = [];
    let formState: unknown[] = [];
    let formKey: unknown;
    let hasForm = false;
    let focused = false;
    let focusCallback: (() => (() => void) | void) | undefined;
    let blurCallback: (() => void) | void;
    const effects: (() => (() => void) | void)[] = [];
    const layoutEffects: (() => void)[] = [];
    const react = {
      createElement: (type: unknown, props: Node['props'] | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }),
      createContext: () => ({}),
      useContext: () => ({
        draft, officialKind: 'BDRRMO', loading: false,
        scope: { barangay_id: 'fixture-barangay', barangay_name: 'Fixture' },
      }),
      useState(initial: unknown) {
        const index = cursor++;
        const componentState = state;
        if (!(index in componentState)) componentState[index] = typeof initial === 'function' ? initial() : initial;
        return [componentState[index], (next: unknown) => {
          componentState[index] = typeof next === 'function' ? next(componentState[index]) : next;
        }];
      },
      useRef(initial: unknown) {
        const index = cursor++;
        if (!(index in state)) state[index] = { current: initial };
        return state[index];
      },
      useCallback: (fn: unknown) => fn,
      useLayoutEffect: (effect: () => void) => { layoutEffects.push(effect); },
      useEffect: (effect: () => (() => void) | void) => { effects.push(effect); },
      useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
    };
    function load(path: string, deps: Record<string, unknown>) {
      const source = readFileSync(new URL(path, import.meta.url), 'utf8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React },
      });
      const exports: Record<string, unknown> = {};
      runInNewContext(outputText, {
        React: react, exports, setTimeout, clearTimeout,
        require(name: string) {
          if (name === 'react') return react;
          assert.ok(name in deps, name);
          return deps[name];
        },
      });
      return exports;
    }
    const portal = load('../context/OfficialPortalContext.tsx', { '../lib/officialReports': {} });
    const module = load('../app/official/log-incident.tsx', {
      'react-native': {
        Alert: {}, View: 'View', Text: 'Text', TouchableOpacity: 'Button', ScrollView: 'ScrollView',
        KeyboardAvoidingView: 'KeyboardAvoidingView', Platform: { OS: 'ios' },
      },
      'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
      'expo-router': {
        useRouter: () => ({}),
        useFocusEffect: (callback: () => (() => void) | void) => { focusCallback = callback; },
      },
      'expo-status-bar': { StatusBar: 'StatusBar' },
      '@expo/vector-icons': { Ionicons: 'Ionicons' },
      '../../styles/screens/official.styles': { officialStyles: {} },
      '../../styles/theme': { colors: {} },
      '../../lib/navigation': { goBackOrReplace() {} },
      '../../components/ui/OfficialScreenSkeletons': {},
      '../../context/OfficialPortalContext': portal,
      '../../components/report/LocationStep': { default: 'LocationStep' },
      '../../components/report/AttachmentsStep': { default: 'AttachmentsStep' },
      '../../components/report/DetailsStep': {},
      '../../components/report/ReportLocationPicker': { default: 'Picker' },
      '../../lib/location': {
        getCurrentGpsWithAddress: () => new Promise((resolve) => requests.push(resolve)),
        isLowConfidenceLocation: (position: GpsPosition) => position.accuracyMeters === 80,
        resolveReadableAddress: async () => ({ address: null }),
        createLocationRequestTracker,
      },
      '../../lib/reportMedia': { randomUuid: () => String(++uuid), totalVideoSeconds: () => 0, deletePersistedReportMedia() {} },
      '../../lib/barangays': {},
      '../../components/official/WorkflowForm': {},
      '../../lib/officialReportSubmit': {},
      '../../lib/fieldPhotoReview': {},
      '../../components/official/ReportPublicationFields': {},
    }) as { default: () => Node | null; OfficialReportForm: (props: { onClose?: () => void }) => Node };
    let cleanup: (void | (() => void))[] = [];
    const render = () => {
      cursor = 0;
      if (retainTab) {
        state = tabState;
        const child = module.default();
        if (!child) {
          cleanup.forEach((dispose) => dispose?.());
          cleanup = [];
          hasForm = false;
          return null;
        }
        if (!hasForm || formKey !== child.props.key) {
          cleanup.forEach((dispose) => dispose?.());
          formState = [];
          formKey = child.props.key;
          hasForm = false;
        }
        state = formState;
        cursor = 0;
      }
      const node = module.OfficialReportForm(slot === 'modal' ? { onClose() {} } : {});
      layoutEffects.splice(0).forEach((effect) => effect());
      if (!hasForm) {
        cleanup = effects.splice(0).map((effect) => effect());
        hasForm = true;
      }
      effects.length = 0;
      return node;
    };
    render();
    function find(value: unknown, predicate: (node: Node) => boolean): Node | undefined {
      if (!value || typeof value !== 'object' || !('props' in value)) return;
      const node = value as Node;
      if (predicate(node)) return node;
      for (const child of node.children) {
        const match = find(child, predicate);
        if (match) return match;
      }
    }
    return {
      close() { (find(render(), (node) => node.props.accessibilityLabel === 'Go back')?.props.onPress as () => void)(); },
      retry() { (find(render(), (node) => 'needsConfirmation' in node.props)?.props.onRetry as () => void)(); },
      picker() { return find(render(), (node) => 'incidentPosition' in node.props); },
      focus() {
        if (!focused) {
          focused = true;
          blurCallback = focusCallback?.();
          render();
        }
      },
      blur() {
        focused = false;
        blurCallback?.();
        blurCallback = undefined;
        render();
      },
      editDescription(description: string) {
        const attachments = find(render(), (node) => 'onAddPhoto' in node.props);
        assert.ok(attachments);
        (attachments.props.onNext as () => void)();
        const details = find(render(), (node) => 'onChangeDescription' in node.props);
        assert.ok(details);
        (details.props.onChangeDescription as (value: string) => void)(description);
      },
      unmount() { cleanup.forEach((dispose) => dispose?.()); },
    };
  }
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  async function resolve(index: number, position: GpsPosition) {
    assert.ok(requests[index], 'Expected a fresh GPS request');
    requests[index]({ position, address: null, error: null });
    await tick();
  }
  return { mount, resolve, tick, requests, draft };
}

test('the retained incident tab starts a new form only when refocused after close', async () => {
  const runtime = fixture('route');
  const tab = runtime.mount(true);
  await runtime.tick();
  assert.equal(runtime.requests.length, 0, 'An unfocused tab does not acquire GPS');
  tab.focus();
  await runtime.tick();
  const oldIdentity = runtime.draft.fields.get('route:submissionIdentity') as { reportId: string; operationId: string };
  assert.ok(oldIdentity);
  tab.close();
  tab.blur();
  await runtime.tick();
  assert.equal(runtime.requests.length, 1, 'No new lookup starts while the tab is hidden');
  tab.focus();
  await runtime.tick();
  assert.equal(runtime.requests.length, 2, 'Refocus starts one lookup for the new incident');
  const newIdentity = runtime.draft.fields.get('route:submissionIdentity') as typeof oldIdentity;
  assert.ok(newIdentity);
  assert.notEqual(newIdentity.reportId, oldIdentity.reportId);
  assert.notEqual(newIdentity.operationId, oldIdentity.operationId);
  await runtime.resolve(1, selectedFix);
  await runtime.resolve(0, staleFix);
  assert.equal(runtime.draft.fields.get('route:position'), selectedFix);
  assert.equal(runtime.draft.fields.get('route:step'), 'attachments');
  tab.editDescription('Synthetic incident details');
  assert.equal(runtime.draft.fields.get('route:description'), 'Synthetic incident details');
  assert.equal(runtime.draft.fields.get('route:step'), 'details');
  assert.equal(runtime.requests.length, 2);
  tab.unmount();
});

for (const slot of ['modal', 'route'] as const) {
  test(`${slot} starts fresh when discarded GPS resolves before reopening`, async () => {
    const runtime = fixture(slot);
    const first = runtime.mount();
    await runtime.tick();
    first.close();
    first.unmount();
    await runtime.resolve(0, staleFix);
    const second = runtime.mount();
    await runtime.tick();
    assert.equal(runtime.requests.length, 2);
    assert.equal(runtime.draft.fields.get(`${slot}:position`), null);
    assert.equal(runtime.draft.fields.get(`${slot}:step`), 'location');
    second.unmount();
  });

  test(`${slot} keeps the new pin when discarded GPS resolves last`, async () => {
    const runtime = fixture(slot);
    const first = runtime.mount();
    await runtime.tick();
    first.close();
    first.unmount();
    const second = runtime.mount();
    await runtime.tick();
    await runtime.resolve(1, approximateFix);
    const picker = second.picker();
    assert.ok(picker);
    (picker.props.onConfirm as (position: GpsPosition) => void)(selectedFix);
    await runtime.tick();
    await runtime.resolve(0, staleFix);
    assert.equal(runtime.draft.fields.get(`${slot}:position`), selectedFix);
    assert.equal(runtime.draft.fields.get(`${slot}:step`), 'attachments');
    second.unmount();
  });

  test(`${slot} retains the pending fix across a same-draft remount`, async () => {
    const runtime = fixture(slot);
    const beforeCheck = runtime.mount();
    await runtime.tick();
    beforeCheck.unmount();
    const afterCheck = runtime.mount();
    await runtime.tick();
    assert.equal(runtime.requests.length, 1);
    await runtime.resolve(0, approximateFix);
    assert.equal(runtime.draft.fields.get(`${slot}:position`), approximateFix);
    const picker = afterCheck.picker();
    assert.ok(picker);
    afterCheck.retry();
    (picker.props.onConfirm as (position: GpsPosition) => void)(selectedFix);
    await runtime.tick();
    await runtime.resolve(1, staleFix);
    assert.equal(runtime.draft.fields.get(`${slot}:position`), selectedFix);
    afterCheck.unmount();
  });
}

test('clearing a slot refuses late writes and leaves other slots unchanged', () => {
  const draft = createOfficialIncidentDraft();
  const oldGeneration = draft.generationFor('modal:media');
  draft.set('route:title', 'Other draft', draft.generationFor('route:title'));
  draft.clear('modal');
  draft.set('modal:media', ['stale attachment'], oldGeneration);
  assert.equal(draft.fields.has('modal:media'), false);
  draft.set('modal:media', ['current attachment'], draft.generationFor('modal:media'));
  draft.set('modal:media', ['stale attachment'], oldGeneration);
  assert.deepEqual(draft.fields.get('modal:media'), ['current attachment']);
  assert.equal(draft.fields.get('route:title'), 'Other draft');
});
