begin;

create function public.report_photo_review_version(p_media_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select encode(extensions.digest(jsonb_build_array(
    proof.display_safe_path, proof.thumbnail_safe_path,
    original.id, original.version, original.updated_at,
    display.id, display.version, display.updated_at,
    thumbnail.id, thumbnail.version, thumbnail.updated_at,
    safe_display.version, safe_thumbnail.version)::text, 'sha256'), 'hex')
  from public.report_public_photo_derivatives proof
  join storage.objects original on original.bucket_id = 'report-media' and original.name = proof.source_storage_path
  join storage.objects display on display.bucket_id = 'report-media' and display.name = proof.display_source_path
  join storage.objects thumbnail on thumbnail.bucket_id = 'report-media' and thumbnail.name = proof.thumbnail_source_path
  join storage.objects safe_display on safe_display.bucket_id = 'report-media' and safe_display.name = proof.display_safe_path
  join storage.objects safe_thumbnail on safe_thumbnail.bucket_id = 'report-media' and safe_thumbnail.name = proof.thumbnail_safe_path
  where proof.media_id = p_media_id and public.is_verified_public_report_photo(proof.report_id, p_media_id);
$$;

create function public.require_report_photo_review_version(p_media_id uuid, p_version text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.report_media where id = p_media_id for update;
  perform 1 from storage.objects object join public.report_public_photo_derivatives proof
    on proof.media_id = p_media_id and object.name in (proof.source_storage_path, proof.display_source_path,
      proof.thumbnail_source_path, proof.display_safe_path, proof.thumbnail_safe_path)
    where object.bucket_id = 'report-media' order by object.name for share of object;
  if p_version is null or public.report_photo_review_version(p_media_id) is distinct from p_version then
    raise exception 'A selected photo changed or has no reviewed version. Reload the preview and review it again.'
      using errcode = '22023';
  end if;
end;
$$;
revoke all on function public.report_photo_review_version(uuid),
  public.require_report_photo_review_version(uuid,text) from public, anon, authenticated, service_role;



create or replace function public.get_report_publication_review(p_report_id uuid)
returns table(report_id uuid, incident_case_id uuid, source_title text, source_description text,
  reporter_name text, reporter_avatar_path text,
  source_latitude double precision, source_longitude double precision,
  show_reporter_name boolean, show_reporter_avatar boolean, allow_exact_location boolean,
  is_published boolean, public_title text, public_description text,
  reporter_name_approved boolean, reporter_avatar_approved boolean, exact_location_approved boolean,
  is_sensitive boolean, can_publish boolean, media jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare source_report public.reports; incident public.incident_cases; caller_can_publish boolean := false;
begin
  select * into source_report from public.reports where id = p_report_id;
  if not found then return; end if;
  if source_report.incident_case_id is null then
    if source_report.review_outcome <> 'pending' or source_report.jurisdiction_status <> 'in_coverage'
      or source_report.review_claimed_by is distinct from auth.uid() then return; end if;
    perform public.require_report_reviewer(source_report);
    caller_can_publish := true;
  else
    select * into incident from public.incident_cases where id = source_report.incident_case_id;
    if not found then return; end if;
    perform public.require_incident_lead(incident);
    caller_can_publish := incident.state = 'active' and incident.withdrawn_at is null
      and not incident.is_sensitive and incident.verification in ('pending','confirmed')
      and public.is_incident_lead(incident);
  end if;

  return query select source_report.id, source_report.incident_case_id, source_report.title, source_report.description,
    nullif(concat_ws(' ', profile.first_name, nullif(profile.middle_name, ''), profile.last_name), ''),
    profile.avatar_path,
    extensions.st_y(source_report.location::extensions.geometry),
    extensions.st_x(source_report.location::extensions.geometry),
    coalesce(preference.show_reporter_name, false), coalesce(preference.show_reporter_avatar, false),
    coalesce(preference.allow_exact_location, false), coalesce(post.is_published, false),
    post.public_title, post.public_description, coalesce(post.reporter_name_approved, false),
    coalesce(post.reporter_avatar_approved, false), coalesce(post.exact_location_approved, false),
    coalesce(incident.is_sensitive, false), caller_can_publish,
    coalesce(media_rows.media, '[]'::jsonb)
  from (select 1) singleton
  left join public.app_profiles profile on profile.id = source_report.reporter_id
  left join public.report_publication_preferences preference on preference.report_id = source_report.id
  left join public.report_public_posts post on post.report_id = source_report.id
  left join lateral (
    select jsonb_agg(jsonb_build_object(
      'mediaId', media.id, 'type', media.type, 'isPublicApproved', media.public_approved_at is not null,
      'reviewVersion', public.report_photo_review_version(media.id),
      'safeCopyVerified', public.is_verified_public_report_photo(source_report.id, media.id),
      'safeDisplayPath', case when public.is_verified_public_report_photo(source_report.id, media.id)
        then proof.display_safe_path end,
      'safeThumbnailPath', case when public.is_verified_public_report_photo(source_report.id, media.id)
        then proof.thumbnail_safe_path end
    ) order by media.position, media.id) as media
    from public.report_media media
    left join public.report_public_photo_derivatives proof on proof.report_id = source_report.id and proof.media_id = media.id
    where media.report_id = source_report.id
  ) media_rows on true;
end;
$$;

drop function public.review_report_with_publication(uuid,uuid,text,text,text,uuid,text,text,boolean,boolean,boolean,boolean,uuid[],boolean,boolean,text);
drop function public.set_report_media_public(uuid,boolean,text);



create function public.set_report_media_public(
  p_media_id uuid,
  p_make_public boolean,
  p_reason text default null,
  p_review_version text default null
)
returns public.report_media
language plpgsql
security definer
set search_path = ''
as $$
declare
  media public.report_media;
  source_report public.reports;
  incident public.incident_cases;
  case_id uuid;
  report_id uuid;
begin
  if not public.has_active_profile() or not public.is_officer() then
    raise exception 'An active official must review report photos.' using errcode = '42501';
  end if;

  select report_row.id, report_row.incident_case_id
    into report_id, case_id
    from public.report_media media_row
    join public.reports report_row on report_row.id = media_row.report_id
    where media_row.id = p_media_id;
  if case_id is null then
    raise exception 'Media must belong to an incident.' using errcode = 'P0002';
  end if;

  -- Keep case locks ahead of report and media locks to match publication flows.
  select * into incident from public.incident_cases where id = case_id for update;
  if not found then raise exception 'Incident not found.' using errcode = 'P0002'; end if;
  select report_row.* into source_report from public.reports report_row
    where report_row.id = report_id for update;
  if not found or source_report.incident_case_id is distinct from case_id then
    raise exception 'Photo attachment changed during publication.' using errcode = '40001';
  end if;
  perform public.require_incident_lead(incident);
  select * into media from public.report_media where id = p_media_id for update;
  if not found or media.report_id is distinct from report_id then
    raise exception 'Photo attachment changed during publication.' using errcode = '40001';
  end if;
  if p_make_public is null or media.type <> 'photo' then
    raise exception 'Only photos can be published.' using errcode = '22023';
  end if;
  if p_make_public and (
    incident.verification <> 'confirmed'
    or incident.withdrawn_at is not null
    or incident.is_sensitive
    or not public.is_verified_public_report_photo(source_report.id, media.id)
  ) then
    raise exception 'Photo publication requires a confirmed non-sensitive incident and verified safe copies.' using errcode = '22023';
  end if;

  if p_make_public then
    perform public.require_report_photo_review_version(media.id, p_review_version);
  end if;
  return public.set_report_media_public_unchecked(p_media_id, p_make_public, p_reason);
end;
$$;

create function public.review_report_with_publication(
  p_operation_id uuid, p_report_id uuid, p_decision text, p_reason_code text default null,
  p_note text default null, p_link_incident_case_id uuid default null,
  p_public_title text default null, p_public_description text default null,
  p_publish boolean default false, p_approve_reporter_name boolean default false,
  p_approve_reporter_avatar boolean default false, p_approve_exact_location boolean default false,
  p_photo_media_ids uuid[] default '{}'::uuid[], p_publication_acknowledged boolean default false,
  p_mark_incident_sensitive boolean default false, p_sensitivity_reason text default null,
  p_photo_versions jsonb default '{}'::jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor_id uuid := auth.uid(); request_hash text; operation public.report_publication_operations;
  report public.reports; incident public.incident_cases; photo_id uuid; operation_result jsonb;
  sensitivity_reason text;
  publication_status text := 'private'; published boolean := false;
begin
  if actor_id is null or not public.has_active_profile() or not public.is_officer() then
    raise exception 'An active official must review this report.' using errcode = '42501';
  end if;
  if p_operation_id is null or p_report_id is null then
    raise exception 'A durable operation id and report id are required.' using errcode = '22023';
  end if;
  if coalesce(cardinality(p_photo_media_ids), 0) > 0 and not coalesce(p_publish, false) then
    raise exception 'Select report photos only when publishing the screened post.' using errcode = '22023';
  end if;
  if coalesce(cardinality(p_photo_media_ids), 0) <> (
    select count(distinct item)::integer from unnest(coalesce(p_photo_media_ids, '{}'::uuid[])) item
  ) then raise exception 'Duplicate photo selection.' using errcode = '22023'; end if;
  if exists (select 1 from unnest(coalesce(p_photo_media_ids, '{}'::uuid[])) as selection(id)
    where coalesce(p_photo_versions->>selection.id::text, '') !~ '^[0-9a-f]{64}$') then
    raise exception 'Reload and review each selected photo before publishing.' using errcode = '22023';
  end if;
  sensitivity_reason := public.report_flow_text(p_sensitivity_reason, coalesce(p_mark_incident_sensitive, false), 280);
  if coalesce(p_mark_incident_sensitive, false) and coalesce(p_publish, false) then
    raise exception 'Sensitive incidents remain private and cannot publish report photos.' using errcode = '22023';
  end if;
  if coalesce(p_publish, false) and not coalesce(p_publication_acknowledged, false) then
    raise exception 'Confirm that the public text and selected photos were screened.' using errcode = '22023';
  end if;

  request_hash := encode(extensions.digest((jsonb_build_object(
    'reportId', p_report_id, 'decision', p_decision, 'reasonCode', p_reason_code, 'note', p_note,
    'linkIncidentCaseId', p_link_incident_case_id, 'publicTitle', p_public_title,
    'publicDescription', p_public_description, 'publish', coalesce(p_publish, false),
    'approveName', coalesce(p_approve_reporter_name, false), 'approveAvatar', coalesce(p_approve_reporter_avatar, false),
    'approveExactLocation', coalesce(p_approve_exact_location, false),
    'publicationAcknowledged', coalesce(p_publication_acknowledged, false),
    'markSensitive', coalesce(p_mark_incident_sensitive, false), 'sensitivityReason', sensitivity_reason,
    'photoMediaIds', to_jsonb(coalesce(p_photo_media_ids, '{}'::uuid[])))
    || case when coalesce(cardinality(p_photo_media_ids), 0) > 0
      then jsonb_build_object('photoVersions', p_photo_versions) else '{}'::jsonb end)::text, 'sha256'), 'hex');
  insert into public.report_publication_operations(operation_id, actor_id, request_hash)
    values (p_operation_id, actor_id, request_hash) on conflict (operation_id) do nothing;
  select * into operation from public.report_publication_operations where operation_id = p_operation_id for update;
  if operation.actor_id is distinct from actor_id or operation.request_hash is distinct from request_hash then
    raise exception 'This operation id is already bound to a different request.' using errcode = '23505';
  end if;
  if operation.result is not null then
    select * into report from public.reports where id = (operation.result->>'reportId')::uuid;
    if not found or not public.can_read_report(report) then
      raise exception 'You no longer have access to this reviewed report.' using errcode = '42501';
    end if;
    foreach photo_id in array coalesce(p_photo_media_ids, '{}'::uuid[]) loop
      perform public.require_report_photo_review_version(photo_id, p_photo_versions->>photo_id::text);
    end loop;
    operation_result := jsonb_set(operation.result, '{publicAvailable}',
      to_jsonb(public.report_public_post_is_current(report.id)), true);
    operation_result := jsonb_set(operation_result, '{publicationStatus}',
      to_jsonb(case when public.report_public_post_is_current(report.id) then 'published'
        when exists (select 1 from public.incident_cases current_incident
          where current_incident.id = report.incident_case_id and current_incident.is_sensitive)
          then 'sensitive' else 'private' end), true);
    update public.report_publication_operations set result = operation_result where operation_id = p_operation_id;
    return operation_result;
  end if;

  -- For links, lock the target case before the report to match incident write order.
  if p_decision = 'link' then
    select * into incident from public.incident_cases where id = p_link_incident_case_id for update;
    if not found then raise exception 'Incident not found.' using errcode = 'P0002'; end if;
  end if;
  report := public.review_report(p_report_id, p_decision, p_reason_code, p_note, p_link_incident_case_id);
  if report.incident_case_id is not null then
    select * into incident from public.incident_cases where id = report.incident_case_id for update;
    if not found then raise exception 'Incident not found.' using errcode = 'P0002'; end if;
  end if;

  if incident.id is not null and coalesce(p_mark_incident_sensitive, false) then
    perform public.set_incident_sensitive(incident.id, true, sensitivity_reason);
    select * into incident from public.incident_cases where id = incident.id;
    publication_status := 'sensitive';
  elsif coalesce(p_publish, false) then
    if incident.id is null or incident.verification <> 'confirmed' or incident.withdrawn_at is not null then
      publication_status := 'awaiting_confirmation';
    elsif incident.is_sensitive then
      publication_status := 'sensitive';
    elsif not public.is_incident_lead(incident) then
      publication_status := 'awaiting_lead_review';
    else
      perform public.set_report_public_post(report.id, p_public_title, p_public_description, true,
        coalesce(p_approve_reporter_name, false), coalesce(p_approve_reporter_avatar, false),
        coalesce(p_approve_exact_location, false));
      foreach photo_id in array coalesce(p_photo_media_ids, '{}'::uuid[]) loop
        if not exists (select 1 from public.report_media media where media.id = photo_id and media.report_id = report.id) then
          raise exception 'A selected photo is no longer attached to this report.' using errcode = '22023';
        end if;
        perform public.set_report_media_public(photo_id, true, 'Approved with the screened report post.',
          p_photo_versions->>photo_id::text);
      end loop;
      publication_status := 'published';
      published := true;
    end if;
  elsif incident.id is not null and incident.verification = 'confirmed'
    and incident.withdrawn_at is null and not incident.is_sensitive
    and public.is_incident_lead(incident) and p_decision in ('verify','link') then
    raise exception 'Add screened public text or mark the incident sensitive.' using errcode = '22023';
  elsif p_decision = 'link' and not public.is_incident_lead(incident) then
    publication_status := 'awaiting_lead_review';
  end if;

  operation_result := jsonb_build_object('reportId', report.id, 'incidentCaseId', report.incident_case_id,
    'publicAvailable', published, 'publicationStatus', publication_status);
  update public.report_publication_operations set result = operation_result,
    completed_at = now() where operation_id = p_operation_id;
  return operation_result;
end;
$$;

create or replace function public.record_incident_finding_with_publication(
  p_operation_id uuid, p_incident_case_id uuid, p_finding text, p_note text,
  p_public_correction text default null, p_report_publications jsonb default '[]'::jsonb,
  p_mark_incident_sensitive boolean default false, p_sensitivity_reason text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor_id uuid := auth.uid(); request_hash text; operation public.report_publication_operations;
  incident public.incident_cases; report public.reports; item jsonb; selected_report_id uuid;
  photo_id uuid; photo_text text; photo_ids uuid[]; operation_result jsonb; published_ids uuid[] := '{}'::uuid[];
  publication_status text := 'private'; sensitivity_reason text;
begin
  if actor_id is null or not public.has_active_profile() or not public.is_officer() then
    raise exception 'An active official must record a finding.' using errcode = '42501';
  end if;
  if p_operation_id is null or p_incident_case_id is null
    or p_report_publications is null or jsonb_typeof(p_report_publications) <> 'array' then
    raise exception 'A durable operation id and valid report publication list are required.' using errcode = '22023';
  end if;
  for item in select value from jsonb_array_elements(p_report_publications) loop
    if jsonb_typeof(item) <> 'object'
      or item - array['reportId','publicTitle','publicDescription','publish','photoMediaIds',
        'approveReporterName','approveReporterAvatar','approveExactLocation','publicationAcknowledged','photoVersions'] <> '{}'::jsonb
      or nullif(item->>'reportId','') is null
      or (item->>'publish') is not null and jsonb_typeof(item->'publish') <> 'boolean'
      or (item->>'approveReporterName') is not null and jsonb_typeof(item->'approveReporterName') <> 'boolean'
      or (item->>'approveReporterAvatar') is not null and jsonb_typeof(item->'approveReporterAvatar') <> 'boolean'
      or (item->>'approveExactLocation') is not null and jsonb_typeof(item->'approveExactLocation') <> 'boolean'
      or coalesce((item->>'publish')::boolean, false)
        and not coalesce((item->>'publicationAcknowledged')::boolean, false)
      or (item->'photoMediaIds' is not null and jsonb_typeof(item->'photoMediaIds') <> 'array')
      or not coalesce((item->>'publish')::boolean, false)
        and jsonb_array_length(coalesce(item->'photoMediaIds', '[]'::jsonb)) > 0 then
      raise exception 'Invalid screened report publication entry.' using errcode = '22023';
    end if;
    for photo_text in select value from jsonb_array_elements_text(coalesce(item->'photoMediaIds', '[]'::jsonb)) loop
      if photo_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
        raise exception 'Invalid selected photo id.' using errcode = '22023';
      end if;
      if coalesce(item->'photoVersions'->>photo_text, '') !~ '^[0-9a-f]{64}$' then
        raise exception 'Reload and review each selected photo before publishing.' using errcode = '22023';
      end if;
    end loop;
  end loop;
  if (select count(*) from jsonb_array_elements(p_report_publications)) <>
    (select count(distinct value->>'reportId') from jsonb_array_elements(p_report_publications)) then
    raise exception 'A report can appear only once in the publication list.' using errcode = '22023';
  end if;
  sensitivity_reason := public.report_flow_text(p_sensitivity_reason,
    coalesce(p_mark_incident_sensitive, false), 280);
  if coalesce(p_mark_incident_sensitive, false) and p_finding <> 'confirmed' then
    raise exception 'Only a confirmed field finding can be marked sensitive.' using errcode = '22023';
  end if;
  if coalesce(p_mark_incident_sensitive, false) and exists (
    select 1 from jsonb_array_elements(p_report_publications) entry
      where coalesce((entry.value->>'publish')::boolean, false)) then
    raise exception 'Sensitive incidents cannot publish report posts or photos.' using errcode = '22023';
  end if;
  request_hash := encode(extensions.digest(jsonb_build_object(
    'incidentCaseId', p_incident_case_id, 'finding', p_finding, 'note', p_note,
    'publicCorrection', p_public_correction, 'reportPublications', p_report_publications,
    'markSensitive', coalesce(p_mark_incident_sensitive, false), 'sensitivityReason', sensitivity_reason)::text, 'sha256'), 'hex');
  insert into public.report_publication_operations(operation_id, actor_id, request_hash)
    values (p_operation_id, actor_id, request_hash) on conflict (operation_id) do nothing;
  select * into operation from public.report_publication_operations where operation_id = p_operation_id for update;
  if operation.actor_id is distinct from actor_id or operation.request_hash is distinct from request_hash then
    raise exception 'This operation id is already bound to a different request.' using errcode = '23505';
  end if;
  if operation.result is not null then
    select * into incident from public.incident_cases
      where id = (operation.result->>'incidentCaseId')::uuid;
    if not found or not public.can_read_incident_case(incident) or not public.is_incident_lead(incident) then
      raise exception 'You no longer have access to this incident finding.' using errcode = '42501';
    end if;
    for item in select value from jsonb_array_elements(p_report_publications) loop
      for photo_text in select value from jsonb_array_elements_text(coalesce(item->'photoMediaIds', '[]'::jsonb)) loop
        perform public.require_report_photo_review_version(photo_text::uuid, item->'photoVersions'->>photo_text);
      end loop;
    end loop;
    for selected_report_id in select linked_report.id from public.reports linked_report
      where linked_report.incident_case_id = incident.id
        and public.report_public_post_is_current(linked_report.id) order by linked_report.id loop
      published_ids := array_append(published_ids, selected_report_id);
    end loop;
    operation_result := jsonb_set(operation.result, '{publishedReportIds}', to_jsonb(published_ids), true);
    operation_result := jsonb_set(operation_result, '{publicAvailable}', to_jsonb(cardinality(published_ids) > 0), true);
    operation_result := jsonb_set(operation_result, '{publicationStatus}',
      to_jsonb(case when cardinality(published_ids) > 0 then 'published'
        when incident.is_sensitive then 'sensitive' else 'private' end), true);
    update public.report_publication_operations set result = operation_result where operation_id = p_operation_id;
    return operation_result;
  end if;

  select * into incident from public.incident_cases where id = p_incident_case_id for update;
  if not found then raise exception 'Incident not found.' using errcode = 'P0002'; end if;
  perform public.require_incident_lead(incident);

  -- Prelock any referenced reports in a stable order after the incident lock.
  for selected_report_id in select linked_report.id from public.reports linked_report
    where linked_report.incident_case_id = incident.id order by linked_report.id loop
    select * into report from public.reports where id = selected_report_id for update;
  end loop;
  if exists (select 1 from jsonb_array_elements(p_report_publications) entry
      where not exists (select 1 from public.reports linked_report
        where linked_report.id = (entry.value->>'reportId')::uuid and linked_report.incident_case_id = incident.id)) then
    raise exception 'A screened report is no longer linked to this incident.' using errcode = '22023';
  end if;

  incident := public.record_incident_finding(p_incident_case_id, p_finding, p_note, p_public_correction);
  if coalesce(p_mark_incident_sensitive, false) then
    perform public.set_incident_sensitive(incident.id, true, sensitivity_reason);
    select * into incident from public.incident_cases where id = incident.id;
    publication_status := 'sensitive';
  elsif p_finding = 'confirmed' and incident.verification = 'confirmed'
    and incident.withdrawn_at is null and not incident.is_sensitive then
    if not public.report_public_post_is_current(incident.source_report_id)
      and not exists (select 1 from jsonb_array_elements(p_report_publications) source_entry
        where (source_entry.value->>'reportId')::uuid = incident.source_report_id
          and coalesce((source_entry.value->>'publish')::boolean, false)) then
      raise exception 'Screen a public post for the incident source report as part of this finding.' using errcode = '22023';
    end if;
    for item in select value from jsonb_array_elements(p_report_publications)
      order by (value->>'reportId')::uuid loop
      if coalesce((item->>'publish')::boolean, false) then
        if not exists (select 1 from public.reports source_report
          where source_report.id = (item->>'reportId')::uuid and source_report.incident_case_id = incident.id) then
          raise exception 'A screened report is no longer linked to this incident.' using errcode = '22023';
        end if;
        photo_ids := array(select value::text::uuid from jsonb_array_elements_text(
          coalesce(item->'photoMediaIds', '[]'::jsonb)) value);
        if cardinality(photo_ids) <> (select count(distinct selected_id)::integer from unnest(photo_ids) selected_id) then
          raise exception 'Duplicate photo selection.' using errcode = '22023';
        end if;
        selected_report_id := (item->>'reportId')::uuid;
        perform public.set_report_public_post(selected_report_id, item->>'publicTitle', item->>'publicDescription', true,
          coalesce((item->>'approveReporterName')::boolean, false),
          coalesce((item->>'approveReporterAvatar')::boolean, false),
          coalesce((item->>'approveExactLocation')::boolean, false));
        foreach photo_id in array photo_ids loop
          if not exists (select 1 from public.report_media media where media.id = photo_id and media.report_id = selected_report_id) then
            raise exception 'A selected photo is no longer attached to this report.' using errcode = '22023';
          end if;
          perform public.set_report_media_public(photo_id, true, 'Approved with the screened report post.',
            item->'photoVersions'->>photo_id::text);
        end loop;
        published_ids := array_append(published_ids, selected_report_id);
      end if;
    end loop;
    select coalesce(array_agg(linked_report.id order by linked_report.id), '{}'::uuid[]) into published_ids
      from public.reports linked_report where linked_report.incident_case_id = incident.id
        and public.report_public_post_is_current(linked_report.id);
    if cardinality(published_ids) > 0 then publication_status := 'published'; end if;
  elsif incident.is_sensitive then
    publication_status := 'sensitive';
  elsif p_finding = 'not_confirmed' then
    publication_status := 'not_confirmed';
  end if;

  operation_result := jsonb_build_object('incidentCaseId', incident.id,
    'publicAvailable', cardinality(published_ids) > 0, 'publicationStatus', publication_status,
    'publishedReportIds', to_jsonb(published_ids));
  update public.report_publication_operations set result = operation_result,
    completed_at = now() where operation_id = p_operation_id;
  return operation_result;
end;
$$;

create or replace function public.create_official_report_with_publication(
  p_operation_id uuid, p_reporter_id uuid, p_report_id uuid,
  p_title text, p_description text, p_latitude double precision, p_longitude double precision,
  p_address_text text, p_media jsonb, p_barangay_id uuid, p_incident_type text,
  p_incident_type_other text, p_intake_channel public.report_intake_channel,
  p_public_title text, p_public_description text, p_publish boolean,
  p_publication_acknowledged boolean, p_photo_proofs jsonb default '[]'::jsonb,
  p_mark_incident_sensitive boolean default false, p_sensitivity_reason text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare request_hash text; operation public.report_publication_operations; report_id uuid; report public.reports;
  incident_id uuid; photo_proof jsonb; media_id uuid; photo_ids uuid[] := '{}'::uuid[];
  profile public.app_profiles; operation_result jsonb; publication_status text := 'private';
  sensitivity_reason text; original_subject text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Official intake publication must use the trusted server.' using errcode = '42501';
  end if;
  select * into profile from public.app_profiles where id = p_reporter_id
    and role = 'officer' and status = 'active';
  if not found then raise exception 'An active official is required.' using errcode = '42501'; end if;
  if p_operation_id is null or p_report_id is null or p_reporter_id is null or p_intake_channel is null
    or p_intake_channel not in ('official_field','hotline_call')
    or p_photo_proofs is null or jsonb_typeof(p_photo_proofs) <> 'array' then
    raise exception 'Invalid official intake request.' using errcode = '22023';
  end if;
  if coalesce(p_publish, false) and (p_intake_channel <> 'official_field'
    or not coalesce(p_publication_acknowledged, false)) then
    raise exception 'Only an explicitly screened field observation can be published.' using errcode = '22023';
  end if;
  sensitivity_reason := public.report_flow_text(p_sensitivity_reason,
    p_intake_channel = 'official_field' and coalesce(p_mark_incident_sensitive, false), 280);
  if p_intake_channel = 'hotline_call' and coalesce(p_mark_incident_sensitive, false) then
    raise exception 'Hotline reports remain unconfirmed and private.' using errcode = '22023';
  end if;
  if coalesce(p_mark_incident_sensitive, false) and coalesce(p_publish, false) then
    raise exception 'Sensitive incidents remain private and cannot publish report photos.' using errcode = '22023';
  end if;
  if p_intake_channel = 'official_field' and not coalesce(p_publish, false)
    and not coalesce(p_mark_incident_sensitive, false) then
    raise exception 'Publish the screened field report or mark it sensitive for safety.' using errcode = '22023';
  end if;
  if not coalesce(p_publish, false) and jsonb_array_length(p_photo_proofs) > 0 then
    raise exception 'Process selected photos only when publishing the screened post.' using errcode = '22023';
  end if;

  request_hash := encode(extensions.digest(jsonb_build_object(
    'reporterId', p_reporter_id, 'reportId', p_report_id, 'title', p_title, 'description', p_description,
    'latitude', p_latitude, 'longitude', p_longitude, 'addressText', p_address_text, 'media', p_media,
    'barangayId', p_barangay_id, 'incidentType', p_incident_type, 'incidentTypeOther', p_incident_type_other,
    'intakeChannel', p_intake_channel, 'publicTitle', p_public_title, 'publicDescription', p_public_description,
    'publish', coalesce(p_publish, false), 'publicationAcknowledged', coalesce(p_publication_acknowledged, false),
    'markSensitive', coalesce(p_mark_incident_sensitive, false), 'sensitivityReason', sensitivity_reason,
    'photoProofs', p_photo_proofs)::text, 'sha256'), 'hex');
  insert into public.report_publication_operations(operation_id, actor_id, request_hash)
    values (p_operation_id, p_reporter_id, request_hash) on conflict (operation_id) do nothing;
  select * into operation from public.report_publication_operations where operation_id = p_operation_id for update;
  if operation.actor_id is distinct from p_reporter_id or operation.request_hash is distinct from request_hash then
    raise exception 'This operation id is already bound to a different request.' using errcode = '23505';
  end if;
  original_subject := current_setting('request.jwt.claim.sub', true);
  perform set_config('request.jwt.claim.sub', p_reporter_id::text, true);
  if operation.result is not null then
    select source_report.* into report from public.reports source_report
      where source_report.id = (operation.result->>'reportId')::uuid
        and source_report.reporter_id = p_reporter_id;
    if not found or not public.can_read_report(report) then
      raise exception 'You no longer have access to this official report.' using errcode = '42501';
    end if;
    operation_result := jsonb_set(operation.result, '{publicAvailable}',
      to_jsonb(public.report_public_post_is_current(report.id)), true);
    operation_result := jsonb_set(operation_result, '{publicationStatus}',
      to_jsonb(case when public.report_public_post_is_current(report.id) then 'published'
        when exists(select 1 from public.incident_cases current_incident
          where current_incident.id = report.incident_case_id and current_incident.is_sensitive) then 'sensitive'
        else 'private' end), true);
    update public.report_publication_operations set result = operation_result where operation_id = p_operation_id;
    perform set_config('request.jwt.claim.sub', coalesce(original_subject, ''), true);
    return operation_result;
  end if;

  -- The legacy service-only intake uses a trusted actor id argument. Clearing
  -- auth.uid only during that insert preserves its immutable location guard.
  perform set_config('request.jwt.claim.sub', '', true);
  report_id := public.create_official_report_with_media(p_reporter_id, p_report_id, p_title, p_description,
    p_latitude, p_longitude, p_address_text, p_media, p_barangay_id, p_incident_type,
    p_incident_type_other, p_intake_channel);
  perform set_config('request.jwt.claim.sub', p_reporter_id::text, true);
  select incident_case_id into incident_id from public.reports where id = report_id;

  if coalesce(p_mark_incident_sensitive, false) then
    if incident_id is null then raise exception 'The field report has no incident case.' using errcode = 'P0002'; end if;
    perform public.set_incident_sensitive(incident_id, true, sensitivity_reason);
    publication_status := 'sensitive';
  elsif coalesce(p_publish, false) then
    for photo_proof in select value from jsonb_array_elements(p_photo_proofs) loop
      if jsonb_typeof(photo_proof) <> 'object'
        or photo_proof - array['mediaId','sourceStoragePath','sourceObjectId','displaySourcePath',
          'displaySourceObjectId','thumbnailSourcePath','thumbnailSourceObjectId','displaySafePath',
          'displaySafeObjectId','displaySha256','displaySize','displayWidth','displayHeight',
          'thumbnailSafePath','thumbnailSafeObjectId','thumbnailSha256','thumbnailSize',
          'thumbnailWidth','thumbnailHeight','processorVersion','reviewedSources'] <> '{}'::jsonb
        or coalesce(photo_proof->'reviewedSources'->>'display', '') !~ '^[0-9a-f]{64}$'
        or coalesce(photo_proof->'reviewedSources'->>'thumbnail', '') !~ '^[0-9a-f]{64}$' then
        raise exception 'Invalid verified photo proof.' using errcode = '22023';
      end if;
      media_id := (photo_proof->>'mediaId')::uuid;
      perform public.register_public_report_photo_derivatives(report_id, media_id, p_reporter_id,
        photo_proof->>'sourceStoragePath', (photo_proof->>'sourceObjectId')::uuid,
        photo_proof->>'displaySourcePath', (photo_proof->>'displaySourceObjectId')::uuid,
        photo_proof->>'thumbnailSourcePath', (photo_proof->>'thumbnailSourceObjectId')::uuid,
        photo_proof->>'displaySafePath', (photo_proof->>'displaySafeObjectId')::uuid,
        photo_proof->>'displaySha256', (photo_proof->>'displaySize')::integer,
        (photo_proof->>'displayWidth')::integer, (photo_proof->>'displayHeight')::integer,
        photo_proof->>'thumbnailSafePath', (photo_proof->>'thumbnailSafeObjectId')::uuid,
        photo_proof->>'thumbnailSha256', (photo_proof->>'thumbnailSize')::integer,
        (photo_proof->>'thumbnailWidth')::integer, (photo_proof->>'thumbnailHeight')::integer,
        (photo_proof->>'processorVersion')::integer);
      photo_ids := array_append(photo_ids, media_id);
    end loop;
    if cardinality(photo_ids) <> (select count(distinct item)::integer from unnest(photo_ids) item) then
      raise exception 'Duplicate photo proof.' using errcode = '22023';
    end if;
    perform public.set_report_public_post(report_id, p_public_title, p_public_description, true, false, false, false);
    foreach media_id in array photo_ids loop
      perform public.set_report_media_public(media_id, true, 'Approved with the screened official field post.',
        public.report_photo_review_version(media_id));
    end loop;
    publication_status := 'published';
  end if;

  operation_result := jsonb_build_object('reportId', report_id, 'incidentCaseId', incident_id,
    'publicAvailable', coalesce(p_publish, false), 'publicationStatus', publication_status);
  update public.report_publication_operations set result = operation_result,
    completed_at = now() where operation_id = p_operation_id;
  perform set_config('request.jwt.claim.sub', coalesce(original_subject, ''), true);
  return operation_result;
end;
$$;

revoke all on function public.set_report_media_public(uuid,boolean,text,text),
  public.review_report_with_publication(uuid,uuid,text,text,text,uuid,text,text,boolean,boolean,boolean,boolean,uuid[],boolean,boolean,text,jsonb)
  from public, anon;
grant execute on function public.set_report_media_public(uuid,boolean,text,text),
  public.review_report_with_publication(uuid,uuid,text,text,text,uuid,text,text,boolean,boolean,boolean,boolean,uuid[],boolean,boolean,text,jsonb)
  to authenticated;

commit;
