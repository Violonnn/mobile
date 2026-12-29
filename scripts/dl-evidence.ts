import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const repo = 'Violonnn/mobile';
const api = 'https://api.github.com/repos/' + repo + '/actions/';
const flows = ['phase2-android', 'recovery-capture', 'recovery-offline', 'recovery-reconnect', 'recovery-upload-switch'];
const bundle = ['Export production JavaScript bundle'];

// Keep these contracts independent of the workflow under review.
export const contracts: Record<string, Record<string, string[]>> = {
  'project-health.yml': {
    'Code checks': ['Install from lockfile', 'Check Expo dependency versions', 'Run unit tests',
      'Check TypeScript', 'Lint application and Edge Functions'],
    'Edge Function type checks': ['Type-check every configured Edge Function'],
    'Database checks': ['Create disposable local database from migrations', 'Check public-schema SQL for errors',
      'Run database and RLS tests', 'Run concurrent report-flow check', 'Stop disposable local database'],
    'Local media integration': ['Configure disposable Auth test OTP', 'Start disposable local Supabase services',
      'Serve configured Edge Functions', 'Wait for media-flow functions',
      'Verify media processing and publication flow', 'Stop disposable local Supabase services'],
    'Bundle (android)': bundle, 'Bundle (ios)': bundle, 'Bundle (web)': bundle,
    'CI passed': ['Require every check to succeed'],
  },
  'phase2-android.yml': {
    'Resident account isolation on Android': ['Install from lockfile', 'Start disposable Supabase',
      'Prepare synthetic accounts and reports', 'Assemble standalone test APK',
      'Serve and verify resident PIN login', 'Exercise resident isolation, capture recovery, and pending upload',
      'Validate Android recovery and delivery results', 'Publish Android flow result', 'Stop disposable Supabase'],
  },
};

type Check = { name: string; status: string; conclusion: string | null };
type Job = Check & { head_sha: string; run_id: number; id: number; steps: Check[] };
type Run = Check & {
  id: number; run_attempt: number; head_sha: string; head_branch: string; event: string;
  path: string; head_repository: { full_name: string };
};
type Artifact = { id: number; name: string; expired: boolean; size_in_bytes: number; digest: string };
type Revision = { head: string; branch: string };

function successful(check: Check) {
  return check.status === 'completed' && check.conclusion === 'success';
}

export function selectRun(file: string, revision: Revision, runs: Run[]) {
  return runs.filter(run => run.path === '.github/workflows/' + file &&
    run.head_sha === revision.head && run.head_branch === revision.branch &&
    run.head_repository?.full_name === repo && ['push', 'workflow_dispatch'].includes(run.event))
    .sort((a, b) => b.id - a.id)[0];
}

export function inspectJobs(file: string, run: Run, jobs: Job[]) {
  const issues: string[] = [];
  if (!successful(run)) issues.push('Run unsuccessful or incomplete');
  for (const [name, expected] of Object.entries(contracts[file])) {
    const matches = jobs.filter(job => job.name === name);
    if (matches.length !== 1) {
      issues.push('Missing or duplicate job: ' + name);
      continue;
    }
    const [job] = matches;
    if (job.run_id !== run.id || job.head_sha !== run.head_sha || !successful(job)) {
      issues.push('Unverified job: ' + name);
    }
    for (const step of expected) {
      const found = job.steps?.filter(item => item.name === step);
      if (found?.length !== 1 || !successful(found[0])) issues.push(name + ' / ' + step);
    }
  }
  if (jobs.some(job => !successful(job) || job.steps?.some(step => !successful(step)))) {
    issues.push('Failed, skipped or unfinished job or step');
  }
  return issues;
}

export function validSummary(value: unknown, run: Run) {
  if (!value || typeof value !== 'object') return false;
  const summary = value as Record<string, unknown>;
  return summary.sha === run.head_sha && summary.run === run.id && summary.attempt === run.run_attempt &&
    JSON.stringify(summary.passed) === JSON.stringify(flows);
}

