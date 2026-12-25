import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { inspect } from 'node:util';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const phone = '+639170000001';
const otherPhone = '+639000000002';
const otp = '827461';
const token = 'synthetic-credential';
const payload = `echoed provider data: ${phone} ${otp} ${token}`;

test('login with a PIN comparison superseded by reset never requests a login link', async () => {
  const runtime = fixture({ SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: token });
  const revisionBeforeReset = 0;
  let revision = revisionBeforeReset;
  let linkRequests = 0;
  const client = {
    from(table: string) {
      return { select: () => ({ eq: () => ({ maybeSingle: () => ({
        data: table === 'profiles'
          ? { id: 'fixture-user', pin_hash: 'old-hash', pin_revision: revision }
          : null,
      }) }) }) };
    },
    rpc(_name: string, args: { p_pin_revision: number }) {
      assert.equal(args.p_pin_revision, revisionBeforeReset);
      assert.notEqual(revision, revisionBeforeReset);
      return { data: 'stale' };
    },
    auth: { admin: {
      getUserById: () => ({ data: { user: { email: 'fixture@example.test' } } }),
      generateLink: () => {
        linkRequests++;
        return { data: { properties: { hashed_token: token } } };
      },
    } },
  };
  runtime.load('verify-login/index.ts', {
    '@supabase/supabase-js': { createClient: () => client },
    bcryptjs: { hashSync: () => 'dummy-hash', compareSync: () => {
      revision = 1;
      return true;
    } },
    '../_shared/http.ts': runtime.load('_shared/http.ts'),
    '../_shared/login-rate-limit.ts': runtime.load('_shared/login-rate-limit.ts'),
    '../_shared/login-email.ts': runtime.load('_shared/login-email.ts'),
    '../_shared/validation.ts': runtime.load('_shared/validation.ts'),
  });

  const response = await runtime.request({ phone, pin: '123456' });
  assert.equal(linkRequests, 0);
  assert.equal(response.status, 401);
  runtime.assertSanitized(await response.text());
});

test('PIN reset sanitizes Auth and storage failures and can retry', async () => {
  const runtime = fixture({
    SUPABASE_URL: 'http://localhost', SUPABASE_ANON_KEY: 'anon-fixture', SUPABASE_SERVICE_ROLE_KEY: token,
  });
  const error = { message: payload };
  let outcome = 'lookup';
  let resetWrites = 0;
  const client = {
    auth: { getUser: async () => {
      if (outcome === 'auth-rejected') throw new Error(payload);
      return { data: { user: { id: 'fixture-user', phone } } };
    } },
    rpc(name: string, args: { p_user_id: string; p_phone: string; p_pin_hash: string; p_session_id: string }) {
      resetWrites++;
      assert.equal(name, 'complete_pin_recovery');
      assert.equal(args.p_user_id, 'fixture-user');
      assert.equal(args.p_phone, phone);
      assert.equal(args.p_pin_hash, 'fixture-hash');
      assert.equal(args.p_session_id, 'fixture-session');
      if (outcome === 'lookup') return { data: null, error };
      if (outcome === 'rejected') throw new Error(payload);
      return { data: outcome === 'success', error: null };
    },
  };
  runtime.load('reset-pin/index.ts', {
    '@supabase/supabase-js': { createClient: () => client },
    bcryptjs: { hashSync: () => 'fixture-hash' },
    '../_shared/http.ts': runtime.load('_shared/http.ts'),
    '../_shared/validation.ts': {
      ...runtime.load('_shared/validation.ts'),
      verifiedSessionId: () => outcome === 'invalid-session' ? null : 'fixture-session',
    },
  });
  for (const [stage, status] of [
    ['auth-rejected', 500], ['invalid-session', 401], ['lookup', 500], ['missing', 400], ['rejected', 500], ['success', 200],
  ] as const) {
    outcome = stage;
    const previousWrites = resetWrites;
    const response = await runtime.request({ phone, pin: '123456' }).catch(() => null);
    assert.ok(response, `Reset must return a sanitized response for ${stage}`);
    runtime.assertSanitized(await response.text());
    assert.equal(response.status, status, stage);
    assert.equal(resetWrites - previousWrites, ['auth-rejected', 'invalid-session'].includes(stage) ? 0 : 1);
  }
});

