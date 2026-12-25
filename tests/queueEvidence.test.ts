import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

type Node = { type: string; props: { onPress: (event: unknown) => void; onError: () => void; source: { uri: string } }; children: unknown[] };

function preview(count: number | null, url: string | null, withBadge = false) {
  const source = readFileSync(new URL('../components/official/QueueEvidence.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
  });
  let cursor = 0;
  let reads = 0;
  const state: unknown[] = [];
  const deps: Record<string, unknown> = {
    react: {
      Fragment: 'Fragment',
      createElement(type: unknown, props: unknown, ...children: unknown[]) {
        return typeof type === 'function' ? type(props) : { type, props, children };
      },
      useEffect() {},
      useRef: (current: unknown) => ({ current }),
      useState(initial: unknown) {
        const index = cursor++;
        if (!(index in state)) state[index] = initial;
        return [state[index], (next: unknown) => {
          state[index] = typeof next === 'function' ? next(state[index]) : next;
        }];
      },
    },
    'react-native': { Image: 'Image', Pressable: 'Pressable', Text: 'Text', View: 'View' },
    '../../styles/screens/mdrrmoReports.styles': { mdrrmoReportsStyles: {} },
    '../../lib/officialReports': {
      async fetchQueueMedia(ids: string[], refresh: boolean) {
        assert.deepEqual([...ids], ['one']);
        assert.equal(refresh, true);
        reads++;
        if (withBadge && reads > 1) return { counts: new Map([['one', 0]]), thumbnails: new Map() };
        return { counts: new Map([['one', 2]]), thumbnails: new Map([['one', { thumbnailUrl: 'fresh' }]]) };
      },
    },
  };
  const exports = {} as { default: (props: unknown) => Node };
  runInNewContext(outputText, { exports, require: (name: string) => deps[name] });
  return {
    reads: () => reads,
    render() {
      cursor = 0;
      return exports.default({ id: 'one', count, url,
        renderCount: withBadge ? (current: number | null) => current != null && current > 1 ? '+' + (current - 1) : null : undefined });
    },
  };
}

test('confirmed zero is distinct from unavailable metadata or preview', () => {
  assert.match(JSON.stringify(preview(0, null).render()), /No attachments/);
  assert.match(JSON.stringify(preview(null, null).render()), /Attachments unavailable/);
  assert.match(JSON.stringify(preview(2, null).render()), /2 · Preview unavailable/);
});

test('decode failure retries only the failed report and suppresses duplicate presses', async () => {
  const fixture = preview(2, 'invalid');
  fixture.render().props.onError();
  const retry = fixture.render();
  assert.equal(retry.type, 'Pressable');
  retry.props.onPress({ stopPropagation() {} });
  retry.props.onPress({ stopPropagation() {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fixture.reads(), 1);
  assert.equal(fixture.render().props.source.uri, 'fresh');
});

test('dashboard count rendering updates after scoped recovery and clears at zero', async () => {
  const fixture = preview(null, null, true);
  const start = fixture.render();
  assert.equal(start.children[1], null);
  const retry = (node: Node) => node.props.onPress({ stopPropagation() {} });
  retry(start.children[0] as Node);
  await new Promise<void>(resolve => setImmediate(resolve));
  const recovered = fixture.render();
  assert.equal(recovered.children[1], '+1');
  (recovered.children[0] as Node).props.onError();
  retry(fixture.render().children[0] as Node);
  await new Promise<void>(resolve => setImmediate(resolve));
  const empty = fixture.render();
  assert.equal(empty.children[1], null);
  assert.match(JSON.stringify(empty), /No attachments/);
});
