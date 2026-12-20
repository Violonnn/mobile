import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function loadProfile() {
  let ownerId: string | null = 'resident-a';
  const reads: { ownerId: string | null; filter?: string; complete: (id: string) => void }[] = [];
  const { outputText } = ts.transpileModule(readFileSync(new URL('../lib/profile.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const dependencies: Record<string, unknown> = {
    './auth': {},
    './validation/name': {},
    './schemaCompatibility': {},
    './supabase': { supabase: {
      auth: { getSession: async () => ({ data: { session: ownerId ? { user: { id: ownerId } } : null }, error: null }) },
      from(table: string) {
        let filter: string | undefined;
        const query = {
          select() { return query; },
          eq(column: string, id: string) { assert.equal(column, 'id'); filter = id; return query; },
          async maybeSingle() {
            if (table === 'app_profiles_public') return { data: { avatar_path: null }, error: null };
            assert.equal(table, 'profiles_public');
            return new Promise((resolve) => reads.push({
              ownerId, filter, complete: (id) => resolve({ data: { id }, error: null }),
            }));
          },
        };
        return query;
      },
    } },
  };
  runInNewContext(outputText, {
    exports,
    require(name: string) { assert.ok(name in dependencies, name); return dependencies[name]; },
  });
  return {
    reads,
    profile: exports as typeof import('../lib/profile'),
    switchTo(id: string | null) { ownerId = id; },
    settle: () => new Promise<void>((resolve) => setImmediate(resolve)),
  };
}

test('resident B starts their own profile read while resident A has a request in flight', async () => {
  const { profile, reads, switchTo, settle } = loadProfile();
  const previous = profile.fetchMyProfile();
  await settle();
  switchTo('resident-b');
  const current = profile.fetchMyProfile();
  const duplicate = profile.fetchMyProfile({ force: true });
  await settle();
  assert.deepEqual(reads.map((read) => read.ownerId), ['resident-a', 'resident-b']);
  assert.deepEqual(reads.map((read) => read.filter), ['resident-a', 'resident-b']);
  reads[1].complete('resident-b');
  assert.equal((await current).profile?.id, 'resident-b');
  assert.equal((await duplicate).profile?.id, 'resident-b');
  reads[0].complete('resident-a');
  assert.equal((await previous).profile, null);
  assert.equal((await profile.fetchMyProfile()).profile?.id, 'resident-b');
  assert.equal(reads.length, 2);
});

test('a signed-out session neither receives an old profile nor makes a profile query', async () => {
  const { profile, reads, switchTo, settle } = loadProfile();
  const previous = profile.fetchMyProfile();
  await settle();
  switchTo(null);
  const current = profile.fetchMyProfile();
  reads[0].complete('resident-a');
  assert.equal((await current).profile, null);
  assert.equal((await previous).profile, null);
  assert.equal(reads.length, 1);
});

test('clearing resident access discards an old response even if the same account returns', async () => {
  const { profile, reads, settle } = loadProfile();
  const previous = profile.fetchMyProfile();
  await settle();
  profile.clearMyProfileCache();
  const current = profile.fetchMyProfile();
  await settle();
  assert.equal(reads.length, 2);
  reads[0].complete('resident-a');
  assert.equal((await previous).profile, null);
  reads[1].complete('resident-a');
  assert.equal((await current).profile?.id, 'resident-a');
  assert.equal((await profile.fetchMyProfile()).profile?.id, 'resident-a');
  assert.equal(reads.length, 2);
});
