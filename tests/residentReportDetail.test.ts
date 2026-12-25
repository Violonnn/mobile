import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type { MapReportMarker, ReportMediaAttachment } from '../lib/reports';

const { outputText } = ts.transpileModule(readFileSync(new URL('../hooks/useReportDetail.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function loadDetailHook() {
  const slots: unknown[] = [];
  const requests: ((result: { report: MapReportMarker | null; error: string | null }) => void)[] = [];
  let cursor = 0;
  let changed = false;
  let layoutEffects: (() => void)[] = [];
  const cleanup = new Map<number, () => void>();
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (update: unknown) => {
        const next = typeof update === 'function' ? update(slots[index]) : update;
        if (!Object.is(next, slots[index])) changed = true;
        slots[index] = next;
      }];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useCallback(callback: unknown) { return callback; },
    useEffect() {},
    useLayoutEffect(effect: () => () => void, dependencies: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (previous && dependencies.every((value, i) => Object.is(value, previous[i]))) return;
      layoutEffects.push(() => {
        cleanup.get(index)?.();
        cleanup.set(index, effect());
        slots[index] = dependencies;
      });
    },
  };
  const exports = {} as typeof import('../hooks/useReportDetail');
  runInNewContext(outputText, { exports, require: (name: string) => name === 'react' ? react : {
    fetchMapReportById: () => new Promise((resolve) => requests.push(resolve)),
  } });
  return {
    requests,
    render(source: MapReportMarker | null, scope: string) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        cursor = 0;
        changed = false;
        layoutEffects = [];
        const result = exports.useReportDetail(source, { cacheScope: scope });
        if (changed) continue;
        layoutEffects.forEach((effect) => effect());
        return result;
      }
      throw new Error('Detail render did not settle');
    },
    unmount() { cleanup.forEach((dispose) => dispose()); },
  };
}

function marker(title: string): MapReportMarker {
  return {
    id: 'shared-report-id', title, description: '', incidentType: null, incidentTypeOther: null,
    status: 'pending', latitude: 0, longitude: 0, addressText: null, barangay_id: null,
    created_at: '2026-12-01T00:00:00Z',
    reporter: { id: 'resident-a', firstName: 'Synthetic', lastName: 'Resident', middleName: null, avatarPath: null },
    media: [], mediaDetailLoaded: true, upvoteCount: 0, commentCount: 0,
  };
}

function photo(id: string): ReportMediaAttachment {
  return { id, type: 'photo', url: 'https://example.invalid/photo', durationSeconds: null };
}

test('a response from a prior detail scope cannot replace the current report or populate the old cache', async () => {
  const runtime = loadDetailHook();
  const first = marker('first scope');
  const second = marker('second scope');
  const pending = runtime.render(first, 'resident-a').refresh();
  assert.equal(runtime.render(second, 'resident-b').report?.title, 'second scope');
  runtime.requests[0]({ report: { ...marker('late private detail'), media: [photo('private-photo')] }, error: null });
  await pending;
  assert.equal(runtime.render(second, 'resident-b').report?.title, 'second scope');
  assert.equal(runtime.render(first, 'resident-a').report?.media.length, 0);
});

test('closing a detail invalidates its pending refresh before it can seed a later view', async () => {
  const runtime = loadDetailHook();
  const first = marker('current detail');
  const pending = runtime.render(first, 'resident-a').refresh();
  runtime.render(null, 'resident-a');
  runtime.requests[0]({ report: { ...first, media: [photo('old-photo')] }, error: null });
  await pending;
  assert.equal(runtime.render(first, 'resident-a').report?.media.length, 0);

  const unmounted = runtime.render(first, 'resident-a').refresh();
  runtime.unmount();
  runtime.requests[1]({ report: marker('after unmount'), error: null });
  await unmounted;
  assert.equal(runtime.render(first, 'resident-a').report?.title, 'current detail');
});

test('the newest refresh wins and changing scope clears a stored detail for the same source', async () => {
  const runtime = loadDetailHook();
  const source = marker('source title');
  const first = runtime.render(source, 'resident-a').refresh();
  const second = runtime.render(source, 'resident-a').refresh();
  runtime.requests[1]({ report: marker('latest title'), error: null });
  await second;
  runtime.requests[0]({ report: null, error: 'prior refresh failure' });
  await first;
  const result = runtime.render(source, 'resident-a');
  assert.equal(result.report?.title, 'latest title');
  assert.equal(result.refreshError, null);
  assert.equal(result.refreshing, false);
  assert.equal(runtime.render(source, 'resident-b').report?.title, 'source title');
});
