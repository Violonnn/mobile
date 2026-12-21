begin;

-- Source text, addresses and people are outside the Mayor contract. Generate
-- safe copy from the canonical category and verified public geography label.
create view public.mayor_situation_projection as
select report.id, report.status, report.barangay_id, report.created_at,
  report.incident_type,
  report.reverified_at, report.escalated_at, report.incident_case_id,
  coalesce(nullif(btrim(barangay.name), ''), 'Unassigned') as barangay_name,
  case report.incident_type when 'fire' then 'Fire' when 'flood' then 'Flood'
    when 'road_crash' then 'Road crash' when 'medical' then 'Medical emergency'
    else 'Incident' end as title,
  case when incident.withdrawn_at is not null then 'Confirmation withdrawn'
    when incident.state = 'resolved' then 'Response completed'
    when incident.verification = 'not_confirmed' then 'Incident could not be confirmed'
    when incident.id is not null and public.incident_has_current_response(incident.id) then 'Response in progress'
    when incident.verification = 'confirmed' then 'Confirmed incident'
    else 'Awaiting review or field confirmation' end as description,
  case when incident.lead_office = 'municipal' then 'Municipal response office'
    when incident.lead_office = 'barangay' then coalesce(lead_barangay.name, 'Barangay response office')
  end as responding_office,
  incident.confirmed_at, incident.resolved_at, incident.withdrawn_at
from public.reports report
left join public.barangays barangay on barangay.id = report.barangay_id
left join public.incident_cases incident on incident.id = report.incident_case_id
left join public.barangays lead_barangay on lead_barangay.id = incident.lead_barangay_id;
revoke all on public.mayor_situation_projection from public, anon, authenticated;

