-- Compare the displayed claimant under lock. Normal takeover still uses the
-- original RPC. Only a change in eligibility can authorize office recovery.
create function public.take_over_current_review(p_report_id uuid, p_expected_claimant uuid)
returns public.reports language plpgsql security definer set search_path = '' as $$
declare
  r public.reports;
  prior public.app_profiles;
  new_office uuid;
begin
  select * into r from public.reports where id = p_report_id for update;
  if not found then raise exception 'Not authorized to review this report.' using errcode = '42501'; end if;
  perform public.require_report_reviewer(r);
  if auth.uid() is null or p_expected_claimant is null or p_expected_claimant = auth.uid()
     or r.review_claimed_by is distinct from p_expected_claimant
     or r.review_outcome is distinct from 'pending' or r.jurisdiction_status is distinct from 'in_coverage' then
    raise exception 'Claim changed. Refresh the report.' using errcode = '40001';
  end if;
  -- Stabilize staffing including a previously absent local office. Never wait
  -- on a profile writer while holding the report lock.
  lock table public.app_profiles in share mode nowait;
  perform public.require_report_reviewer(r);
  select * into strict prior from public.app_profiles where id = p_expected_claimant;
  new_office := public.current_app_barangay_id();
  if prior.role = 'officer' and prior.status = 'active' and prior.barangay_id is not distinct from new_office then
    return public.claim_report_review(p_report_id, true);
  end if;
  if prior.role = 'officer' and prior.status = 'active' and
    (prior.barangay_id = r.barangay_id or
      (prior.barangay_id is null and not public.barangay_has_active_bdrrmo(r.barangay_id))) then
    raise exception 'Claimant remains eligible' using errcode = '42501';
  end if;
  perform set_config('disasterlink.report_transition', '1', true);
  update public.reports set review_claimed_by = auth.uid(), review_claimed_at = clock_timestamp()
    where id = p_report_id returning * into r;
  perform set_config('disasterlink.report_transition', '', true);
  perform public.write_report_flow_history(r.id, 'review_taken_over', jsonb_build_object(
    'previous_claimant', prior.id, 'claimant', auth.uid(), 'previous_barangay', prior.barangay_id,
    'new_barangay', new_office, 'recovered_at', r.review_claimed_at,
    'reason', 'previous_reviewer_ineligible'));
  return r;
end;
$$;
revoke all on function public.take_over_current_review(uuid,uuid) from public, anon, authenticated;
grant execute on function public.take_over_current_review(uuid,uuid) to authenticated;