test('PIN login denies authorization when attempt accounting fails or a lock has been established', async () => {
  for (const scenario of [
    { stage: 'read', status: 500, matches: true, allowed: true, writes: 0 },
    { stage: 'profile', status: 500, matches: true, allowed: true, writes: 0 },
    { stage: 'failure', status: 500, matches: false, allowed: true, writes: 1 },
    { stage: 'success', status: 500, matches: true, allowed: true, writes: 1 },
    { stage: 'missing', status: 401, matches: true, allowed: true, writes: 1 },
    { stage: 'auth-rejected', status: 500, matches: true, allowed: true, writes: 1 },
    { stage: 'auth-error', status: 500, matches: true, allowed: true, writes: 1 },
    { stage: 'email-update-error', status: 500, matches: true, allowed: true, writes: 1, emailUpdates: 1 },
    { stage: 'missing-email', status: 200, matches: true, allowed: true, writes: 1, emailUpdates: 1 },
    { stage: 'link-rejected', status: 500, matches: true, allowed: true, writes: 1, links: 1 },
    { stage: 'changed-during-link', status: 401, matches: true, allowed: true, writes: 1, links: 1 },
    { stage: 'none', status: 429, matches: true, allowed: false, writes: 1 },
    { stage: 'none', status: 401, matches: false, allowed: true, writes: 1 },
    { stage: 'none', status: 200, matches: true, allowed: true, writes: 1 },
  ]) {
    const runtime = fixture({ SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: token });
    const error = { message: payload };
    let writes = 0;
    let linkRequests = 0;
    let emailUpdates = 0;
    const client = {
      from(table: string) {
        return {
          select: (fields: string) => ({ eq: () => ({ maybeSingle: () => {
            if (table === 'login_attempts') {
              return { data: null, error: scenario.stage === 'read' ? error : null };
            }
            assert.equal(table, 'profiles');
            return {
              data: scenario.stage === 'missing' ? null : {
                id: 'fixture-user', pin_hash: 'fixture-hash',
                pin_revision: fields === 'pin_revision' && scenario.stage === 'changed-during-link' ? 1 : 0,
              },
              error: scenario.stage === 'profile' ? error : null,
            };
          } }) }),
        };
      },
      rpc(name: string, args: { p_phone: string; p_pin_matches: boolean; p_profile_id: string | null; p_pin_revision: number | null }) {
        assert.equal(name, 'apply_pin_login_attempt');
        assert.equal(args.p_phone, phone);
        assert.equal(args.p_pin_matches, scenario.stage !== 'missing' && scenario.matches);
        assert.equal(args.p_profile_id, scenario.stage === 'missing' ? null : 'fixture-user');
        assert.equal(args.p_pin_revision, scenario.stage === 'missing' ? null : 0);
        writes++;
        return {
          data: scenario.allowed ? 'applied' : 'locked',
          error: ['failure', 'success'].includes(scenario.stage) ? error : null,
        };
      },
      auth: { admin: {
        getUserById: async () => {
          if (scenario.stage === 'auth-rejected') throw new Error(payload);
          if (scenario.stage === 'auth-error') return { data: { user: null }, error };
          if (['email-update-error', 'missing-email'].includes(scenario.stage)) {
            return { data: { user: { email: null } }, error: null };
          }
          return { data: { user: { email: 'fixture@example.test' } } };
        },
        updateUserById: async () => {
          emailUpdates++;
          return { error: scenario.stage === 'email-update-error' ? error : null };
        },
        generateLink: async () => {
          linkRequests++;
          if (scenario.stage === 'link-rejected') throw new Error(payload);
          return { data: { properties: { hashed_token: 'login-fixture-hash' } }, error: null };
        },
      } },
    };
    runtime.load('verify-login/index.ts', {
      '@supabase/supabase-js': { createClient: () => client },
      bcryptjs: { hashSync: () => 'dummy-hash', compareSync: () => scenario.matches },
      '../_shared/http.ts': runtime.load('_shared/http.ts'),
      '../_shared/login-rate-limit.ts': runtime.load('_shared/login-rate-limit.ts'),
      '../_shared/login-email.ts': runtime.load('_shared/login-email.ts'),
      '../_shared/validation.ts': runtime.load('_shared/validation.ts'),
    });
    const response = await runtime.request({ phone, pin: '123456' }).catch(() => null);
    assert.ok(response, `Login must return a sanitized response for ${scenario.stage}`);
    runtime.assertSanitized(await response.text());
    assert.equal(response.status, scenario.status, scenario.stage);
    assert.equal(writes, scenario.writes);
    assert.equal(linkRequests, scenario.links ?? (scenario.status === 200 ? 1 : 0));
    assert.equal(emailUpdates, scenario.emailUpdates ?? 0);
  }
});

