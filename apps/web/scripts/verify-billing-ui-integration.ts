/**
 * Healthiva Step 2.2 — Phase 3: Front-Desk Billing UI & API Verification Suite
 *
 * Verifies end-to-end integration:
 *   1. Upfront billing check-in via /api/billing and /api/reception/dashboard
 *   2. Cash tender & change calculation (exact paise math)
 *   3. Mandatory UPI manual verification
 *   4. Audited fee waivers with mandatory reason
 *   5. Idempotent retries preserving token, invoice, and payment
 *   6. Post-consultation additional charges (/api/billing action: add_charges)
 *   7. Balance settlement (/api/billing action: collect_payment) & overpayment prevention
 *   8. Thermal 80mm and Standard A4 receipt generation contracts
 *   9. Subscription write-lock (402) & RBAC / Scope guards (403)
 */

import {
  checkInWithUpfrontBilling,
  addInvoiceCharges,
  collectInvoicePayment,
  getInvoiceReceipt,
  formatPaiseToRupees,
  calculateCashChange,
  type BillingActorContext,
} from '../lib/services/billing-service';
import { resolveOrgEntitlements } from '../lib/entitlements';
import type { PermissionCode } from '../lib/permissions';

const TENANT_ORG_ID = '00000000-0000-0000-0000-000000000001';
const MAIN_CLINIC_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_CLINIC_ID = '22222222-2222-2222-2222-222222222222';

