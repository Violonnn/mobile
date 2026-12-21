import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

type Node = { type: string; props: { children: unknown[]; accessibilityLabel?: string } };
const photo = 'public-safe/fixture/display.jpg';
const detail = { title: 'Flood', description: 'Confirmed incident', barangayName: 'Fixture',
  status: 'verified', createdAt: '2026-12-21', timeline: [], photoPaths: [photo] };
const signedPhoto = { urls: new Map([[photo, 'fixture-signed-url']]), error: null };

function fixture() {
  const source = readFileSync(new URL('../components/official/MayorSituationDetail.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  const states: unknown[] = [];
  let cursor = 0;
  let effect: (() => () => void) | undefined;
  let publicationChanged: (() => void) | undefined;
  let interval: (() => void) | undefined;
  let response = { data: detail as typeof detail | null, error: null as Error | null };
  let signing = Promise.resolve(signedPhoto);
  const dependencies: Record<string, unknown> = {
    react: { __esModule: true, default: { createElement: (type: string, props: object, ...children: unknown[]) =>
      ({ type, props: { ...props, children } }), Fragment: 'Fragment' },
    useCallback: (callback: unknown) => callback,
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in states)) states[index] = initial;
      return [states[index], (value: unknown) => {
        states[index] = typeof value === 'function' ? value(states[index]) : value;
      }];
    } },
    'expo-router': { useFocusEffect: (callback: typeof effect) => { effect ??= callback; },
      useLocalSearchParams: () => ({ id: 'fixture' }), useRouter: () => ({}) },
    'react-native': Object.fromEntries(['ActivityIndicator', 'Image', 'ScrollView', 'Text', 'TouchableOpacity', 'View']
      .map((name) => [name, name])),
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    '../../lib/formatTime': { formatPublishedAt: () => 'Date' },
    '../../lib/mediaUrlCache': { resolveSignedMediaUrls: () => signing },
    '../../lib/navigation': {},
    '../../lib/reportPublication': { subscribeToReportPublicationChanges(callback: () => void) {
      publicationChanged = callback;
      return () => { publicationChanged = undefined; };
    } },
    '../../lib/supabase': { supabase: { rpc: () => ({ abortSignal: async () => response }) } },
    '../../styles/screens/official.styles': { officialStyles: {} },
    '../../styles/theme': { colors: {} },
  };
  const runtime = {} as { default: () => Node };
  runInNewContext(outputText, { exports: runtime, AbortController,
    require(name: string) { assert.ok(name in dependencies, name); return dependencies[name]; },
    setInterval(callback: () => void, delay: number) { assert.equal(delay, 15_000); interval = callback; return 1; },
    clearInterval() { interval = undefined; },
  });
  function render() { cursor = 0; return runtime.default(); }
  function countPhotos(node: unknown): number {
    if (Array.isArray(node)) return node.reduce<number>((total, child) => total + countPhotos(child), 0);
    if (!node || typeof node !== 'object' || !('props' in node)) return 0;
    const element = node as Node;
    return element.type === 'Image' ? 1 : countPhotos(element.props.children);
  }
  render();
  return {
    focus() { assert.ok(effect); return effect(); },
    photos() { return countPhotos(render()); },
    changed() { publicationChanged?.(); },
    tick() { interval?.(); },
    withdraw() { response = { data: { ...detail, photoPaths: [] }, error: null }; },
    approve() { response = { data: detail, error: null }; },
    fail() { response = { data: null, error: new Error('Refresh failed') }; },
    delaySigning() {
      let complete!: (value: typeof signedPhoto) => void;
      signing = new Promise((resolve) => { complete = resolve; });
      return () => complete(signedPhoto);
    },
  };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('an open Mayor detail removes a withdrawn photo immediately and fails closed on refresh errors', async () => {
  const screen = fixture();
  const blur = screen.focus();
  try {
    await settle();
    assert.equal(screen.photos(), 1);
    screen.tick();
    await settle();
    assert.equal(screen.photos(), 1, 'An unchanged approved photo returns after revalidation');
    screen.withdraw();
    screen.changed();
    assert.equal(screen.photos(), 0, 'The local publication change clears visible photos before reloading');
    await settle();
    screen.approve();
    screen.tick();
    await settle();
    assert.equal(screen.photos(), 1);
    screen.fail();
    screen.tick();
    await settle();
    assert.equal(screen.photos(), 0);
  } finally { blur(); }
});

test('a delayed signing response cannot restore a photo after a poll observes remote withdrawal', async () => {
  const screen = fixture();
  const completeSigning = screen.delaySigning();
  const blur = screen.focus();
  try {
    await settle();
    screen.withdraw();
    screen.tick();
    await settle();
    completeSigning();
    await settle();
    assert.equal(screen.photos(), 0);
  } finally { blur(); }
});