// Read only from the fixed repository. Never forward credentials to artifact storage.
async function get(path: string) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const response = await fetch(api + path, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
    signal: AbortSignal.timeout(10000), redirect: 'manual',
  });
  if (!response.ok && response.status !== 302) throw new Error('GitHub HTTP ' + response.status);
  return response;
}

async function list<T>(path: string, key: string): Promise<T[]> {
  const response = await get(path + (path.includes('?') ? '&' : '?') + 'per_page=100');
  const data = await response.json();
  if (!Array.isArray(data[key]) || data.total_count !== data[key].length) {
    throw new Error('Incomplete GitHub page');
  }
  return data[key];
}

async function androidResult(run: Run) {
  const name = 'android-recovery-' + run.head_sha + '-' + run.run_attempt;
  const artifacts = await list<Artifact>('runs/' + run.id + '/artifacts', 'artifacts');
  const matches = artifacts.filter(item => item.name === name);
  const [artifact] = matches;
  if (matches.length !== 1 || artifact.expired || !(artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 65536)
    || !Number.isSafeInteger(artifact.id)) throw new Error('Missing, expired or invalid Android artifact');
  const redirect = await get('artifacts/' + artifact.id + '/zip');
  const url = new URL(redirect.headers.get('location') ?? '');
  if (url.protocol !== 'https:' || redirect.status !== 302) throw new Error('Invalid artifact redirect');
  const response = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!response.ok || !response.body) throw new Error('Unavailable Android archive');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > artifact.size_in_bytes) throw new Error('Invalid archive size');
    chunks.push(chunk);
  }
  const zip = Buffer.concat(chunks);
  if (size !== artifact.size_in_bytes || 'sha256:' + createHash('sha256').update(zip).digest('hex') !== artifact.digest) {
    throw new Error('Android digest mismatch');
  }
  const python = process.platform === 'win32'
    ? [join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe'), 'python', 'py']
    : ['python3'];
  for (const command of python) {
    const result = spawnSync(command, ['-I', 'scripts/android-evidence.py', '--read'], {
      input: zip, timeout: 5000, maxBuffer: 16384, encoding: 'utf8', windowsHide: true,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test' },
    });
    if (result.error) continue;
    if (result.status === 0 && validSummary(JSON.parse(result.stdout), run)) {
      return { id: artifact.id, digest: artifact.digest, passed: flows };
    }
  }
  throw new Error('Invalid Android evidence or Python unavailable');
}

export async function collectEvidence(revision: Revision) {
  const results = [];
  for (const file of Object.keys(contracts)) {
    const path = 'workflows/' + file + '/runs?head_sha=' + revision.head;
    let link: string | undefined;
    const issues: string[] = [];
    try {
      const latest = async () => selectRun(file, revision, await list<Run>(path, 'workflow_runs'));
      const run = await latest();
      if (!run || !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt)) {
        throw new Error('No matching push or dispatch');
      }
      link = 'https://github.com/' + repo + '/actions/runs/' + run.id + '/attempts/' + run.run_attempt;
      const jobs = await list<Job>('runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs', 'jobs');
      issues.push(...inspectJobs(file, run, jobs));
      let artifact;
      if (!issues.length && file === 'phase2-android.yml') artifact = await androidResult(run);
      const current = await latest();
      if (current?.id !== run.id || current.run_attempt !== run.run_attempt || !successful(current)) {
        issues.push('Latest attempt changed or incomplete');
      }
      results.push({ file, link, jobs: jobs.map(job => ({
        id: job.id, name: Object.hasOwn(contracts[file], job.name) ? job.name : 'Other job',
        conclusion: job.conclusion,
      })), artifact, issues });
    } catch (error) {
      // Network errors may contain signed URLs. Emit only known local diagnostics.
      const message = error instanceof Error ? error.message : '';
      issues.push(/^(GitHub HTTP \d{3}|Incomplete GitHub page|No matching push or dispatch|Missing, expired or invalid Android artifact|Android digest mismatch|Invalid Android evidence or Python unavailable)$/.test(message)
        ? message : 'Evidence unavailable. Check GitHub access and retry.');
      results.push({ file, link, issues });
    }
  }
  return results;
}
