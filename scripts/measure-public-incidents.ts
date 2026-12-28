import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as mediaPolicy from '../lib/mediaPolicy.ts';
import * as publicPhotoPairs from '../lib/publicPhotoPairs.ts';
import * as reportLifecycle from '../lib/reportLifecycle.ts';

const revision = process.argv[2];
assert.ok(!revision || revision === 'worktree' || /^[a-f\d]{7,40}$/.test(revision), 'Use a commit hash or worktree.');
const mapPageSize = Number(process.argv[3] ?? 50);
assert.ok(mapPageSize === 50 || mapPageSize === 100, 'Use 50 or 100 rows per map page.');
const modules = new Map(['mediaUrlCache', 'reportPublication', 'publicIncidents'].map(name => {
  const file = `lib/${name}.ts`;
  const source = revision && revision !== 'worktree'
    ? execFileSync('git', ['show', `${revision}:${file}`], { encoding: 'utf8' }) : readFileSync(file, 'utf8');
  return [name, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText];
}));

function syntheticPosts(size: number) {
  return Array.from({ length: size }, (_, index) => {
    const report = index % 2 === 0;
    const withdrawn = index % 17 === 0;
    const photo = `synthetic/photo-${Math.floor(index / 4)}`;
    return {
      post_kind: report ? 'report' : 'incident',
      post_data: {
        report_id: report ? `report-${index}` : null,
        incident_case_id: `incident-${Math.floor(index / 2)}`,
        created_at: '2026-11-01T00:00:00Z', public_status: withdrawn ? 'withdrawn' : 'confirmed',
        barangay_name: `Barangay ${index % 5}`, public_location_mode: withdrawn ? 'barangay_only' : report ? 'exact_shared' : 'exact_for_safety',
        exact_latitude: 10.24, exact_longitude: 123.8, safety_location_reason: report ? null : 'Synthetic road closure',
        public_photo_display_paths: withdrawn ? [] : [`${photo}/display.jpg`],
        public_photo_thumbnail_paths: withdrawn ? [] : [`${photo}/thumbnail.jpg`],
        reporter_avatar_path: report && !withdrawn ? `synthetic/avatar-${index % 9}.jpg` : null,
      },
    };
  });
}

function loadRuntime(posts: ReturnType<typeof syntheticPosts>) {
  const counts = { pages: 0, signing: 0, signedPaths: 0, responseBytes: 0 };
  const supabase = {
    rpc: async (_name: string, { p_offset, p_limit }: { p_offset: number; p_limit: number }) => {
      counts.pages++;
      const data = posts.slice(p_offset, p_offset + p_limit);
      counts.responseBytes += Buffer.byteLength(JSON.stringify(data));
      return { data, error: null };
    },
    storage: { from: () => ({ createSignedUrls: async (paths: string[]) => {
      counts.signing++;
      counts.signedPaths += paths.length;
      const data = paths.map(path => ({ path, signedUrl: `signed:${path}` }));
      counts.responseBytes += Buffer.byteLength(JSON.stringify(data));
      return { data, error: null };
    } }) },
  };
  const dependencies: Record<string, unknown> = {
    './supabase': { supabase }, './mediaPolicy': mediaPolicy, './publicPhotoPairs': publicPhotoPairs,
    './reportLifecycle': reportLifecycle, './incidentTypes': { isIncidentType: () => false }, './edgeFunctionErrors': {},
  };
  for (const [name, script] of modules) {
    const exports = {};
    runInNewContext(script, { exports, require: (id: string) => {
      assert.ok(id in dependencies, `Unexpected dependency ${id}`);
      return dependencies[id];
    } });
    dependencies[`./${name}`] = exports;
  }
  return { counts, runtime: dependencies['./publicIncidents'] as typeof import('../lib/publicIncidents') };
}

async function measure(posts: ReturnType<typeof syntheticPosts>, includeMedia: boolean) {
  const { counts, runtime } = loadRuntime(posts);
  global.gc?.();
  const baselineHeap = process.memoryUsage().heapUsed;
  let sampledHeap = baselineHeap;
  let firstPageMs = 0;
  const visible: Awaited<ReturnType<typeof runtime.fetchPublicIncidents>>['incidents'] = [];
  const start = performance.now();
  const limit = includeMedia ? 50 : mapPageSize;
  for (let offset = 0; ; offset += limit) {
    const { incidents, error } = await runtime.fetchPublicIncidents({ offset, limit, includeMedia });
    if (offset === 0) firstPageMs = performance.now() - start;
    assert.equal(error, null);
    assert.deepEqual(Array.from(incidents, post => post.reportId ?? post.incidentCaseId),
      posts.slice(offset, offset + limit).map(post => post.post_data.report_id ?? post.post_data.incident_case_id));
    visible.push(...incidents);
    sampledHeap = Math.max(sampledHeap, process.memoryUsage().heapUsed);
    if (incidents.length < limit) break;
  }
  assert.equal(visible.length, posts.length);
  return { ...counts, firstPageMs, elapsedMs: performance.now() - start, sampledHeapBytes: sampledHeap - baselineHeap };
}

for (const size of [50, 500, 5000]) {
  const posts = syntheticPosts(size);
  for (const includeMedia of [true, false]) {
    const samples = [];
    for (let iteration = 0; iteration < 5; iteration++) samples.push(await measure(posts, includeMedia));
    const elapsed = samples.map(sample => sample.elapsedMs).sort((a, b) => a - b);
    const firstPage = samples.map(sample => sample.firstPageMs).sort((a, b) => a - b);
    const { pages, signing, signedPaths, responseBytes } = samples[0];
    console.log(JSON.stringify({ revision: revision ?? 'worktree', rows: size, includeMedia, pages, signing, signedPaths, responseBytes,
      firstPageMedianMs: Math.round(firstPage[2] * 100) / 100,
      medianMs: Math.round(elapsed[2] * 100) / 100, maxMs: Math.round(elapsed[4] * 100) / 100,
      maxSampledHeapBytes: Math.max(...samples.map(sample => sample.sampledHeapBytes)) }));
  }
}