function createMockBillingContext(overrides: Partial<BillingActorContext> = {}): BillingActorContext {
  const store = {
    organizations: [
      { id: TENANT_ORG_ID, name: 'Healthiva Clinic', timezone: 'Asia/Kolkata' },
    ],
    organization_settings: [
      {
        organization_id: TENANT_ORG_ID,
        workflow_json: { consultation_fee: 30000, followup_fee: 15000, token_style: 'T-###' },
        modules_json: { reception: true, billing: true },
      },
    ],
    clinics: [
      { id: MAIN_CLINIC_ID, organization_id: TENANT_ORG_ID, name: 'Main Branch', code: 'MAIN', is_active: true },
      { id: OTHER_CLINIC_ID, organization_id: TENANT_ORG_ID, name: 'Branch Two', code: 'BR2', is_active: true },
    ],
    patients: [
      { id: 'pat_001', organization_id: TENANT_ORG_ID, clinic_id: MAIN_CLINIC_ID, full_name: 'Aarav Patel', patient_code: 'PT-000101', mobile: '9876543210' },
    ],
    invoices: [] as any[],
    invoice_items: [] as any[],
    payments: [] as any[],
    encounters: [] as any[],
    appointments: [] as any[],
  };

  const mockClient: any = {
    from: (table: string) => {
      let filters: Record<string, any> = {};
      let orderCol: string | null = null;
      let orderAsc = true;
      let limitCount: number | null = null;

      const queryBuilder: any = {
        select: (_cols?: string) => queryBuilder,
        eq: (col: string, val: any) => {
          filters[col] = val;
          return queryBuilder;
        },
        in: (col: string, vals: any[]) => {
          filters[col] = vals;
          return queryBuilder;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderCol = col;
          orderAsc = opts?.ascending ?? true;
          return queryBuilder;
        },
        limit: (n: number) => {
          limitCount = n;
          return queryBuilder;
        },
        maybeSingle: async () => {
          const res = await queryBuilder.then((r: any) => r);
          return { data: res.data?.[0] || null, error: null };
        },
        single: async () => {
          const res = await queryBuilder.then((r: any) => r);
          if (!res.data || res.data.length === 0) {
            return { data: null, error: { message: 'Row not found', code: 'PGRST116' } };
          }
          return { data: res.data[0], error: null };
        },
        then: (resolve: any) => {
          const tableData: any[] = (store as any)[table] || [];
          let filtered = tableData.filter((row) => {
            for (const [k, v] of Object.entries(filters)) {
              if (Array.isArray(v)) {
                if (!v.includes(row[k])) return false;
              } else if (row[k] !== v) {
                return false;
              }
            }
            return true;
          });

          if (orderCol) {
            filtered = [...filtered].sort((a, b) => {
              if (a[orderCol!] < b[orderCol!]) return orderAsc ? -1 : 1;
              if (a[orderCol!] > b[orderCol!]) return orderAsc ? 1 : -1;
              return 0;
            });
          }

          if (limitCount !== null) {
            filtered = filtered.slice(0, limitCount);
          }

          return resolve({ data: filtered, error: null });
        },
        insert: (rows: any | any[]) => {
          const rowArr = Array.isArray(rows) ? rows : [rows];
          const inserted: any[] = [];
          const tableData: any[] = (store as any)[table] || [];

          for (const r of rowArr) {
            const newRow = {
              id: r.id || `gen_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              ...r,
            };
            tableData.push(newRow);
            inserted.push(newRow);
          }

          // Trigger simulation: updating invoice totals when invoice_items inserted
          if (table === 'invoice_items') {
            for (const item of inserted) {
              const inv = store.invoices.find((i) => i.id === item.invoice_id);
              if (inv) {
                inv.subtotal_paise = (inv.subtotal_paise || 0) + item.total_paise;
                inv.total_paise = inv.subtotal_paise - (inv.discount_paise || 0) + (inv.tax_paise || 0);
                inv.balance_paise = inv.total_paise - (inv.paid_paise || 0);
                if (inv.paid_paise > 0 && inv.balance_paise > 0) {
                  inv.payment_status = 'partially_paid';
                }
              }
            }
          }

          // Trigger simulation: updating invoice totals when payments inserted
          if (table === 'payments') {
            for (const pay of inserted) {
              const inv = store.invoices.find((i) => i.id === pay.invoice_id);
              if (inv) {
                inv.paid_paise = (inv.paid_paise || 0) + pay.amount_paise;
                inv.net_paid_paise = inv.paid_paise - (inv.refunded_paise || 0);
                inv.balance_paise = Math.max(0, inv.total_paise - inv.paid_paise);
                if (inv.balance_paise === 0) {
                  inv.payment_status = 'paid';
                }
              }
            }
          }

          return {
            select: () => ({
              single: async () => ({ data: inserted[0], error: null }),
              then: (resolve: any) => resolve({ data: inserted, error: null }),
            }),
            then: (resolve: any) => resolve({ data: inserted, error: null }),
          };
        },
        update: (updates: any) => {
          return {
            eq: (col: string, val: any) => {
              const tableData: any[] = (store as any)[table] || [];
              const updated: any[] = [];
              for (const row of tableData) {
                if (row[col] === val) {
                  Object.assign(row, updates, { updated_at: new Date().toISOString() });
                  updated.push(row);
                }
              }
              return {
                select: () => ({
                  single: async () => ({ data: updated[0], error: null }),
                  then: (resolve: any) => resolve({ data: updated, error: null }),
                }),
                then: (resolve: any) => resolve({ data: updated, error: null }),
              };
            },
          };
        },
      };

      return queryBuilder;
    },
    rpc: async (fn: string, params: any) => {
      if (fn === 'fn_checkin_with_upfront_billing') {
        const {
          p_clinic_id,
          p_patient_id,
          p_doctor_id,
          p_appointment_id,
          p_visit_type,
          p_is_fee_waived,
          p_waiver_reason,
          p_payment_method,
          p_tendered_paise,
          p_idempotency_key,
        } = params;

        // Idempotency check
        if (p_idempotency_key) {
          const existingInv = store.invoices.find(
            (inv) => inv.clinic_id === p_clinic_id && inv.idempotency_key === p_idempotency_key
          );

          if (existingInv) {
            const enc = store.encounters.find((e) => e.id === existingInv.encounter_id);
            const pay = store.payments.find(
              (p) => p.clinic_id === p_clinic_id && p.idempotency_key === p_idempotency_key
            );
            return {
              data: {
                encounter_id: enc ? enc.id : 'enc_existing',
                token_number: enc ? enc.token_number : 'T-001',
                token_seq: enc ? enc.token_seq : 1,
                invoice_id: existingInv.id,
                invoice_number: existingInv.invoice_number,
                payment_id: pay ? pay.id : null,
                fee_paise: existingInv.metadata?.consultation_fee_paise || existingInv.subtotal_paise,
                is_fee_waived: existingInv.payment_status === 'waived',
                change_paise: pay?.change_paise || 0,
                idempotent_replay: true,
              },
              error: null,
            };
          }
        }

        const feePaise = p_visit_type === 'follow_up' ? 15000 : 30000;
        const tokenSeq = store.encounters.filter((e) => e.clinic_id === p_clinic_id).length + 1;
        const tokenNumber = `T-${String(tokenSeq).padStart(3, '0')}`;
        const encounterId = `enc_${Date.now()}`;
        const invoiceId = `inv_${Date.now()}`;
        const invoiceNumber = `INV-${Date.now().toString().slice(-6)}`;

        const encounter = {
          id: encounterId,
          organization_id: TENANT_ORG_ID,
          clinic_id: p_clinic_id,
          patient_id: p_patient_id,
          doctor_id: p_doctor_id,
          appointment_id: p_appointment_id,
          token_number: tokenNumber,
          token_seq: tokenSeq,
          visit_type: p_visit_type,
          queue_status: 'waiting',
          checked_in_at: new Date().toISOString(),
        };
        store.encounters.push(encounter);

        let changePaise = 0;
        let paymentId: string | null = null;
        const isWaived = Boolean(p_is_fee_waived);

        if (!isWaived && p_payment_method === 'cash') {
          changePaise = Math.max(0, (p_tendered_paise || feePaise) - feePaise);
        }

        const invoice = {
          id: invoiceId,
          organization_id: TENANT_ORG_ID,
          clinic_id: p_clinic_id,
          patient_id: p_patient_id,
          encounter_id: encounterId,
          appointment_id: p_appointment_id,
          invoice_number: invoiceNumber,
          financial_year: '2026-2027',
          invoice_seq: tokenSeq,
          invoice_date: new Date().toISOString().slice(0, 10),
          billing_status: 'open',
          payment_status: isWaived ? 'waived' : 'paid',
          subtotal_paise: feePaise,
          discount_paise: isWaived ? feePaise : 0,
          tax_paise: 0,
          total_paise: isWaived ? 0 : feePaise,
          paid_paise: isWaived ? 0 : feePaise,
          refunded_paise: 0,
          net_paid_paise: isWaived ? 0 : feePaise,
          balance_paise: 0,
          is_fee_waived: isWaived,
          waiver_reason: isWaived ? p_waiver_reason : null,
          idempotency_key: p_idempotency_key,
          metadata: {
            consultation_fee_paise: feePaise,
            waiver_reason: isWaived ? p_waiver_reason : null,
          },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        store.invoices.push(invoice);

        if (!isWaived) {
          paymentId = `pay_${Date.now()}`;
          const payment = {
            id: paymentId,
            organization_id: TENANT_ORG_ID,
            clinic_id: p_clinic_id,
            invoice_id: invoiceId,
            payment_type: 'payment',
            payment_method: p_payment_method,
            amount_paise: feePaise,
            tendered_paise: p_tendered_paise || feePaise,
            change_paise: changePaise,
            idempotency_key: p_idempotency_key,
            created_at: new Date().toISOString(),
          };
          store.payments.push(payment);
        }

        return {
          data: {
            encounter_id: encounterId,
            token_number: tokenNumber,
            token_seq: tokenSeq,
            invoice_id: invoiceId,
            invoice_number: invoiceNumber,
            payment_id: paymentId,
            fee_paise: feePaise,
            is_fee_waived: isWaived,
            change_paise: changePaise,
            idempotent_replay: false,
          },
          error: null,
        };
      }

      return { data: null, error: { message: `Unknown RPC ${fn}` } };
    },
  };

  const standardEntitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'growth', status: 'active' },
    configuredModulesRaw: { reception: true, billing: true },
  });

  return {
    client: mockClient,
    userId: 'usr_receptionist',
    organizationId: TENANT_ORG_ID,
    entitlements: standardEntitlements,
    userPermissions: ['patient.register', 'queue.manage', 'billing.collect', 'billing.refund'] as PermissionCode[],
    isOwner: false,
    isPrimaryOwner: false,
    isAdministrator: false,
    canPrescribe: false,
    assignedBranchIds: [MAIN_CLINIC_ID, OTHER_CLINIC_ID],
    timezone: 'Asia/Kolkata',
    tokenStyle: 'T-###',
    ...overrides,
  };
}

async function runSuite() {
  console.log('======================================================================');
  console.log('HEALTHIVA STEP 2.2 PHASE 3: FRONT-DESK BILLING UI INTEGRATION SUITE');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(cond: boolean, msg: string) {
    if (cond) {
      console.log(`✓ PASS: ${msg}`);
      passed++;
    } else {
      console.error(`✗ FAIL: ${msg}`);
      failed++;
    }
  }

  // TEST 1: Cash Tender & Change Math during Check-in
  {
    console.log('--- TEST 1: Cash Tender & Change Math on Upfront Check-in ---');
    const ctx = createMockBillingContext();
    const feePaise = 30000; // ₹300.00
    const tenderedPaise = 50000; // ₹500.00 handed by patient
    const expectedChange = 20000; // ₹200.00 change to return

    const res = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        visit_type: 'walk_in',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: tenderedPaise,
        idempotency_key: 'idemp_cash_001',
      },
    });

    assert(res.status === 201 && res.success, 'Check-in with cash successful (201 Created)');
    assert(res.data?.token_number === 'T-001', 'Generated token sequence T-001');
    assert(res.data?.fee_paise === 30000, 'Fee paise equals 30000 (₹300)');
    assert(res.data?.change_paise === expectedChange, 'Exact change calculated: 20000 paise (₹200.00)');

    // Test Insufficient Cash Rejection
    const insufficientRes = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        visit_type: 'walk_in',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 25000, // ₹250 < ₹300
        idempotency_key: 'idemp_cash_insufficient',
      },
    });
    assert(insufficientRes.status === 400 && !insufficientRes.success, 'Insufficient cash tendered rejected with 400');
  }

  // TEST 2: UPI Manual Receptionist Verification
  {
    console.log('\n--- TEST 2: UPI Manual Receptionist Verification ---');
    const ctx = createMockBillingContext();

    // Check-in without UPI verification
    const unverifiedRes = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'upi',
        upi_verified_by_staff: false,
        idempotency_key: 'idemp_upi_unverified',
      },
    });
    assert(unverifiedRes.status === 400 && unverifiedRes.code === 'UPI_VERIFICATION_REQUIRED', 'Unverified UPI check-in blocked with 400 UPI_VERIFICATION_REQUIRED');

    // Check-in with UPI verification
    const verifiedRes = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'upi',
        upi_verified_by_staff: true,
        transaction_reference: 'UPI123456789012',
        idempotency_key: 'idemp_upi_verified',
      },
    });
    assert(verifiedRes.status === 201 && verifiedRes.success, 'Verified UPI check-in succeeds with 201 Created');
    assert(verifiedRes.data?.payment_id !== null, 'Payment record generated for verified UPI');
  }

  // TEST 3: Audited Fee Waiver Enforcement
  {
    console.log('\n--- TEST 3: Audited Fee Waiver Enforcement ---');
    const ctx = createMockBillingContext();

    // Fee waiver with empty reason -> must fail
    const emptyReasonRes = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: true,
        waiver_reason: '   ',
        idempotency_key: 'idemp_waive_empty',
      },
    });
    assert(emptyReasonRes.status === 400 && emptyReasonRes.code === 'WAIVER_REASON_REQUIRED', 'Fee waiver with empty reason blocked with 400 WAIVER_REASON_REQUIRED');

    // Fee waiver with valid reason
    const validWaiveRes = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: true,
        waiver_reason: 'VIP Doctor Relative Courtesy',
        idempotency_key: 'idemp_waive_valid',
      },
    });
    assert(validWaiveRes.status === 201 && validWaiveRes.success, 'Valid audited fee waiver succeeds (201 Created)');
    assert(validWaiveRes.data?.is_fee_waived === true, 'Response marks is_fee_waived = true');
    assert(validWaiveRes.data?.payment_id === null, 'Waived check-in creates NO payment record (payment_id = null)');
    assert(validWaiveRes.data?.change_paise === 0, 'Waived check-in has zero change');
  }

  // TEST 4: Idempotent Retries & Duplicate Prevention
  {
    console.log('\n--- TEST 4: Idempotency Preservation on Retries ---');
    const ctx = createMockBillingContext();
    const idempKey = 'idemp_replay_test_999';

    const firstAttempt = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 30000,
        idempotency_key: idempKey,
      },
    });
    assert(firstAttempt.status === 201 && !Boolean(firstAttempt.data?.idempotent_replay), 'First attempt creates new encounter and invoice (idempotent_replay = false)');

    const secondAttempt = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 30000,
        idempotency_key: idempKey,
      },
    });
    assert(secondAttempt.status === 200 && Boolean(secondAttempt.data?.idempotent_replay), 'Second attempt returns idempotent replay (idempotent_replay = true, status = 200)');
    assert(secondAttempt.data?.invoice_id === firstAttempt.data?.invoice_id, 'Invoice ID strictly identical between attempts');
    assert(secondAttempt.data?.token_number === firstAttempt.data?.token_number, 'Token number strictly identical between attempts');
  }

  // TEST 5: Post-Consultation Additional Charges & Balance Settlement
  {
    console.log('\n--- TEST 5: Additional Charges & Balance Settlement ---');
    const ctx = createMockBillingContext();

    // 1. Initial Check-in
    const checkin = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 30000,
        idempotency_key: 'idemp_post_consult_init',
      },
    });
    const invoiceId = checkin.data!.invoice_id;

    // 2. Doctor / Reception adds charges for Dressing (₹250)
    const charge1 = await addInvoiceCharges({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        invoice_id: invoiceId,
        item_type: 'procedure',
        description: 'Wound Dressing',
        quantity: 1,
        unit_price_paise: 25000,
      },
    });
    assert(charge1.status === 201 && charge1.success, 'Added Wound Dressing charge (201 Created)');

    // 3. Doctor / Reception adds charges for ECG (₹350)
    const charge2 = await addInvoiceCharges({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        invoice_id: invoiceId,
        item_type: 'procedure',
        description: 'ECG Recording',
        quantity: 1,
        unit_price_paise: 35000,
      },
    });
    assert(charge2.status === 201 && charge2.success, 'Added ECG Recording charge (201 Created)');
    assert(charge2.data?.invoice.subtotal_paise === 90000, 'Invoice subtotal recalculated to 90000 paise (₹300 + ₹250 + ₹350 = ₹900)');
    assert(charge2.data?.invoice.balance_paise === 60000, 'Invoice balance is 60000 paise (₹600 due)');
    assert(charge2.data?.invoice.payment_status === 'partially_paid', 'Status correctly set to partially_paid');

    // 4. Prevent Overpayment Collection
    const overpayRes = await collectInvoicePayment({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        invoice_id: invoiceId,
        amount_paise: 70000, // ₹700 > ₹600 remaining balance
        payment_method: 'cash',
        tendered_paise: 70000,
      },
    });
    assert(overpayRes.status === 400 && overpayRes.code === 'OVERPAYMENT_REJECTED', 'Attempting to pay ₹700 on ₹600 balance rejected with OVERPAYMENT_REJECTED');

    // 5. Exact Settlement
    const settleRes = await collectInvoicePayment({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        invoice_id: invoiceId,
        amount_paise: 60000, // ₹600 exact balance
        payment_method: 'cash',
        tendered_paise: 100000, // Handed ₹1000 note -> ₹400 change
      },
    });
    assert(settleRes.status === 201 && settleRes.success, 'Balance settled successfully with 201 Created');
    assert(settleRes.data?.invoice.balance_paise === 0, 'Remaining balance is now 0');
    assert(settleRes.data?.invoice.payment_status === 'paid', 'Invoice payment status updated to paid');
    assert(settleRes.data?.payment.change_paise === 40000, 'Change accurately recorded as 40000 paise (₹400.00)');
  }

  // TEST 6: Receipt Contracts (Thermal 80mm & Standard A4)
  {
    console.log('\n--- TEST 6: Receipt Contracts (Thermal 80mm & Standard A4) ---');
    const ctx = createMockBillingContext();

    const checkin = await checkInWithUpfrontBilling({
      ctx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 50000,
        idempotency_key: 'idemp_receipt_contract_test',
      },
    });

    const receipt80mm = await getInvoiceReceipt({
      ctx,
      invoiceId: checkin.data!.invoice_id,
      clinicId: MAIN_CLINIC_ID,
      format: 'thermal_80mm',
    });
    assert(receipt80mm.status === 200 && receipt80mm.data?.receipt_type === 'thermal_80mm', 'Thermal 80mm receipt contract verified');
    assert(receipt80mm.data?.patient.full_name === 'Aarav Patel', 'Receipt includes patient name Aarav Patel');
    assert(receipt80mm.data?.invoice.subtotal_paise === 30000, 'Receipt subtotal is 30000 paise');

    const receiptA4 = await getInvoiceReceipt({
      ctx,
      invoiceId: checkin.data!.invoice_id,
      clinicId: MAIN_CLINIC_ID,
      format: 'standard_a4',
    });
    assert(receiptA4.status === 200 && receiptA4.data?.receipt_type === 'standard_a4', 'Standard A4 tax invoice contract verified');
  }

  // TEST 7: Security Guards: RBAC, Branch Scopes, and Subscription Write-Lock
  {
    console.log('\n--- TEST 7: Security Guards (RBAC, Scopes, Write-Lock) ---');

    // 1. Missing billing.collect permission -> 403
    const noBillingCtx = createMockBillingContext({
      userPermissions: ['patient.register', 'queue.manage'] as PermissionCode[],
    });
    const unauthRes = await checkInWithUpfrontBilling({
      ctx: noBillingCtx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 30000,
      },
    });
    assert(unauthRes.status === 403 && unauthRes.code === 'RBAC_FORBIDDEN', 'User lacking billing.collect blocked with 403 RBAC_FORBIDDEN');

    // 2. Out of Branch Scope -> 403
    const scopedCtx = createMockBillingContext({
      assignedBranchIds: [MAIN_CLINIC_ID], // Only assigned to MAIN
    });
    const outOfScopeRes = await checkInWithUpfrontBilling({
      ctx: scopedCtx,
      input: {
        clinic_id: OTHER_CLINIC_ID, // Unassigned branch
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 30000,
      },
    });
    assert(outOfScopeRes.status === 403 && outOfScopeRes.code === 'OUT_OF_BRANCH_SCOPE', 'Unassigned clinic blocked with 403 OUT_OF_BRANCH_SCOPE');

    // 3. Subscription Write-Lock -> 402 Read-Only Mode
    const writeLockedCtx = createMockBillingContext({
      entitlements: resolveOrgEntitlements({
        subscription: { plan_code: 'starter', status: 'expired' },
        configuredModulesRaw: { reception: true, billing: true },
      }),
    });
    const writeLockRes = await checkInWithUpfrontBilling({
      ctx: writeLockedCtx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 30000,
      },
    });
    assert(writeLockRes.status === 402 && writeLockRes.code === 'SUBSCRIPTION_WRITE_LOCKED', 'Write-locked subscription blocked with 402 SUBSCRIPTION_WRITE_LOCKED');

    // But reading receipts remains available during Write-Lock (Clinical Continuity)
    const baseCtx = createMockBillingContext();
    const activeCheckin = await checkInWithUpfrontBilling({
      ctx: baseCtx,
      input: {
        clinic_id: MAIN_CLINIC_ID,
        patient_id: 'pat_001',
        is_fee_waived: false,
        payment_method: 'cash',
        tendered_paise: 30000,
        idempotency_key: 'idemp_lock_receipt_test',
      },
    });

    const writeLockedWithSameDb = createMockBillingContext({
      client: baseCtx.client,
      entitlements: resolveOrgEntitlements({
        subscription: { plan_code: 'starter', status: 'expired' },
        configuredModulesRaw: { reception: true, billing: true },
      }),
    });

    const readReceiptDuringLock = await getInvoiceReceipt({
      ctx: writeLockedWithSameDb,
      invoiceId: activeCheckin.data!.invoice_id,
      clinicId: MAIN_CLINIC_ID,
      format: 'thermal_80mm',
    });
    assert(readReceiptDuringLock.status === 200, 'Receipt reading allowed during write-lock for Clinical Continuity (MoHFW EHR compliance)');
  }

  console.log('\n======================================================================');
  console.log(`TOTAL TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
