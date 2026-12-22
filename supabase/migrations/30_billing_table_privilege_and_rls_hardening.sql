-- ============================================================================
-- Migration 30: Billing Table Privilege & RLS Permission Hardening
-- ============================================================================
-- Purpose:
--   1. Enforce principle of least privilege on public.invoices,
--      public.invoice_items, and public.payments by revoking broad default
--      table privileges (TRUNCATE, REFERENCES, TRIGGER, and unnecessary
--      INSERT/UPDATE/DELETE) from PUBLIC, anon, and authenticated.
--   2. Harden SELECT and INSERT RLS policies on billing tables so that
--      authenticated users without billing/visit-read permissions cannot read
--      or insert billing records directly via Supabase PostgREST.
--
-- Backward Compatibility:
--   - Preserves fn_checkin_with_upfront_billing (SECURITY DEFINER),
--     checkInWithUpfrontBilling, addInvoiceCharges, collectInvoicePayment,
--     refundPayment, getInvoice, getInvoiceReceipt (thermal_80mm, standard_a4,
--     chart_label), and Receptionist Dashboard queue/invoice lookups.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Least-Privilege Table Grants
-- ----------------------------------------------------------------------------

REVOKE ALL ON TABLE public.invoices, public.invoice_items, public.payments
  FROM PUBLIC, anon, authenticated;

-- Invoices: authenticated clients may only SELECT (mutations go through
-- SECURITY DEFINER RPCs and recalculation triggers).
GRANT SELECT ON TABLE public.invoices TO authenticated;

-- Invoice items: authenticated staff may SELECT, INSERT, UPDATE, DELETE
-- strictly within Migration 16's permission- and status-gated RLS policies.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.invoice_items TO authenticated;

-- Payments: authenticated staff may SELECT and INSERT (immutability and
-- refund rules enforced by RLS + triggers; UPDATE/DELETE never allowed).
GRANT SELECT, INSERT ON TABLE public.payments TO authenticated;

-- Service role retains full administrative privileges for BFF/maintenance.
GRANT ALL ON TABLE public.invoices, public.invoice_items, public.payments TO service_role;

-- ----------------------------------------------------------------------------
-- 2. RLS Permission Hardening on Billing Tables
-- ----------------------------------------------------------------------------

-- 2A. public.invoices SELECT policy
DROP POLICY IF EXISTS "Tenant members can view invoices" ON public.invoices;
CREATE POLICY "Tenant members can view invoices"
  ON public.invoices FOR SELECT
  TO authenticated
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
    AND (
      public.has_permission(auth.uid(), organization_id, 'billing.collect')
      OR public.has_permission(auth.uid(), organization_id, 'billing.refund')
      OR public.has_permission(auth.uid(), organization_id, 'visit.read')
    )
  );

-- 2B. public.invoice_items SELECT policy
DROP POLICY IF EXISTS "Tenant members can view invoice items" ON public.invoice_items;
CREATE POLICY "Tenant members can view invoice items"
  ON public.invoice_items FOR SELECT
  TO authenticated
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
    AND (
      public.has_permission(auth.uid(), organization_id, 'billing.collect')
      OR public.has_permission(auth.uid(), organization_id, 'billing.refund')
      OR public.has_permission(auth.uid(), organization_id, 'visit.read')
    )
    AND EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.id = invoice_items.invoice_id
        AND i.organization_id = invoice_items.organization_id
        AND i.clinic_id = invoice_items.clinic_id
    )
  );

-- 2C. public.payments SELECT policy
DROP POLICY IF EXISTS "Tenant members can view payments" ON public.payments;
CREATE POLICY "Tenant members can view payments"
  ON public.payments FOR SELECT
  TO authenticated
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
    AND (
      public.has_permission(auth.uid(), organization_id, 'billing.collect')
      OR public.has_permission(auth.uid(), organization_id, 'billing.refund')
      OR public.has_permission(auth.uid(), organization_id, 'visit.read')
    )
  );

-- 2D. public.payments INSERT policy
DROP POLICY IF EXISTS "Tenant members can insert payments" ON public.payments;
CREATE POLICY "Tenant members can insert payments"
  ON public.payments FOR INSERT
  TO authenticated
  WITH CHECK (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
    AND (
      (
        payment_type = 'payment'
        AND public.has_permission(auth.uid(), organization_id, 'billing.collect')
      )
      OR (
        payment_type = 'refund'
        AND public.has_permission(auth.uid(), organization_id, 'billing.refund')
      )
    )
  );

COMMIT;