create or replace function public.list_mayor_situations(
  p_barangay_id uuid default null, p_status public.report_status default null,
  p_search text default null, p_limit integer default 20, p_offset integer default 0
)
returns table (
  id uuid, title text, description text, status public.report_status, barangay_id uuid,
  barangay_name text, address_text text, created_at timestamptz, reporter_name text,
  reverified_at timestamptz, total_count bigint
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  search_text text := lower(left(btrim(coalesce(p_search, '')), 200));
begin
  if not public.is_mayor() then
    raise exception 'Mayor situational awareness is unavailable for this account.' using errcode = '42501';
  end if;
  return query
  select item.id, item.title, item.description, item.status, item.barangay_id,
    item.barangay_name, null::text, item.created_at, null::text, item.reverified_at, count(*) over ()
  from public.mayor_situation_projection item
  where (p_barangay_id is null or item.barangay_id = p_barangay_id)
    and (p_status is null or item.status = p_status)
    and (search_text = '' or strpos(lower(concat_ws(' ', item.title, item.description, item.barangay_name,
      item.status::text)), search_text) > 0)
  order by item.created_at desc, item.id desc
  limit least(greatest(coalesce(p_limit, 20), 1), 20)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;
revoke all on function public.list_mayor_situations(uuid,public.report_status,text,integer,integer) from public, anon;
grant execute on function public.list_mayor_situations(uuid,public.report_status,text,integer,integer) to authenticated;

create function public.get_mayor_situation(p_report_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_mayor() then
    raise exception 'Mayor situational awareness is unavailable for this account.' using errcode = '42501';
  end if;
  return (
    select jsonb_build_object('id', item.id, 'title', item.title, 'description', item.description, 'barangayName', item.barangay_name,
      'status', item.status, 'createdAt', item.created_at, 'respondingOffice', item.responding_office,
      'timeline', coalesce((
        select jsonb_agg(jsonb_build_object('kind', milestone.kind, 'at', milestone.event_at)
          order by milestone.event_at, milestone.kind)
        from (
          select kind, event_at from (values ('confirmed', item.confirmed_at), ('resolved', item.resolved_at),
            ('withdrawn', item.withdrawn_at), ('escalated', item.escalated_at),
            ('reverified', item.reverified_at)) as dates(kind, event_at)
          union
          select 'progress_update', event.occurred_at from public.incident_events event
          where event.incident_case_id = item.incident_case_id and event.is_public
            and event.event_type = 'progress_update' and item.withdrawn_at is null
        ) as milestone
        where milestone.event_at is not null
      ), '[]'::jsonb),
      'photoPaths', coalesce(public_post.public_photo_display_paths, array[]::text[]))
    from public.mayor_situation_projection item
    left join lateral public.public_report_record(item.id) public_post on true
    where item.id = p_report_id
  );
end;
$$;
revoke all on function public.get_mayor_situation(uuid) from public, anon;
grant execute on function public.get_mayor_situation(uuid) to authenticated;

create function public.list_mayor_situation_map()
returns table (id uuid, title text, status public.report_status, barangay_id uuid, barangay_name text,
  incident_type text, created_at timestamptz, latitude double precision, longitude double precision)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_mayor() then
    raise exception 'Mayor situational awareness is unavailable for this account.' using errcode = '42501';
  end if;
  return query select item.id, item.title, item.status, item.barangay_id, item.barangay_name, item.incident_type,
    item.created_at, round(extensions.st_y(incident.location::extensions.geometry)::numeric, 2)::double precision,
    round(extensions.st_x(incident.location::extensions.geometry)::numeric, 2)::double precision
  from public.mayor_situation_projection item
  join public.incident_cases incident on incident.source_report_id = item.id and incident.id = item.incident_case_id
  where incident.verification = 'confirmed' and incident.withdrawn_at is null and not incident.is_sensitive
    and incident.public_location_mode = 'approximate_area'
  order by item.created_at desc, item.id desc limit 200;
end;
$$;
revoke all on function public.list_mayor_situation_map() from public, anon;
grant execute on function public.list_mayor_situation_map() to authenticated;

create or replace function public.list_mayor_watchlist()
returns table (
  item_key text,
  id uuid,
  title text,
  status public.report_status,
  barangay_id uuid,
  barangay_name text,
  address_text text,
  created_at timestamptz,
  escalated_at timestamptz,
  latest_status_activity_at timestamptz,
  active_backlog bigint,
  item_count bigint
)
language plpgsql
stable security definer
set search_path = ''
as $$
begin
  if not public.is_mayor() then
    raise exception 'Mayor watchlist is unavailable for this account.'
      using errcode = '42501';
  end if;

  return query
  with active_reports as (
    select report.id, report.title, report.status, report.barangay_id, report.barangay_name,
      null::text as address_text, report.created_at, report.escalated_at, activity.latest_status_update_at
    from public.mayor_situation_projection report
    left join lateral (
      select max(history.created_at) as latest_status_update_at
      from public.report_status_history history
      where history.report_id = report.id and history.event_type = 'status_change'
        and history.from_status is not null
    ) activity on true
    where report.status in ('unverified', 'verified', 'escalated')
  ),
  missing_context as (
    select
      report.*,
      count(*) over() as item_count,
      row_number() over (order by report.created_at asc, report.id asc) as item_rank
    from active_reports report
    where report.barangay_id is null
  ),
  inactive_status as (
    select
      report.*,
      count(*) over() as item_count,
      row_number() over (
        order by coalesce(report.latest_status_update_at, report.created_at) asc, report.id asc
      ) as item_rank
    from active_reports report
    where coalesce(report.latest_status_update_at, report.created_at) <= now() - interval '24 hours'
  ),
  active_backlogs as (
    select
      report.barangay_id,
      report.barangay_name,
      count(*)::bigint as active_backlog,
      row_number() over (order by count(*) desc, report.barangay_name asc) as item_rank
    from active_reports report
    where report.barangay_id is not null
    group by report.barangay_id, report.barangay_name
  )
  (
  select
    'longest_waiting_bdrrmo'::text,
    active_reports.id,
    active_reports.title,
    active_reports.status,
    active_reports.barangay_id,
    active_reports.barangay_name,
    active_reports.address_text,
    active_reports.created_at,
    active_reports.escalated_at,
    active_reports.latest_status_update_at,
    null::bigint,
    null::bigint
  from active_reports
  where active_reports.status = 'unverified'
  order by active_reports.created_at asc, active_reports.id asc
  limit 1
  )

  union all

  (
  select
    'longest_waiting_mdrrmo'::text,
    active_reports.id,
    active_reports.title,
    active_reports.status,
    active_reports.barangay_id,
    active_reports.barangay_name,
    active_reports.address_text,
    active_reports.created_at,
    active_reports.escalated_at,
    active_reports.latest_status_update_at,
    null::bigint,
    null::bigint
  from active_reports
  where active_reports.status = 'escalated'
  order by coalesce(active_reports.escalated_at, active_reports.created_at) asc, active_reports.id asc
  limit 1
  )

  union all

  select
    'largest_active_backlog'::text,
    null::uuid,
    null::text,
    null::public.report_status,
    active_backlogs.barangay_id,
    active_backlogs.barangay_name,
    null::text,
    null::timestamptz,
    null::timestamptz,
    null::timestamptz,
    active_backlogs.active_backlog,
    null::bigint
  from active_backlogs
  where active_backlogs.item_rank = 1

  union all

  select
    'missing_context'::text,
    missing_context.id,
    missing_context.title,
    missing_context.status,
    missing_context.barangay_id,
    missing_context.barangay_name,
    missing_context.address_text,
    missing_context.created_at,
    missing_context.escalated_at,
    missing_context.latest_status_update_at,
    null::bigint,
    missing_context.item_count
  from missing_context
  where missing_context.item_rank <= 5

  union all

  select
    'inactive_status'::text,
    inactive_status.id,
    inactive_status.title,
    inactive_status.status,
    inactive_status.barangay_id,
    inactive_status.barangay_name,
    inactive_status.address_text,
    inactive_status.created_at,
    inactive_status.escalated_at,
    inactive_status.latest_status_update_at,
    null::bigint,
    inactive_status.item_count
  from inactive_status
  where inactive_status.item_rank <= 5;
end;
$$;

commit;
