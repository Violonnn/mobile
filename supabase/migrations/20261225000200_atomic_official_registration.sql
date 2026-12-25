-- A verified challenge is an unguessable attempt handle returned only after OTP.
-- A distinct server nonce binds an external Auth side effect across crashes.
create table public.official_registration_attempts (
  proof uuid primary key,
  invite_id uuid not null references public.invites(id) on delete cascade,
  binding uuid unique not null default gen_random_uuid(),
  email text not null, phone text not null, office uuid, role public.app_role not null,
  names jsonb not null, completed_by uuid unique, completed_at timestamptz,
  check ((completed_by is null) = (completed_at is null))
);
alter table public.official_registration_attempts enable row level security;
revoke all on table public.official_registration_attempts from public, anon, authenticated, service_role;

create function public.advance_official_registration(
  p_token_hash text, p_proof uuid, p_names jsonb, p_finish boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  i public.invites;
  c public.official_sms_challenges;
  a public.official_registration_attempts;
  u auth.users;
  conflicts jsonb;
  email_key text;
  phone_key text;
  result jsonb;
begin
  select * into strict i from public.invites where token_hash = p_token_hash for update;
  email_key := lower(trim(i.invited_email));
  phone_key := public.normalize_ph_mobile(i.invited_phone);
  if p_proof is null or i.revoked_at is not null or i.reserved_at is not null
    or i.role not in ('officer','mayor') or (i.role = 'mayor' and i.barangay_id is not null)
    or nullif(email_key,'') is null or nullif(phone_key,'') is null then
    raise exception 'Invalid invitation' using errcode = '42501';
  end if;
  select * into a from public.official_registration_attempts where proof = p_proof for update;
  if found and (a.invite_id <> i.id or a.names is distinct from p_names or a.role <> i.role
    or a.office is distinct from i.barangay_id or a.email <> email_key or a.phone <> phone_key) then
    raise exception 'Attempt mismatch' using errcode = '42501';
  end if;
  result := jsonb_build_object('success', true, 'email', email_key, 'role', i.role,
    'barangay_id', i.barangay_id, 'barangay_name', (select name from public.barangays where id = i.barangay_id));
  if a.completed_by is not null and i.used_by = a.completed_by and i.used_at is not null then
    return result;
  end if;
  if i.used_at is not null or i.used_by is not null then
    raise exception 'Invite consumed' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('invite_email:' || email_key, 0));
  perform pg_advisory_xact_lock(hashtextextended('invite_phone:' || phone_key, 0));
  select * into c from public.official_sms_challenges where invite_id = i.id
    order by created_at desc, id desc limit 1 for update;
  if c.id is distinct from p_proof or c.phone is distinct from phone_key or c.verified_at is null
    or c.verified_at > clock_timestamp() or c.verified_at >= c.expires_at or c.failed_attempts >= 5
    or c.expires_at <= clock_timestamp() or i.expires_at <= clock_timestamp() then
    raise exception 'Verification required' using errcode = 'P0001';
  end if;
  conflicts := public.check_official_invite_identities(email_key, phone_key, i.id);
  if conflicts is null or (conflicts->>'email_active_invite')::boolean is not false
     or (conflicts->>'phone_active_invite')::boolean is not false
     or (conflicts->>'phone_active_official')::boolean is not false
     or (conflicts->>'email_has_active_official')::boolean is not false then
    raise exception 'Identity conflict' using errcode = '42501';
  end if;
  if a.proof is null then
    if p_finish or (conflicts->>'email_in_auth')::boolean is not false then
      raise exception 'Unbound identity' using errcode = '42501';
    end if;
    insert into public.official_registration_attempts(proof,invite_id,email,phone,office,role,names)
      values(p_proof,i.id,email_key,phone_key,i.barangay_id,i.role,p_names) returning * into a;
  end if;
  if not (conflicts->>'email_in_auth')::boolean and not p_finish then
    return jsonb_build_object('binding', a.binding, 'email', email_key);
  end if;
  select * into strict u from auth.users where lower(trim(email)) = email_key for update;
  if u.raw_app_meta_data->>'registration_binding' is distinct from a.binding::text
     or u.email_confirmed_at is null or u.deleted_at is not null or u.banned_until > clock_timestamp()
     or exists(select 1 from public.app_profiles where id = u.id) then
    raise exception 'Unverified Auth identity' using errcode = '42501';
  end if;
  insert into public.app_profiles(id,role,first_name,last_name,middle_name,email,phone_number,
    barangay_id,status,phone_verified_at)
    values(u.id,i.role,p_names->>'first',p_names->>'last',nullif(p_names->>'middle',''),
      email_key,phone_key,i.barangay_id,'active',c.verified_at);
  update public.invites set used_at = clock_timestamp(), used_by = u.id
    where id = i.id and used_at is null and revoked_at is null and expires_at > clock_timestamp();
  if not found then raise exception 'Invitation expired'; end if;
  delete from public.official_sms_challenges where id = p_proof and expires_at > clock_timestamp();
  if not found then raise exception 'Proof expired'; end if;
  delete from public.official_sms_challenges where invite_id = i.id;
  delete from public.official_sms_otp_sends where invite_id = i.id;
  update public.official_registration_attempts set completed_by = u.id, completed_at = clock_timestamp()
    where proof = p_proof;
  return result;
end;
$$;
revoke all on function public.advance_official_registration(text,uuid,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.advance_official_registration(text,uuid,jsonb,boolean) to service_role;
