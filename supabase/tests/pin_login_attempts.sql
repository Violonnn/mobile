begin;
select no_plan();

insert into auth.users (id, aud, role, email)
values ('a1400000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'pin-fixture@example.test');
insert into public.profiles (id, phone, last_name, first_name, birth_year, birth_month, barangay, pin_hash)
values ('a1400000-0000-4000-8000-000000000001', 'pin-login-fixture', 'Fixture', 'PIN', '1990', 1, 'Fixture', 'old-hash');

create function pg_temp.try_pin(matches boolean, revision integer default 0)
returns text language sql as $$
  select public.apply_pin_login_attempt('pin-login-fixture', matches, 'a1400000-0000-4000-8000-000000000001', revision);
$$;
create function pg_temp.reset_pin()
returns boolean language sql as $$
  select public.reset_pin_and_clear_attempts('a1400000-0000-4000-8000-000000000001', 'pin-login-fixture', 'new-hash');
$$;

set local role anon;
select throws_ok($$select public.apply_pin_login_attempt('pin-login-fixture', false, null, null)$$,
  '42501', null, 'anonymous callers cannot change counters');
reset role;

set local role authenticated;
select throws_ok($$select public.apply_pin_login_attempt('pin-login-fixture', true, null, null)$$,
  '42501', null, 'authenticated callers cannot clear counters');
select throws_ok($$select public.reset_pin_and_clear_attempts('a1400000-0000-4000-8000-000000000001', 'pin-login-fixture', 'invalid')$$,
  '42501', null, 'authenticated callers cannot invoke the reset operation');
select throws_ok($$select pin_revision from public.profiles$$,
  '42501', null, 'authenticated callers cannot read the PIN revision');
reset role;

set local role service_role;
select is(pg_temp.try_pin(true), 'applied', 'valid PIN without history is accepted');
select is((select count(*) from public.login_attempts where phone = 'pin-login-fixture'), 0::bigint,
  'success leaves no stored counter');
select is(pg_temp.try_pin(false), 'applied', 'first failure is recorded');
select is((select failed_count from public.login_attempts where phone = 'pin-login-fixture'), 1,
  'a new counter starts at one');
select is(public.apply_pin_login_attempt('pin-unknown-fixture', false, null, null), 'applied', 'unknown phone failures are recorded');
select is(public.apply_pin_login_attempt('pin-unknown-fixture', true, null, null), 'stale', 'unknown phone cannot authenticate');
select is(public.reset_pin_and_clear_attempts('a1400000-0000-4000-8000-000000000001', 'pin-unknown-fixture', 'invalid'),
  false, 'reset is bound to the registered account and phone');

update public.login_attempts set failed_count = 4 where phone = 'pin-login-fixture';
select is(pg_temp.try_pin(false), 'applied', 'fifth failure starts the lock');
select is(pg_temp.try_pin(true), 'locked', 'a current lock denies a valid result');
select is(pg_temp.try_pin(false), 'locked', 'a current lock denies further writes');
select ok((select failed_count = 5 and locked_until > updated_at + interval '14 minutes 59 seconds'
  from public.login_attempts where phone = 'pin-login-fixture'), 'the fifth failure sets a fifteen-minute lock');

update public.login_attempts set locked_until = clock_timestamp() - interval '1 second' where phone = 'pin-login-fixture';
select is(pg_temp.try_pin(true), 'applied', 'a valid PIN clears an expired lock');
select is((select count(*) from public.login_attempts where phone = 'pin-login-fixture'), 0::bigint,
  'existing counter is deleted after success');
select is(pg_temp.try_pin(false), 'applied', 'seed a prior failure for the reset rollback test');
reset role;

create function pg_temp.fail_pin_attempt_delete()
returns trigger language plpgsql as $$
begin
  raise exception 'synthetic attempt delete failure';
end;
$$;
create trigger fail_pin_attempt_delete before delete on public.login_attempts
for each row when (old.phone = 'pin-login-fixture') execute function pg_temp.fail_pin_attempt_delete();

set local role service_role;
select throws_ok($$select pg_temp.reset_pin()$$, 'P0001', 'synthetic attempt delete failure',
  'reset reports a failure to clear attempts');
select ok((select pin_revision = 0 and pin_hash = 'old-hash' from public.profiles where phone = 'pin-login-fixture'),
  'failed clear rolls back the PIN and revision');
select is((select failed_count from public.login_attempts where phone = 'pin-login-fixture'), 1,
  'failed clear preserves the attempt count');
reset role;
drop trigger fail_pin_attempt_delete on public.login_attempts;

set local role service_role;
select is(pg_temp.reset_pin(), true, 'reset can retry after storage recovers');
select ok((select pin_revision = 1 and pin_hash = 'new-hash' from public.profiles where phone = 'pin-login-fixture'),
  'successful reset advances PIN and revision together');
select is((select count(*) from public.login_attempts where phone = 'pin-login-fixture'), 0::bigint,
  'successful reset clears prior attempt state');
select is(pg_temp.try_pin(false, 1), 'applied', 'new credential failures count after reset');
select is(pg_temp.try_pin(true), 'stale', 'old match cannot clear attempts after reset');
select is(pg_temp.try_pin(false), 'stale', 'old mismatch cannot consume the new PIN allowance');
select is((select failed_count from public.login_attempts where phone = 'pin-login-fixture'), 1,
  'new credential attempt count remains intact');
reset role;

select * from finish();
rollback;