function interruptedProviderResponse(): Response {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new Error('Provider body interrupted', { cause: new Error(payload) }));
    },
  });
  return new Response(body, { status: 200 });
}

function fixture(environment: Record<string, string> = {}) {
  const logs: unknown[][] = [];
  let handler: ((request: Request) => Promise<Response>) | undefined;
  const log = (...args: unknown[]) => logs.push(args);

  function load(path: string, dependencies: Record<string, unknown> = {}, globals = {}) {
    const source = readFileSync(new URL(`../supabase/functions/${path}`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const exports = {};
    runInNewContext(outputText, {
      exports,
      require(name: string) {
        assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
        return dependencies[name];
      },
      console: { log, warn: log, error: log },
      Deno: {
        env: { get: (name: string) => environment[name] },
        serve: (serve: typeof handler) => { handler = serve; },
      },
      Response, AbortSignal, Error, ...globals,
    });
    return exports;
  }

  return {
    load,
    async request(body = {}) {
      assert.ok(handler);
      return handler(new Request('http://localhost', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }));
    },
    assertSanitized(response = '') {
      const output = inspect(logs, { depth: null }) + response;
      for (const secret of [phone, otherPhone, otp, token]) {
        assert.ok(!output.includes(secret), 'Authentication diagnostics leaked a synthetic value');
      }
    },
  };
}

test('phone recovery accepts only a fresh Auth verification and issues a session-bound grant', async () => {
  const runtime = fixture({ SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: token,
    SUPABASE_ANON_KEY: 'anon-fixture' });
  const sessionId = '89bce338-9e59-4bbe-bcaa-a70fe22a6678';
  const recoveryToken = `fixture.${Buffer.from(JSON.stringify({ session_id: sessionId })).toString('base64url')}.fixture`;
  let stage = 'limited';
  let verifications = 0;
  let grants = 0;
  const service = { rpc(name: string, args: Record<string, string>) {
    if (name === 'record_pin_recovery_attempt') return { data: stage !== 'limited', error: null };
    assert.equal(name, 'issue_pin_recovery_grant');
    assert.deepEqual({ ...args }, { p_user_id: 'fixture-user', p_phone: phone, p_session_id: sessionId });
    grants++;
    return { data: stage === 'accepted', error: stage === 'storage-error' ? { message: payload } : null };
  } };
  const auth = { auth: { verifyOtp() {
    verifications++;
    return stage === 'invalid' ? { data: {}, error: { message: payload } } : {
      data: { user: { id: 'fixture-user' }, session: { access_token: recoveryToken } }, error: null,
    };
  } } };
  runtime.load('request-registration-otp/index.ts', {
    '@supabase/supabase-js': { createClient: (_url: string, key: string) => key === token ? service : auth },
    '../_shared/http.ts': runtime.load('_shared/http.ts'),
    '../_shared/registration-otp-limit.ts': {},
    '../_shared/validation.ts': runtime.load('_shared/validation.ts', {}, { atob }),
  });
  for (const [condition, status] of [['limited', 429], ['invalid', 400], ['storage-error', 500], ['accepted', 200]] as const) {
    stage = condition;
    const response = await runtime.request({ phone, purpose: 'password_reset', resetCode: otp });
    const body = await response.text();
    runtime.assertSanitized(body);
    assert.equal(response.status, status);
    assert.equal(JSON.parse(body).recoveryToken, condition === 'accepted' ? recoveryToken : undefined);
  }
  assert.equal(verifications, 3);
  assert.equal(grants, 2);
});

test('SMS provider failures and successes do not log provider payloads or identifiers', async () => {
  const runtime = fixture({ IPROG_SMS_API_TOKEN: token });
  const results = [
    new Error(payload),
    new Response(JSON.stringify({ status: 500, message: payload }), { status: 500 }),
    new Response(payload, { status: 502 }),
    new Response(JSON.stringify({ status: 200, message_id: token })),
  ];
  const sms = runtime.load('_shared/iprogsms.ts', {}, {
    fetch: () => {
      const result = results.shift();
      if (result instanceof Error) throw result;
      return result;
    },
  }) as { sendIprogSms(options: { phoneNumber: string; message: string }): Promise<{ ok: boolean }> };
  for (const expected of [504, 500, 502, 200]) {
    const result = await sms.sendIprogSms({ phoneNumber: '09000000001', message: otp });
    if (expected === 200) {
      assert.equal(result.ok, true);
    } else {
      assert.equal(result.ok, false);
      assert.equal(Reflect.get(result, 'status'), expected);
    }
    runtime.assertSanitized(JSON.stringify(result));
  }
});

test('SMS provider body failure after headers returns a sanitized transport failure', async () => {
  const runtime = fixture({ IPROG_SMS_API_TOKEN: token });
  const sms = runtime.load('_shared/iprogsms.ts', {}, {
    fetch: interruptedProviderResponse,
  }) as { sendIprogSms(options: { phoneNumber: string; message: string }): Promise<unknown> };
  // Capture either outcome without allowing the test reporter to dump a raw exception.
  const outcome = await sms.sendIprogSms({ phoneNumber: '09170000001', message: otp }).catch(
    (error: unknown) => ({ rejected: error }),
  );
  runtime.assertSanitized(inspect(outcome, { depth: null }));
  assert.equal(JSON.stringify(outcome), JSON.stringify({ ok: false, status: 504 }));
});

test('official send rolls back the attempt and removes the unverified challenge after a body failure', async () => {
  const runtime = fixture({
    IPROG_SMS_API_TOKEN: token,
    SUPABASE_URL: 'http://localhost',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-role',
  });
  const inviteId = 'fixture-invite';
  const windowStartedAt = new Date().toISOString();
  let sendCount = 1;
  let lastSentAt: string | null = null;
  let challengePending = false;
  const operations: string[] = [];
  const client = {
    from(table: string) {
      switch (table) {
        case 'invites':
          return { select: () => ({ eq: () => ({ maybeSingle: () => ({
            data: { id: inviteId, invited_phone: phone, expires_at: new Date(Date.now() + 60_000).toISOString() },
          }) }) }) };
        case 'official_sms_otp_sends':
          return {
            select: () => ({ eq: () => ({ maybeSingle: () => ({
              data: { send_count: sendCount, last_sent_at: lastSentAt, window_started_at: windowStartedAt },
            }) }) }),
            upsert(row: { invite_id: string; send_count: number; last_sent_at: string | null; window_started_at: string }) {
              assert.equal(row.invite_id, inviteId);
              assert.equal(row.window_started_at, windowStartedAt);
              sendCount = row.send_count;
              lastSentAt = row.last_sent_at;
              operations.push(`send count ${sendCount}`);
              return { error: null };
            },
          };
        case 'official_sms_challenges':
          return {
            delete: () => ({ eq: (column: string, value: string) => ({ is: (filter: string, isNull: null) => {
              assert.equal(column, 'invite_id');
              assert.equal(value, inviteId);
              assert.equal(filter, 'verified_at');
              assert.equal(isNull, null);
              challengePending = false;
              operations.push('delete unverified challenge');
            } }) }),
            insert(row: { invite_id: string }) {
              assert.equal(row.invite_id, inviteId);
              challengePending = true;
              operations.push('insert challenge');
              return { error: null };
            },
          };
        default:
          assert.fail(`Unexpected table: ${table}`);
      }
    },
  };
  const sms = runtime.load('_shared/iprogsms.ts', {}, {
    fetch: () => {
      operations.push('read provider response');
      return interruptedProviderResponse();
    },
  });
  runtime.load('official-invite-registration/index.ts', {
    '@supabase/supabase-js': { createClient: () => client },
    '../_shared/iprogsms.ts': sms,
    '../_shared/http.ts': runtime.load('_shared/http.ts'),
    '../_shared/official-invite-policy.ts': runtime.load('_shared/official-invite-policy.ts'),
    '../_shared/validation.ts': runtime.load('_shared/validation.ts'),
  }, { crypto, TextEncoder });

  const response = await runtime.request({ action: 'send', token }).catch(
    (error: unknown) => ({ rejected: error }),
  );
  assert.ok(response instanceof Response, 'Official send must return a response');
  assert.equal(response.status, 502);
  const body = await response.text();
  runtime.assertSanitized(body);
  assert.deepEqual(JSON.parse(body), { error: 'Unable to send verification code. Please try again.' });
  assert.deepEqual(operations, [
    'send count 2', 'delete unverified challenge', 'insert challenge',
    'read provider response', 'send count 1', 'delete unverified challenge',
  ]);
  assert.equal(lastSentAt, null);
  assert.equal(challengePending, false);
});

test('registration denies a phone mismatch with sanitized diagnostics', async () => {
  const runtime = fixture({
    SUPABASE_URL: 'http://localhost',
    SUPABASE_ANON_KEY: 'fixture-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-role',
  });
  runtime.load('complete-registration/index.ts', {
    '@supabase/supabase-js': { createClient: () => ({
      auth: { getUser: () => ({ data: { user: { id: token, phone: otherPhone } }, error: null }) },
    }) },
    bcryptjs: {},
    '../_shared/http.ts': runtime.load('_shared/http.ts'),
    '../_shared/login-email.ts': runtime.load('_shared/login-email.ts'),
    '../_shared/validation.ts': runtime.load('_shared/validation.ts'),
  });
  const response = await runtime.request({
    phone,
    pin: '502739',
    details: {
      lastName: 'Example', firstName: 'Resident', birthYear: '1990',
      birthMonth: 4, barangay: 'Fixture', agreedToTerms: true,
    },
  });
  assert.equal(response.status, 403);
  runtime.assertSanitized(await response.text());
});

const hookScenarios = {
  'provider rejection': 502,
  'webhook verification failure': 500,
  'malformed hook payload': 400,
  'development bypass': undefined,
  'successful delivery': undefined,
};

for (const [scenario, expectedErrorCode] of Object.entries(hookScenarios)) {
  test(`SMS hook sanitizes ${scenario}`, async () => {
    const runtime = fixture({
      SEND_SMS_HOOK_SECRET: 'fixture-secret',
      DEV_OTP_BYPASS: String(scenario === 'development bypass'),
    });
    const sms = runtime.load('_shared/iprogsms.ts');
    let sendCount = 0;
    runtime.load('iprogsms-hook/index.ts', {
      standardwebhooks: { Webhook: class {
        verify() {
          if (scenario === 'webhook verification failure') {
            throw new Error('Webhook verification failed', { cause: new Error(payload) });
          }
          if (scenario === 'malformed hook payload') return { user: { phone }, sms: { otp: payload } };
          return { user: { phone }, sms: { otp } };
        }
      } },
      '../_shared/iprogsms.ts': {
        ...sms,
        sendIprogSms: () => {
          sendCount += 1;
          return scenario === 'successful delivery'
            ? { ok: true }
            : { ok: false, status: 502, body: payload };
        },
      },
    });
    const response = await runtime.request();
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(JSON.parse(body).error?.http_code, expectedErrorCode);
    assert.equal(sendCount, scenario === 'provider rejection' || scenario === 'successful delivery' ? 1 : 0);
    runtime.assertSanitized(body);
  });
}

test('verified attempt resumes after Auth interruption and lost completion response', async () => {
  const runtime = fixture({ SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: token });
  let created = 0;
  let activated = 0;
  let interrupted = true;
  const client = {
    rpc(name: string, args: { p_proof: string; p_finish: boolean }) {
      assert.equal(name, 'advance_official_registration');
      if (args.p_proof !== 'verified') return { error: { code: 'P0001' } };
      if (!created) return { data: { binding: 'bound', email: 'fixture@example.test' } };
      if (interrupted && args.p_finish) throw new Error('interrupted before consumption');
      if (!activated) {
        activated++;
        throw new Error('lost response');
      }
      return { data: { success: true, role: 'officer' } };
    },
    auth: { admin: { createUser(input: { app_metadata: { registration_binding: string } }) {
      assert.equal(input.app_metadata.registration_binding, 'bound');
      created++;
      return { data: { user: { id: 'fixture' } } };
    } } },
  };
  runtime.load('official-invite-registration/index.ts', {
    '@supabase/supabase-js': { createClient: () => client },
    '../_shared/iprogsms.ts': {},
    '../_shared/http.ts': runtime.load('_shared/http.ts'),
    '../_shared/official-invite-policy.ts': runtime.load('_shared/official-invite-policy.ts'),
    '../_shared/validation.ts': runtime.load('_shared/validation.ts'),
  }, { crypto, TextEncoder });
  const request = { action: 'register', token, firstName: 'Test', lastName: 'Officer', password: 'Synthetic-only-1234' };
  assert.equal((await runtime.request(request)).status, 400);
  assert.equal((await runtime.request({ ...request, proof: 'replaced' })).status, 409);
  assert.equal(created, 0);
  const retry = () => runtime.request({ ...request, proof: 'verified' });
  await assert.rejects(retry(), /interrupted before consumption/);
  assert.equal(activated, 0);
  interrupted = false;
  await assert.rejects(retry(), /lost response/);
  const response = await retry();
  assert.equal(response.status, 200);
  assert.equal(created, 1);
  assert.equal(activated, 1);
  runtime.assertSanitized(await response.text());
});
