import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import * as mediaPolicy from '../lib/mediaPolicy.ts';

type SigningResponse = { data: unknown; error: { message: string } | null };
function loadSigningRuntime(response: SigningResponse | Promise<SigningResponse> | ((paths: string[]) => SigningResponse)) {
  const requests: { paths: string[]; lifetime: number }[] = [];
  const compiled = ts.transpileModule(readFileSync(new URL('../lib/mediaUrlCache.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const runtimeExports: Record<string, unknown> = {};
  let now = 0;
  const dependencies: Record<string, unknown> = {
    './mediaPolicy': mediaPolicy,
    './supabase': { supabase: { storage: { from: () => ({
      createSignedUrls: async (paths: string[], lifetime: number) => {
        requests.push({ paths: Array.from(paths), lifetime });
        return typeof response === 'function' ? response(paths) : response;
      },
    }) } } },
  };
  runInNewContext(compiled.outputText, {
    exports: runtimeExports, module: { exports: runtimeExports },
    Date: { now: () => now },
    require(name: string) {
      assert.ok(name in dependencies, `Unexpected dependency ${name}`);
      return dependencies[name];
    },
  });
  return { requests, runtime: runtimeExports as typeof import('../lib/mediaUrlCache'), advance: (ms: number) => { now += ms; } };
}

test('public photo signing matches returned paths while reporting partial Storage failures', async () => {
  const { runtime, requests } = loadSigningRuntime({
    data: [{ path: 'second', signedUrl: 'signed:second' }, { path: 'first', error: 'Access denied', signedUrl: '' }],
    error: null,
  });
  const result = await runtime.resolveSignedMediaUrls({
    bucket: 'report-media', storagePaths: ['first', 'second'], variant: 'public-photo',
  });
  assert.equal(result.urls.get('first'), undefined);
  assert.equal(result.urls.get('second'), 'signed:second');
  assert.ok(result.error);
  assert.equal(requests[0].lifetime, 60, 'Public approvals receive short-lived capabilities');
});

test('public signing rejects unidentified or unrequested response rows', async () => {
  const { runtime } = loadSigningRuntime({
    data: [{ signedUrl: 'unidentified' }, { path: 'another-report', signedUrl: 'wrong-source' }], error: null,
  });
  const result = await runtime.resolveSignedMediaUrls({
    bucket: 'report-media', storagePaths: ['requested-display', 'requested-thumbnail'], variant: 'public-photo',
  });
  assert.equal(result.urls.size, 0, 'A response must identify the exact approved requested path');
  assert.ok(result.error);
});

test('publication cache invalidation forces fresh authorization without shortening private evidence tokens', async () => {
  const { runtime, requests } = loadSigningRuntime({
    data: [{ path: 'private-original', signedUrl: 'signed:private' }], error: null,
  });
  const request = { bucket: 'report-media', storagePaths: ['private-original'], variant: 'original' };
  await runtime.resolveSignedMediaUrls(request);
  await runtime.resolveSignedMediaUrls(request);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].lifetime, 3600);
  runtime.clearSignedMediaUrlCache();
  await runtime.resolveSignedMediaUrls(request);
  assert.equal(requests.length, 2);
});

test('late private signing responses cannot restore URLs after access invalidation', async () => {
  let completeSigning!: (response: SigningResponse) => void;
  const { runtime, requests } = loadSigningRuntime(new Promise((resolve) => { completeSigning = resolve; }));
  const request = { bucket: 'report-media', storagePaths: ['private-original'], variant: 'original' };
  const pending = runtime.resolveSignedMediaUrls(request);
  runtime.clearSignedMediaUrlCache();
  completeSigning({ data: [{ path: 'private-original', signedUrl: 'signed:private' }], error: null });
  const result = await pending;
  assert.equal(result.urls.size, 0);
  assert.ok(result.error);
  await runtime.resolveSignedMediaUrls(request);
  assert.equal(requests.length, 2);
});

test('public signing caps both request size and cache entries and refreshes near expiry', async () => {
  const { runtime, requests, advance } = loadSigningRuntime(paths => ({
    data: paths.map(path => ({ path, signedUrl: `signed:${path}` })), error: null,
  }));
  const sign = (storagePaths: string[]) => runtime.resolveSignedMediaUrls({ bucket: 'report-media', storagePaths, variant: 'public-photo' });
  const paths = Array.from({ length: 1025 }, (_, index) => `synthetic-${index}`);
  assert.equal((await sign([...paths, paths[0]])).urls.size, 1025);
  assert.deepEqual(requests.map(request => request.paths.length), [...Array(10).fill(100), 25]);
  await sign([paths.at(-1)!]);
  assert.equal(requests.length, 11, 'recent URL is reused');
  await sign([paths[0]]);
  assert.equal(requests.length, 12, 'oldest URL was evicted at the cache cap');
  advance(49_999);
  await sign([paths[0]]);
  assert.equal(requests.length, 12);
  advance(1);
  await sign([paths[0]]);
  assert.equal(requests.length, 13, 'public refresh starts 10 seconds before expiry');
});
