alter table public.profiles add column pin_revision integer not null default 0;

create function public.apply_pin_login_attempt(
  p_phone text, p_pin_matches boolean, p_profile_id uuid, p_pin_revision integer
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  applied boolean;
  current_profile_id uuid;
  current_pin_revision integer;
begin
  -- Reset takes the same profile lock before touching the phone's attempt row.
  select id, pin_revision into current_profile_id, current_pin_revision
  from public.profiles where phone = p_phone for no key update;

  if p_pin_matches is null
    or current_profile_id is distinct from p_profile_id
    or current_pin_revision is distinct from p_pin_revision
    or (p_pin_matches and current_profile_id is null) then
    return 'stale';
  end if;

  -- The conflicting row is locked before evaluating the expiry and updating the count.
  insert into public.login_attempts as attempts (phone, failed_count)
  values (p_phone, case when p_pin_matches then 0 else 1 end)
  on conflict (phone) do update set
    failed_count = case when p_pin_matches then 0 else least(attempts.failed_count, 4) + 1 end,
    locked_until = case when not p_pin_matches and attempts.failed_count >= 4
      then clock_timestamp() + interval '15 minutes' end,
    updated_at = clock_timestamp()
  where attempts.locked_until is null or attempts.locked_until <= clock_timestamp()
  returning true into applied;

  if applied is not true then
    return 'locked';
  end if;

  if p_pin_matches then
    delete from public.login_attempts where phone = p_phone;
  end if;

  return 'applied';
end;
$$;

create function public.reset_pin_and_clear_attempts(p_user_id uuid, p_phone text, p_pin_hash text)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  update public.profiles
  set pin_hash = p_pin_hash, pin_revision = pin_revision + 1
  where id = p_user_id and phone = p_phone;
  if not found then
    return false;
  end if;

  delete from public.login_attempts where phone = p_phone;
  return true;
end;
$$;

revoke all on function public.apply_pin_login_attempt(text, boolean, uuid, integer) from public, anon, authenticated;
grant execute on function public.apply_pin_login_attempt(text, boolean, uuid, integer) to service_role;
revoke all on function public.reset_pin_and_clear_attempts(uuid, text, text) from public, anon, authenticated;
grant execute on function public.reset_pin_and_clear_attempts(uuid, text, text) to service_role;
