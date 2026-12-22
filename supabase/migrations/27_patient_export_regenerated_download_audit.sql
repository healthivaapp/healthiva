-- ============================================================================
-- Migration 27: Secure Regenerated Patient Export Download Audit Logging
-- ============================================================================
-- Records non-spoofable, metadata-sanitized audit events for regenerated
-- downloads of already-completed patient export jobs:
--   - Action: 'patient_export.regenerated_download'
--   - Entity: 'patient_export_job'
--
-- Security Design:
--   1. Preserves all Migration 26 lifecycle triggers and
--      uq_audit_events_patient_job_lifecycle untouched.
--   2. Uses a dedicated narrow partial unique index keyed by
--      details_json->>'download_request_id' so separate download requests are
--      each recorded while retries of the same request are idempotent.
--   3. Rejects an existing download_request_id if actor_user_id or
--      total_exported_rows differs from the recorded audit event.
--   4. Enforces maximum export row limit (0 <= p_total_exported_rows <= 25000).
--   5. SECURITY DEFINER owned by postgres with search_path = pg_catalog, pg_temp
--      and explicit schema qualification.
--   6. Revalidates active membership, patient.export permission, delegation
--      (creator or org authority), active clinic, and branch scope.
--   7. Stores ONLY safe metadata (job_id, clinic_id, total_exported_rows,
--      downloaded_at, download_request_id) — zero patient PII.
--   8. Revokes EXECUTE from PUBLIC, anon, authenticated; grants EXECUTE only
--      to service_role. Zero broad grants on public.audit_events.
-- ============================================================================

BEGIN;

-- 1. Narrow partial unique index for idempotent per-request download auditing
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_events_patient_export_regen_req
  ON public.audit_events (
    organization_id,
    action,
    entity_type,
    entity_id,
    ((details_json ->> 'download_request_id'))
  )
  WHERE action = 'patient_export.regenerated_download'
    AND entity_type = 'patient_export_job'
    AND (details_json ? 'download_request_id');

