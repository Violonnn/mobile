begin;

create table public.pin_recovery_attempts (
  phone text primary key,
  window_started_at timestamptz not null,
  attempts integer not null check (attempts between 1 and 5)
);
create table public.pin_recovery_grants (
  session_id uuid primary key,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  pin_revision integer not null,
  expires_at timestamptz not null
);
alter table public.pin_recovery_attempts enable row level security;
alter table public.pin_recovery_grants enable row level security;
revoke all on public.pin_recovery_attempts, public.pin_recovery_grants from public, anon, authenticated;

create function public.record_pin_recovery_attempt(p_phone text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  recorded integer;
  current_time_at timestamptz := clock_timestamp();
begin
  insert into public.pin_recovery_attempts as attempt(phone, window_started_at, attempts)
    values (p_phone, current_time_at, 1)
  on conflict (phone) do update set
    window_started_at = case when attempt.window_started_at <= current_time_at - interval '15 minutes'
      then current_time_at else attempt.window_started_at end,
    attempts = case when attempt.window_started_at <= current_time_at - interval '15 minutes'
      then 1 else attempt.attempts + 1 end
  where attempt.attempts < 5 or attempt.window_started_at <= current_time_at - interval '15 minutes'
  returning attempts into recorded;
  return recorded is not null;
end;
$$;

create function public.issue_pin_recovery_grant(p_user_id uuid, p_phone text, p_session_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  insert into public.pin_recovery_grants(session_id, profile_id, pin_revision, expires_at)
  select session.id, profile.id, profile.pin_revision, clock_timestamp() + interval '5 minutes'
  from public.profiles profile join auth.sessions session on session.user_id = profile.id
  where profile.id = p_user_id and profile.phone = p_phone and session.id = p_session_id
    and (session.not_after is null or session.not_after > clock_timestamp())
  on conflict (session_id) do nothing;
  return found;
end;
$$;

alter table public.profiles add column pin_recovered_at timestamptz;

create function public.complete_pin_recovery(p_user_id uuid, p_phone text, p_session_id uuid, p_pin_hash text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  current_revision integer;
begin
  -- Match the PIN login transaction's lock order and check expiry after waiting.
  select profile.pin_revision into current_revision from public.profiles profile
    where profile.id = p_user_id and profile.phone = p_phone for no key update;
  if not found then return false; end if;
  perform 1 from auth.sessions session where session.id = p_session_id and session.user_id = p_user_id
    and (session.not_after is null or session.not_after > clock_timestamp()) for update;
  if not found then return false; end if;
  delete from public.pin_recovery_grants grant_row
  where grant_row.profile_id = p_user_id and grant_row.session_id = p_session_id
    and grant_row.pin_revision = current_revision and grant_row.expires_at > clock_timestamp();
  if not found then return false; end if;
  update public.profiles set pin_recovered_at = clock_timestamp()
    where id = p_user_id;
  perform public.reset_pin_and_clear_attempts(p_user_id, p_phone, p_pin_hash);
  delete from auth.sessions where user_id = p_user_id;
  delete from public.pin_recovery_grants where profile_id = p_user_id;
  return true;
end;
$$;

-- Access JWTs can outlive deleted refresh sessions. Check the backing row for
-- Auth sessions and keep recovery sessions out of protected app roles.
create or replace function public.has_active_profile()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.app_profiles profile
    left join public.profiles credentials on credentials.id = profile.id
    where profile.id = auth.uid() and profile.status = 'active'
      and not exists (select 1 from public.pin_recovery_grants grant_row
        where grant_row.profile_id = profile.id and grant_row.session_id::text = auth.jwt()->>'session_id')
      and (auth.role() = 'service_role'
        or (auth.jwt()->>'session_id' is null and credentials.pin_recovered_at is null)
        or exists (
        select 1 from auth.sessions session where session.user_id = profile.id
          and session.id::text = auth.jwt()->>'session_id'
          and (session.not_after is null or session.not_after > now())
      ))
  );
$$;

revoke all on function public.record_pin_recovery_attempt(text),
  public.issue_pin_recovery_grant(uuid,text,uuid), public.complete_pin_recovery(uuid,text,uuid,text)
  from public, anon, authenticated;
grant execute on function public.record_pin_recovery_attempt(text),
  public.issue_pin_recovery_grant(uuid,text,uuid), public.complete_pin_recovery(uuid,text,uuid,text)
  to service_role;
revoke execute on function public.reset_pin_and_clear_attempts(uuid,text,text) from service_role;

commit;
