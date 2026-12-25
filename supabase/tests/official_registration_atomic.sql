begin;
select no_plan();
select ok(not has_function_privilege('authenticated','public.advance_official_registration(text,uuid,jsonb,boolean)','execute')
  and not has_function_privilege('anon','public.advance_official_registration(text,uuid,jsonb,boolean)','execute'),
  'clients cannot finalize invitations directly');
select ok(not has_table_privilege('authenticated','public.official_registration_attempts','select'),
  'attempt binding is private');
select ok(to_regprocedure('public.complete_official_registration()') is null, 'legacy completion removed');
insert into public.invites(id,token_hash,role,invited_email,invited_phone) values
  ('a9000000-0000-4000-8000-000000000001',repeat('a',64),'officer','atomic@example.test','+639170000098');
insert into public.official_sms_challenges(id,invite_id,phone,otp_hash,verified_at,expires_at) values
  ('a9000000-0000-4000-8000-000000000002','a9000000-0000-4000-8000-000000000001',
   '+639170000098',repeat('b',64),now(),now()+interval '10 minutes');
create function pg_temp.advance(finish boolean) returns jsonb language sql as $$
  select public.advance_official_registration(repeat('a',64),'a9000000-0000-4000-8000-000000000002',
    '{"first":"Synthetic","last":"Officer","middle":""}',finish);
$$;
select ok(pg_temp.advance(false) ? 'binding', 'reserve before external Auth');
select is(pg_temp.advance(false)->>'binding', (select binding::text from public.official_registration_attempts
  where proof='a9000000-0000-4000-8000-000000000002'), 'reserve retry is stable');
insert into auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data)
values ('a9000000-0000-4000-8000-000000000003','authenticated','authenticated','atomic@example.test',now(),'{}','{}');
select throws_ok($$select pg_temp.advance(true)$$,'42501',null,'never adopt an email match');
update auth.users set raw_app_meta_data = jsonb_build_object('registration_binding',
  (select binding from public.official_registration_attempts where proof='a9000000-0000-4000-8000-000000000002'))
  where id='a9000000-0000-4000-8000-000000000003';
update public.invites set revoked_at = now() where token_hash=repeat('a',64);
select throws_ok($$select pg_temp.advance(true)$$,'42501',null,'revoked after Auth');
update public.invites set revoked_at = null where token_hash=repeat('a',64);
update public.official_sms_challenges set expires_at = now() - interval '1 second'
  where id='a9000000-0000-4000-8000-000000000002';
select throws_ok($$select pg_temp.advance(true)$$,'P0001',null,'expired proof denied');
update public.official_sms_challenges set expires_at = now()+interval '10 minutes',
  id='a9000000-0000-4000-8000-000000000004' where id='a9000000-0000-4000-8000-000000000002';
select throws_ok($$select pg_temp.advance(true)$$,'P0001',null,'replaced proof denied');
update public.official_sms_challenges set id='a9000000-0000-4000-8000-000000000002'
  where id='a9000000-0000-4000-8000-000000000004';
create function pg_temp.interrupt() returns trigger language plpgsql as $$
begin raise exception 'interrupted consumption'; end;
$$;
create trigger test_interruption before update on public.invites for each row execute function pg_temp.interrupt();
select throws_ok($$select pg_temp.advance(true)$$,'P0001','interrupted consumption','rollback injected after profile insert');
drop trigger test_interruption on public.invites;
select ok(not exists(select 1 from public.app_profiles where id='a9000000-0000-4000-8000-000000000003')
  and exists(select 1 from public.invites where token_hash=repeat('a',64) and used_at is null),
  'no partial privilege or consumption');
select ok((pg_temp.advance(false)->>'success')::boolean,'recover lost Auth reply');
select ok((pg_temp.advance(true)->>'success')::boolean,'replay lost commit reply');
select ok(exists(select 1 from public.invites i join public.app_profiles p on p.id=i.used_by
  where i.token_hash=repeat('a',64) and p.status='active' and p.role=i.role and i.used_at is not null)
  and not exists(select 1 from public.official_sms_challenges where id='a9000000-0000-4000-8000-000000000002'),
  'matching activation with proof consumed');
select * from finish();
rollback;
