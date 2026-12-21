begin;

-- Attachment rows are created with submitted reports by trusted intake. Before
-- then, the client stages objects in its own folder and keeps metadata locally.
drop policy if exists "Reporters manage own report media" on public.report_media;
revoke insert, update, delete on public.report_media from public, anon, authenticated;

create function public.is_submitted_report_evidence(p_path text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_path is null or not coalesce(split_part(p_path, '/', 1) = auth.uid()::text
      or public.can_read_report_media_path(p_path), false) then
    return true;
  end if;
  -- Serialize against the transaction that turns staged objects into evidence.
  perform pg_advisory_xact_lock(hashtextextended(p_path, 210001));
  return exists (
    select 1 from public.report_media media
    where media.storage_path = p_path
      or media.display_storage_path = p_path
      or media.thumbnail_storage_path = p_path
  );
end;
$$;
revoke all on function public.is_submitted_report_evidence(text) from public, anon, authenticated;
grant execute on function public.is_submitted_report_evidence(text) to authenticated;

create function public.lock_report_evidence_paths()
returns trigger language plpgsql set search_path = '' as $$
declare evidence_path text;
begin
  for evidence_path in select distinct path from unnest(array[new.storage_path,
    new.display_storage_path, new.thumbnail_storage_path]) as paths(path)
    where path is not null order by path loop
    perform pg_advisory_xact_lock(hashtextextended(evidence_path, 210001));
  end loop;
  return new;
end;
$$;
revoke all on function public.lock_report_evidence_paths() from public, anon, authenticated;
create trigger lock_report_evidence_paths before insert or update of storage_path, display_storage_path, thumbnail_storage_path
  on public.report_media for each row execute function public.lock_report_evidence_paths();

-- Apply the boundary in addition to the existing owner and office policies.
-- Both sides of UPDATE are checked so renames cannot replace referenced bytes.
create policy "Keep submitted evidence on insert" on storage.objects
  as restrictive for insert to authenticated
  with check (bucket_id <> 'report-media' or not public.is_submitted_report_evidence(name));
create policy "Keep submitted evidence on update" on storage.objects
  as restrictive for update to authenticated
  using (bucket_id <> 'report-media' or not public.is_submitted_report_evidence(name))
  with check (bucket_id <> 'report-media' or not public.is_submitted_report_evidence(name));
create policy "Keep submitted evidence on delete" on storage.objects
  as restrictive for delete to authenticated
  using (bucket_id <> 'report-media' or not public.is_submitted_report_evidence(name));

create table public.resident_report_change_requests (
  id uuid primary key,
  report_id uuid not null references public.reports(id),
  resident_id uuid not null references public.app_profiles(id),
  kind text not null check (kind in ('correction', 'withdrawal')),
  reason text not null check (length(btrim(reason)) between 1 and 1000),
  created_at timestamptz not null default now()
);
alter table public.resident_report_change_requests enable row level security;
revoke all on public.resident_report_change_requests from public, anon, authenticated;

create function public.request_resident_report_change(
  p_request_id uuid, p_report_id uuid, p_kind text, p_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  requester uuid := auth.uid();
  reason_text text := btrim(p_reason);
  accepted_id uuid;
begin
  if not public.is_current_user_report_owner(p_report_id) or not exists (
    select 1 from public.app_profiles profile where profile.id = requester and profile.role = 'resident'
  ) then
    raise exception 'Report unavailable.' using errcode = '42501';
  end if;
  if p_request_id is null or p_kind is null or p_kind not in ('correction', 'withdrawal')
      or reason_text is null or length(reason_text) not between 1 and 1000 then
    raise exception 'A request type and a reason up to 1000 characters are required.' using errcode = '22023';
  end if;

  insert into public.resident_report_change_requests(id, report_id, resident_id, kind, reason)
    values (p_request_id, p_report_id, requester, p_kind, reason_text)
    on conflict (id) do nothing returning id into accepted_id;
  if accepted_id is not null then return accepted_id; end if;
  if exists (
    select 1 from public.resident_report_change_requests request
    where request.id = p_request_id and request.report_id = p_report_id
      and request.resident_id = requester and request.kind = p_kind and request.reason = reason_text
  ) then
    return p_request_id;
  end if;
  raise exception 'Request ID is already in use.' using errcode = '23505';
end;
$$;
revoke all on function public.request_resident_report_change(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.request_resident_report_change(uuid,uuid,text,text) to authenticated;

create function public.list_resident_report_change_requests(p_report_id uuid)
returns table(id uuid, kind text, reason text, created_at timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_officer() or not public.can_read_report_id(p_report_id) then
    raise exception 'Report unavailable.' using errcode = '42501';
  end if;
  return query select request.id, request.kind, request.reason, request.created_at
    from public.resident_report_change_requests request where request.report_id = p_report_id
    order by request.created_at desc, request.id desc limit 20;
end;
$$;
revoke all on function public.list_resident_report_change_requests(uuid) from public, anon, authenticated;
grant execute on function public.list_resident_report_change_requests(uuid) to authenticated;

commit;