-- 2. Secure RPC for regenerated export download auditing
CREATE OR REPLACE FUNCTION public.fn_record_patient_export_regenerated_download(
  p_organization_id     UUID,
  p_actor_user_id       UUID,
  p_export_job_id       UUID,
  p_total_exported_rows INT,
  p_download_request_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_job               RECORD;
  v_existing          RECORD;
  v_actor_mem_id      UUID;
  v_has_perm          BOOLEAN;
  v_has_org_authority BOOLEAN;
  v_clinic_active     BOOLEAN;
  v_downloaded_at     TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_safe_details      JSONB;
  v_audit_id          UUID;
BEGIN
  IF p_organization_id IS NULL OR p_actor_user_id IS NULL OR
     p_export_job_id IS NULL OR p_download_request_id IS NULL OR
     p_total_exported_rows IS NULL OR p_total_exported_rows < 0 OR
     p_total_exported_rows > 25000 THEN
    RAISE EXCEPTION 'Audit error: Invalid parameters or export row count exceeds 25000 limit';
  END IF;

  -- Load and verify export job state & tenant ownership
  SELECT j.id, j.organization_id, j.clinic_id, j.created_by, j.status, j.expires_at
  INTO v_job
  FROM public.patient_export_jobs j
  WHERE j.id = p_export_job_id;

  IF NOT FOUND OR v_job.organization_id IS DISTINCT FROM p_organization_id THEN
    RAISE EXCEPTION 'Audit security violation: Export job % not found in organization %',
      p_export_job_id, p_organization_id;
  END IF;

  IF v_job.status IS DISTINCT FROM 'completed' THEN
    RAISE EXCEPTION 'Audit security violation: Regenerated download requires completed export job (status: %)',
      v_job.status;
  END IF;

  IF v_job.expires_at IS NOT NULL AND v_job.expires_at <= v_downloaded_at THEN
    RAISE EXCEPTION 'Audit security violation: Export job % has expired', p_export_job_id;
  END IF;

  -- Revalidate current actor membership, permission, delegation & branch scope
  SELECT m.id INTO v_actor_mem_id
  FROM public.memberships m
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_user_id
    AND m.status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Audit security violation: Actor % has no active membership in organization %',
      p_actor_user_id, p_organization_id;
  END IF;

  v_has_perm := public.fn_member_has_permission(v_actor_mem_id, 'patient.export');
  IF v_has_perm IS NOT TRUE THEN
    RAISE EXCEPTION 'Audit security violation: Actor % lacks patient.export permission',
      p_actor_user_id;
  END IF;

  v_has_org_authority := public.fn_member_has_org_authority(v_actor_mem_id);

  IF p_actor_user_id IS DISTINCT FROM v_job.created_by AND v_has_org_authority IS NOT TRUE THEN
    RAISE EXCEPTION 'Audit security violation: Actor % is not authorized to download export job %',
      p_actor_user_id, p_export_job_id;
  END IF;

  IF v_job.clinic_id IS NULL THEN
    IF v_has_org_authority IS NOT TRUE THEN
      RAISE EXCEPTION 'Audit security violation: Organization-wide export requires organization authority';
    END IF;
  ELSE
    SELECT c.is_active INTO v_clinic_active
    FROM public.clinics c
    WHERE c.id = v_job.clinic_id
      AND c.organization_id = p_organization_id;

    IF NOT FOUND OR v_clinic_active IS NOT TRUE THEN
      RAISE EXCEPTION 'Audit security violation: Target clinic % is missing or inactive',
        v_job.clinic_id;
    END IF;

    IF v_has_org_authority IS NOT TRUE THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.membership_clinic_scopes mcs
        WHERE mcs.membership_id = v_actor_mem_id
          AND mcs.clinic_id = v_job.clinic_id
      ) THEN
        RAISE EXCEPTION 'Audit security violation: Actor % lacks branch scope for clinic %',
          p_actor_user_id, v_job.clinic_id;
      END IF;
    END IF;
  END IF;

  v_safe_details := pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'job_id', v_job.id,
    'clinic_id', v_job.clinic_id,
    'total_exported_rows', p_total_exported_rows,
    'downloaded_at', v_downloaded_at,
    'download_request_id', p_download_request_id
  ));

  INSERT INTO public.audit_events (
    organization_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    details_json
  ) VALUES (
    p_organization_id,
    p_actor_user_id,
    'patient_export.regenerated_download',
    'patient_export_job',
    v_job.id,
    v_safe_details
  )
  ON CONFLICT (
    organization_id,
    action,
    entity_type,
    entity_id,
    ((details_json ->> 'download_request_id'))
  )
    WHERE action = 'patient_export.regenerated_download'
      AND entity_type = 'patient_export_job'
      AND (details_json ? 'download_request_id')
  DO NOTHING
  RETURNING id INTO v_audit_id;

  IF v_audit_id IS NULL THEN
    SELECT
      ae.id,
      ae.actor_user_id,
      (ae.details_json ->> 'total_exported_rows')::int AS recorded_rows
    INTO v_existing
    FROM public.audit_events ae
    WHERE ae.organization_id = p_organization_id
      AND ae.action = 'patient_export.regenerated_download'
      AND ae.entity_type = 'patient_export_job'
      AND ae.entity_id = v_job.id
      AND (ae.details_json ->> 'download_request_id') = p_download_request_id::text
    LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Audit error: Failed to resolve existing download_request_id %',
        p_download_request_id;
    END IF;

    IF v_existing.actor_user_id IS DISTINCT FROM p_actor_user_id
       OR v_existing.recorded_rows IS DISTINCT FROM p_total_exported_rows THEN
      RAISE EXCEPTION 'Audit security violation: Conflicting download_request_id % (actor or row count mismatch)',
        p_download_request_id;
    END IF;

    v_audit_id := v_existing.id;
  END IF;

  RETURN v_audit_id;
END;
$$;

ALTER FUNCTION public.fn_record_patient_export_regenerated_download(UUID, UUID, UUID, INT, UUID)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.fn_record_patient_export_regenerated_download(UUID, UUID, UUID, INT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_record_patient_export_regenerated_download(UUID, UUID, UUID, INT, UUID)
  TO service_role;

COMMIT;
