import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { collectEvidence, contracts, inspectJobs, selectRun, validSummary } from '../scripts/dl-evidence.ts';

const revision = { head: 'a'.repeat(40), branch: 'fixture' };
const health = 'project-health.yml';
const android = 'phase2-android.yml';
const success = { status: 'completed', conclusion: 'success' };
function run(file: string) {
  return {
    ...success, id: file === health ? 41 : 42, name: 'Fixture', path: '.github/workflows/' + file,
    head_sha: revision.head, head_branch: revision.branch, head_repository: { full_name: 'Violonnn/mobile' },
    event: 'push', run_attempt: 2,
  };
}

function jobs(file: string) {
  return Object.entries(contracts[file]).map(([name, steps], id) => ({
    ...success, name, id, run_id: run(file).id, head_sha: revision.head,
    steps: steps.map(step => ({ ...success, name: step })),
  }));
}

test('review selects exact commit, branch, repository and workflow without falling back to green', () => {
  const old = run(health);
  const latest = { ...old, id: 55, event: 'workflow_dispatch', conclusion: 'failure' };
  const other = { ...old, id: 99 };
  assert.equal(selectRun(health, revision, [
    old, latest, { ...other, head_sha: 'b'.repeat(40) }, { ...other, head_branch: 'other' },
    { ...other, event: 'pull_request' }, { ...other, path: run(android).path },
    { ...other, head_repository: { full_name: 'other/mobile' } },
  ]), latest);
  assert.ok(inspectJobs(health, latest, []).length);
  assert.equal(selectRun(android, revision, [old]), undefined);
});

test('both CI contracts require matching jobs, every bundle and successful cleanup', () => {
  for (const file of [health, android]) {
    const candidate = run(file);
    const all = jobs(file);
    const yaml = readFileSync(candidate.path, 'utf8');
    for (const job of all) {
      for (const step of job.steps) assert.ok(yaml.includes('name: ' + step.name), step.name);
      assert.ok(inspectJobs(file, candidate, all.filter(item => item !== job)).length);
    }
    assert.deepEqual(inspectJobs(file, candidate, all), []);
    assert.ok(inspectJobs(file, candidate, [...all, all[0]]).length);
    all[0].head_sha = 'b'.repeat(40);
    assert.ok(inspectJobs(file, candidate, all).length);
    const skipped = jobs(file);
    const cleanup = skipped.flatMap(job => job.steps).find(step => step.name.startsWith('Stop disposable'));
    assert.ok(cleanup);
    cleanup.conclusion = 'skipped';
    assert.ok(inspectJobs(file, candidate, skipped).length);
  }
});

test('old isolation report, stale attempts, missing flows and wrong SHAs cannot certify recovery', () => {
  const summary = { run: 42, sha: revision.head, attempt: 2,
    passed: ['phase2-android', 'recovery-capture', 'recovery-offline', 'recovery-reconnect', 'recovery-upload-switch'] };
  assert.ok(validSummary(summary, run(android)));
  for (const change of [{ run: 41 }, { attempt: 1 }, { sha: 'other' }, { passed: summary.passed.slice(0, -1) }]) {
    assert.equal(validSummary({ ...summary, ...change }, run(android)), false);
  }
});

test('read-only API checks reject changed attempts and tampered Android archives independently', async t => {
  let healthReads = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL | string, options: RequestInit) => {
    assert.equal(options.method ?? 'GET', 'GET');
    const path = new URL(url).pathname;
    const file = path.includes(health) || path.includes('runs/41/') ? health : android;
    const list = (key: string, rows: unknown[]) => Response.json({ total_count: rows.length, [key]: rows });
    if (path.endsWith('/runs')) {
      const current = run(file);
      if (file === health && ++healthReads === 2) current.run_attempt++;
      return list('workflow_runs', [current]);
    }
    if (path.endsWith('/attempts/2/jobs')) return list('jobs', jobs(file));
    if (path.endsWith('/runs/42/artifacts')) return list('artifacts', [{
      id: 7, name: 'android-recovery-' + revision.head + '-2', expired: false, size_in_bytes: 3, digest: 'wrong',
    }]);
    if (path.endsWith('/artifacts/7/zip')) return Response.redirect('https://example.invalid/private-marker');
    assert.equal(options.headers, undefined);
    return new Response('zip');
  });
  const result = await collectEvidence(revision);
  assert.match(result[0].issues.join(), /attempt changed/);
  assert.match(result[1].issues.join(), /digest mismatch/);
  assert.doesNotMatch(JSON.stringify(result), /private-marker/);
});
