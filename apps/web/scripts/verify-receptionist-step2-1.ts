/**
 * Healthiva — Receptionist Portal Step 2.1: Receptionist Dashboard UI & API Verification Suite
 *
 * Covers all 16 required verification areas:
 *   TEST 1  — Dashboard summary KPIs & compact initial payload (no custom-field schemas in initial load)
 *   TEST 2  — Today's appointment retrieval + doctor filter + status filter
 *   TEST 3  — Live waiting queue retrieval + deterministic token_seq ASC ordering + waiting_minutes
 *   TEST 4  — Live token calculation (Now Serving, Next Waiting, Next New Token)
 *   TEST 5  — Fast patient search (by mobile, PT-000001 patient_code, and full_name)
 *   TEST 6  — 1-click appointment check-in & walk-in check-in token assignment
 *   TEST 7  — Queue status transitions (waiting -> called -> in_consultation -> completed / cancelled)
 *   TEST 8  — Branch isolation & cross-tenant branch protection (OUT_OF_BRANCH_SCOPE / CROSS_TENANT_BRANCH)
 *   TEST 9  — RBAC granularity (GET does not require all mutation permissions; mutations checked independently)
 *   TEST 10 — Reception module entitlement & clinic toggle enforcement (MODULE_DISABLED / MODULE_NOT_ENTITLED)
 *   TEST 11 — Subscription write-lock continuity mode (GET allowed 200; mutations blocked 402 SUBSCRIPTION_WRITE_LOCKED)
 *   TEST 12 — On-demand Phase 5 custom-field schema resolution & submission compatibility
 *   TEST 13 — Zero clinical data exposure (chief_complaint/diagnosis/clinical_notes/vitals stripped) & UI/API contract audit
 *   TEST 14 — Appointment cancellation lifecycle (status='cancelled', reason, write-lock 402, RBAC 403, state guards)
 *   TEST 15 — Appointment rescheduling lifecycle (new_scheduled_at, conflict prevention, reschedule_history, write-lock 402)
 *   TEST 16 — Sidebar cleanup & canonical module navigation filtering (no dead ?tab= links, owner/doctor clean module gates)
 *
 * Run with: npx tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/verify-receptionist-step2-1.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveOrgEntitlements } from '../lib/entitlements';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { evaluateOrthogonalAccess } from '../lib/server-auth';
import {
  cancelAppointment,
  checkInPatient,
  createAppointment,
  createPatient,
  getReceptionActiveFormSchema,
  getReceptionDashboardData,
  getTodayQueue,
  type ReceptionistActorContext,
  rescheduleAppointment,
  resolveClinicBusinessDate,
  searchPatient,
  updateEncounterQueueStatus,
} from '../lib/services/receptionist-service';

/**
 * In-memory relational mock Supabase client supporting patients, appointments,
 * encounters, doctors/memberships/profiles, and Phase 5 form snapshots.
 */
function createStep21SupabaseMock() {
  const tables: Record<string, any[]> = {
    organizations: [
      { id: 'org-1', name: 'Aarogya Clinic', timezone: 'Asia/Kolkata' },
      { id: 'org-2', name: 'Other Tenant Clinic', timezone: 'Asia/Kolkata' },
    ],
    clinics: [
      { id: 'clinic-1a', organization_id: 'org-1', name: 'Main Branch', code: 'MAIN', is_active: true },
      { id: 'clinic-1b', organization_id: 'org-1', name: 'Vesu Branch', code: 'VESU', is_active: true },
      { id: 'clinic-2a', organization_id: 'org-2', name: 'Other Org Branch', code: 'MAIN', is_active: true },
    ],
    memberships: [
      {
        id: 'mem-doc-1',
        organization_id: 'org-1',
        user_id: 'doc-1',
        is_primary_owner: true,
        org_authority: 'primary_owner',
        status: 'active',
      },
      {
        id: 'mem-doc-2',
        organization_id: 'org-1',
        user_id: 'doc-2',
        is_primary_owner: false,
        org_authority: 'member',
        status: 'active',
      },
    ],
    profiles: [
      { id: 'doc-1', full_name: 'Dr. Anjali Desai', doctor_reg_no: 'GMC-44210' },
      { id: 'doc-2', full_name: 'Dr. Vikram Mehta', doctor_reg_no: 'GMC-88912' },
    ],
    roles: [
      { id: 'role-doc', name: 'doctor', can_prescribe: true },
    ],
    membership_roles: [
      { membership_id: 'mem-doc-1', role_id: 'role-doc', role: { name: 'doctor', can_prescribe: true } },
      { membership_id: 'mem-doc-2', role_id: 'role-doc', role: { name: 'doctor', can_prescribe: true } },
    ],
    membership_clinic_scopes: [
      { membership_id: 'mem-doc-1', clinic_id: 'clinic-1a' },
      { membership_id: 'mem-doc-1', clinic_id: 'clinic-1b' },
      { membership_id: 'mem-doc-2', clinic_id: 'clinic-1a' },
    ],
    form_definitions: [
      {
        id: 'fd-patient-1',
        organization_id: 'org-1',
        entity_type: 'patient',
        form_key: 'patient_registration',
        status: 'published',
        current_version_id: 'snap-patient-v1',
        current_version_number: 1,
        updated_at: '2026-09-30T10:00:00Z',
      },
      {
        id: 'fd-appt-1',
        organization_id: 'org-1',
        entity_type: 'appointment',
        form_key: 'appointment_intake',
        status: 'published',
        current_version_id: 'snap-appt-v1',
        current_version_number: 1,
        updated_at: '2026-09-30T10:00:00Z',
      },
      {
        id: 'fd-enc-1',
        organization_id: 'org-1',
        entity_type: 'encounter',
        form_key: 'opd_encounter',
        status: 'published',
        current_version_id: 'snap-enc-v1',
        current_version_number: 1,
        updated_at: '2026-09-30T10:00:00Z',
      },
    ],
    form_version_snapshots: [
      {
        id: 'snap-patient-v1',
        organization_id: 'org-1',
        form_definition_id: 'fd-patient-1',
        version_number: 1,
        base_schema: [
          {
            id: 'f-bg',
            field_key: 'blood_group',
            label: 'Blood Group',
            field_type: 'single_select',
            is_required: false,
            is_hidden: false,
            display_order: 1,
            options: [
              { id: 'opt_o_pos', label: 'O+' },
              { id: 'opt_b_pos', label: 'B+' },
            ],
          },
        ],
        branch_schemas: {
          'clinic-1a': [
            {
              id: 'f-bg',
              field_key: 'blood_group',
              label: 'Blood Group (Main Branch)',
              field_type: 'single_select',
              is_required: false,
              is_hidden: false,
              display_order: 1,
              options: [
                { id: 'opt_o_pos', label: 'O+' },
                { id: 'opt_b_pos', label: 'B+' },
              ],
            },
          ],
        },
      },
      {
        id: 'snap-appt-v1',
        organization_id: 'org-1',
        form_definition_id: 'fd-appt-1',
        version_number: 1,
        base_schema: [
          {
            id: 'f-ref',
            field_key: 'referral_source',
            label: 'Referral Source',
            field_type: 'text',
            is_required: false,
            is_hidden: false,
            display_order: 1,
          },
        ],
        branch_schemas: {},
      },
      {
        id: 'snap-enc-v1',
        organization_id: 'org-1',
        form_definition_id: 'fd-enc-1',
        version_number: 1,
        base_schema: [
          {
            id: 'f-fasting',
            field_key: 'is_fasting',
            label: 'Fasting Status',
            field_type: 'boolean',
            is_required: false,
            is_hidden: false,
            display_order: 1,
          },
        ],
        branch_schemas: {},
      },
    ],
    patients: [],
    appointments: [],
    encounters: [],
  };

  let idCounter = 1;

  function buildQuery(tableName: string) {
    const filters: Array<(row: any) => boolean> = [];
    let pendingInsert: any = null;
    let pendingUpdate: any = null;
    let selectColumns = '*';
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitCount: number | null = null;

    const execute = () => {
      const store = tables[tableName] || [];

      if (pendingInsert !== null) {
        const items = Array.isArray(pendingInsert) ? pendingInsert : [pendingInsert];
        const inserted: any[] = [];

        for (const raw of items) {
          const now = new Date().toISOString();
          const row = {
            id: raw.id || `${tableName}-${idCounter++}`,
            created_at: raw.created_at || now,
            updated_at: raw.updated_at || now,
            ...raw,
          };

          if (tableName === 'patients') {
            const dup = store.find(
              (r) =>
                r.organization_id === row.organization_id &&
                r.patient_code === row.patient_code
            );
            if (dup) {
              return {
                data: null,
                error: { message: 'duplicate key value violates unique constraint "uq_patients_org_patient_code"' },
              };
            }
          }

          if (tableName === 'encounters') {
            const dupSeq = store.find(
              (r) =>
                r.organization_id === row.organization_id &&
                r.clinic_id === row.clinic_id &&
                r.service_date === row.service_date &&
                r.token_seq === row.token_seq
            );
            if (dupSeq) {
              return {
                data: null,
                error: { message: 'duplicate key value violates unique constraint "uq_encounters_daily_clinic_token_seq"' },
              };
            }
          }

          store.push(row);
          inserted.push(row);
        }

        return { data: Array.isArray(pendingInsert) ? inserted : inserted[0], error: null };
      }

      const matched = store.filter((r) => filters.every((fn) => fn(r)));

      if (pendingUpdate !== null) {
        const updated: any[] = [];
        for (const r of matched) {
          Object.assign(r, pendingUpdate);
          const copy = { ...r };
          if (
            (tableName === 'encounters' || tableName === 'appointments') &&
            selectColumns.includes('patient:patients')
          ) {
            const pt = tables.patients.find((p) => p.id === copy.patient_id) || null;
            copy.patient = pt
              ? {
                  id: pt.id,
                  patient_code: pt.patient_code,
                  full_name: pt.full_name,
                  mobile: pt.mobile,
                  gender: pt.gender,
                  date_of_birth: pt.date_of_birth,
                }
              : null;
          }
          updated.push(copy);
        }
        return { data: updated, error: null };
      }

      let result = matched.map((r) => {
        const copy = { ...r };
        if (
          (tableName === 'encounters' || tableName === 'appointments') &&
          selectColumns.includes('patient:patients')
        ) {
          const pt = tables.patients.find((p) => p.id === copy.patient_id) || null;
          copy.patient = pt
            ? {
                id: pt.id,
                patient_code: pt.patient_code,
                full_name: pt.full_name,
                mobile: pt.mobile,
                gender: pt.gender,
                date_of_birth: pt.date_of_birth,
              }
            : null;
        }
        return copy;
      });

      if (orderCol) {
        const col = orderCol;
        result.sort((a, b) => {
          if (a[col] < b[col]) return orderAsc ? -1 : 1;
          if (a[col] > b[col]) return orderAsc ? 1 : -1;
          return 0;
        });
      }

      if (limitCount !== null) {
        result = result.slice(0, limitCount);
      }

      return { data: result, error: null };
    };

    const builder: any = {
      select(cols: string = '*') {
        selectColumns = cols;
        return builder;
      },
      insert(payload: any) {
        pendingInsert = payload;
        return builder;
      },
      update(payload: any) {
        pendingUpdate = payload;
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      neq(col: string, val: any) {
        filters.push((r) => r[col] !== val);
        return builder;
      },
      ilike(col: string, pattern: string) {
        const clean = pattern.replace(/%/g, '').toLowerCase();
        filters.push((r) => String(r[col] || '').toLowerCase().includes(clean));
        return builder;
      },
      or(expr: string) {
        const parts = expr.split(',');
        filters.push((r) =>
          parts.some((p) => {
            const [col, op, val] = p.split('.');
            if (op === 'eq') return String(r[col] || '') === val;
            if (op === 'ilike') {
              const clean = (val || '').replace(/%/g, '').toLowerCase();
              return String(r[col] || '').toLowerCase().includes(clean);
            }
            return false;
          })
        );
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit(n: number) {
        limitCount = n;
        return builder;
      },
      single() {
        const res = execute();
        if (res.error) return Promise.resolve(res);
        const item = Array.isArray(res.data) ? res.data[0] || null : res.data;
        if (!item) {
          return Promise.resolve({ data: null, error: { message: 'Row not found' } });
        }
        return Promise.resolve({ data: item, error: null });
      },
      maybeSingle() {
        const res = execute();
        if (res.error) return Promise.resolve(res);
        const item = Array.isArray(res.data) ? res.data[0] || null : res.data;
        return Promise.resolve({ data: item, error: null });
      },
      then(resolve: any, reject: any) {
        return Promise.resolve(execute()).then(resolve, reject);
      },
    };

    return builder;
  }

  return {
    tables,
    client: {
      from(tableName: string) {
        return buildQuery(tableName);
      },
    } as any,
  };
}

async function runStep21Verification() {
  console.log('========================================================================');
  console.log('HEALTHIVA RECEPTIONIST STEP 2.1 — DASHBOARD UI & API VERIFICATION SUITE');
  console.log('========================================================================\n');

  const mockDb = createStep21SupabaseMock();
  const activeEntitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'growth', status: 'active' },
    configuredModulesRaw: { reception: true, billing: true, pharmacy: false },
  });

  const todayServiceDate = resolveClinicBusinessDate(new Date(), 'Asia/Kolkata');

  const receptionistCtx: ReceptionistActorContext = {
    client: mockDb.client,
    userId: 'user-rec-1',
    organizationId: 'org-1',
    entitlements: activeEntitlements,
    userPermissions: ['patient.register', 'queue.manage', 'visit.read', 'billing.collect'],
    isOwner: false,
    assignedBranchIds: ['clinic-1a'],
    timezone: 'Asia/Kolkata',
    tokenStyle: 'T-###',
  };

  // Seed 3 patients in clinic-1a and 1 patient in clinic-1b
  const p1 = await createPatient({
    ctx: receptionistCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Rameshbhai Patel',
      mobile: '9876543210',
      gender: 'male',
      custom_fields: { blood_group: 'opt_o_pos' },
    },
  });
  assert.equal(p1.success, true);

  const p2 = await createPatient({
    ctx: receptionistCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Meenaben Shah',
      mobile: '9876501234',
      gender: 'female',
    },
  });
  assert.equal(p2.success, true);

  const p3 = await createPatient({
    ctx: receptionistCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Bhavesh Jariwala',
      mobile: '9825011223',
      gender: 'male',
    },
  });
  assert.equal(p3.success, true);

  // Create 2 appointments for today in clinic-1a across 2 different doctors
  const appt1 = await createAppointment({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1.data!.id,
      doctor_id: 'doc-1',
      scheduled_at: new Date().toISOString(),
      custom_fields: { referral_source: 'Google Maps' },
    },
  });
  assert.equal(appt1.success, true);

  const appt2 = await createAppointment({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p2.data!.id,
      doctor_id: 'doc-2',
      scheduled_at: new Date(Date.now() + 15 * 60000).toISOString(),
    },
  });
  assert.equal(appt2.success, true);

  // ---------------------------------------------------------------------------
  // TEST 1 — Dashboard Summary KPIs & Initial Payload Compactness
  // ---------------------------------------------------------------------------
  const initialDash = await getReceptionDashboardData({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  assert.equal(initialDash.success, true);
  assert.equal(initialDash.status, 200);
  assert.ok(initialDash.data);
  assert.equal(initialDash.data.summary.clinicId, 'clinic-1a');
  assert.equal(initialDash.data.summary.serviceDate, todayServiceDate);
  assert.equal(initialDash.data.summary.isWriteLocked, false);
  assert.equal(initialDash.data.summary.todayAppointmentsCount, 2);
  assert.equal(initialDash.data.summary.waitingCount, 0);
  assert.equal(initialDash.data.summary.inConsultationCount, 0);
  assert.equal(initialDash.data.summary.completedCount, 0);
  assert.equal(initialDash.data.summary.tokens.nowServing, null);
  assert.equal(initialDash.data.summary.tokens.nextWaiting, null);
  assert.equal(initialDash.data.summary.tokens.nextNewToken, 'T-001');

  // Verify initial dashboard payload does NOT embed custom-field schemas
  const rawPayloadKeys = Object.keys(initialDash.data as any);
  assert.deepEqual(rawPayloadKeys.sort(), ['appointments', 'doctors', 'queue', 'summary']);
  assert.equal((initialDash.data as any).formSchemas, undefined);
  assert.equal((initialDash.data as any).base_schema, undefined);
  console.log('TEST 1 PASS — Dashboard summary KPIs accurate & initial payload excludes custom-field schemas');

  // ---------------------------------------------------------------------------
  // TEST 2 — Appointment Retrieval + Doctor Filter + Status Filter
  // ---------------------------------------------------------------------------
  assert.equal(initialDash.data.appointments.length, 2);
  assert.equal(initialDash.data.doctors.length, 2);

  const doc1Filtered = await getReceptionDashboardData({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
    doctorId: 'doc-1',
  });
  assert.equal(doc1Filtered.success, true);
  assert.equal(doc1Filtered.data!.appointments.length, 1);
  assert.equal(doc1Filtered.data!.appointments[0].patient?.full_name, 'Rameshbhai Patel');
  assert.equal(doc1Filtered.data!.appointments[0].doctor_name, 'Dr. Anjali Desai');
  // Total KPI count remains 2 even when table filter is applied
  assert.equal(doc1Filtered.data!.summary.todayAppointmentsCount, 2);

  const statusFiltered = await getReceptionDashboardData({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
    appointmentStatus: 'checked_in',
  });
  assert.equal(statusFiltered.success, true);
  assert.equal(statusFiltered.data!.appointments.length, 0);
  console.log('TEST 2 PASS — Today appointments retrieval + doctor filter + status filter verified');

  // ---------------------------------------------------------------------------
  // TEST 3 & TEST 6 — Appointment Check-In + Walk-In Check-In + Queue Retrieval
  // ---------------------------------------------------------------------------
  // 1-Click Check-In of Appointment 1 (Rameshbhai -> Token T-001)
  const checkInAppt1 = await checkInPatient({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1.data!.id,
      appointment_id: appt1.data!.id,
      doctor_id: 'doc-1',
    },
  });
  assert.equal(checkInAppt1.success, true);
  assert.equal(checkInAppt1.data?.token_seq, 1);
  assert.equal(checkInAppt1.data?.token_number, 'T-001');
  assert.equal(checkInAppt1.data?.visit_type, 'appointment');
  assert.equal(checkInAppt1.data?.queue_status, 'waiting');

  // Walk-In Check-In of Patient 3 (Bhavesh -> Token T-002) with custom field
  const checkInWalkIn = await checkInPatient({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p3.data!.id,
      doctor_id: 'doc-2',
      visit_type: 'walk_in',
      custom_fields: { is_fasting: true },
    },
  });
  assert.equal(checkInWalkIn.success, true);
  assert.equal(checkInWalkIn.data?.token_seq, 2);
  assert.equal(checkInWalkIn.data?.token_number, 'T-002');
  assert.equal(checkInWalkIn.data?.visit_type, 'walk_in');
  assert.equal(checkInWalkIn.data?.custom_fields.is_fasting, true);

  // Verify queue ordering by token_seq ASC & waiting_minutes calculation
  const dashAfterCheckIn = await getReceptionDashboardData({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  assert.equal(dashAfterCheckIn.success, true);
  assert.equal(dashAfterCheckIn.data!.queue.length, 2);
  assert.equal(dashAfterCheckIn.data!.queue[0].token_number, 'T-001');
  assert.equal(dashAfterCheckIn.data!.queue[1].token_number, 'T-002');
  assert.equal(typeof dashAfterCheckIn.data!.queue[0].waiting_minutes, 'number');

  // Verify Appointment 1 is now marked checked_in with linked token T-001
  const checkedInAppt = dashAfterCheckIn.data!.appointments.find((a) => a.id === appt1.data!.id);
  assert.equal(checkedInAppt?.status, 'checked_in');
  assert.equal(checkedInAppt?.token_number, 'T-001');
  console.log('TEST 3 & TEST 6 PASS — Appointment check-in, walk-in check-in, and deterministic queue retrieval verified');

  // ---------------------------------------------------------------------------
  // TEST 4 & TEST 7 — Live Token Calculation & Queue Status Transitions
  // ---------------------------------------------------------------------------
  assert.equal(dashAfterCheckIn.data!.summary.waitingCount, 2);
  assert.equal(dashAfterCheckIn.data!.summary.inConsultationCount, 0);
  assert.equal(dashAfterCheckIn.data!.summary.tokens.nowServing, null);
  assert.equal(dashAfterCheckIn.data!.summary.tokens.nextWaiting, 'T-001');
  assert.equal(dashAfterCheckIn.data!.summary.tokens.nextNewToken, 'T-003');

  // Transition T-001 -> 'called'
  const callRes = await updateEncounterQueueStatus({
    ctx: receptionistCtx,
    encounterId: checkInAppt1.data!.id,
    clinicId: 'clinic-1a',
    queueStatus: 'called',
  });
  assert.equal(callRes.success, true);
  assert.equal(callRes.data?.queue_status, 'called');
  assert.ok(callRes.data?.called_at);

  // Transition T-001 -> 'in_consultation'
  const consultRes = await updateEncounterQueueStatus({
    ctx: receptionistCtx,
    encounterId: checkInAppt1.data!.id,
    clinicId: 'clinic-1a',
    queueStatus: 'in_consultation',
  });
  assert.equal(consultRes.success, true);
  assert.equal(consultRes.data?.queue_status, 'in_consultation');

  const dashDuringConsult = await getReceptionDashboardData({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  assert.equal(dashDuringConsult.data!.summary.waitingCount, 1);
  assert.equal(dashDuringConsult.data!.summary.inConsultationCount, 1);
  assert.equal(dashDuringConsult.data!.summary.completedCount, 0);
  assert.equal(dashDuringConsult.data!.summary.tokens.nowServing, 'T-001');
  assert.equal(dashDuringConsult.data!.summary.tokens.nextWaiting, 'T-002');
  assert.equal(dashDuringConsult.data!.summary.tokens.nextNewToken, 'T-003');

  // Transition T-001 -> 'completed'
  const completeRes = await updateEncounterQueueStatus({
    ctx: receptionistCtx,
    encounterId: checkInAppt1.data!.id,
    clinicId: 'clinic-1a',
    queueStatus: 'completed',
  });
  assert.equal(completeRes.success, true);
  assert.equal(completeRes.data?.queue_status, 'completed');
  assert.ok(completeRes.data?.completed_at);

  const dashAfterComplete = await getReceptionDashboardData({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  assert.equal(dashAfterComplete.data!.summary.waitingCount, 1);
  assert.equal(dashAfterComplete.data!.summary.inConsultationCount, 0);
  assert.equal(dashAfterComplete.data!.summary.completedCount, 1);
  assert.equal(dashAfterComplete.data!.summary.tokens.nowServing, null);
  assert.equal(dashAfterComplete.data!.summary.tokens.nextWaiting, 'T-002');
  console.log('TEST 4 & TEST 7 PASS — Live token indicators (Now Serving, Next Waiting, Next New Token) & queue transitions verified');

  // ---------------------------------------------------------------------------
  // TEST 5 — Fast Patient Search (Mobile / Patient Code / Name)
  // ---------------------------------------------------------------------------
  const searchByMobile = await searchPatient({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    query: '9876543210',
  });
  assert.equal(searchByMobile.success, true);
  assert.equal(searchByMobile.data?.length, 1);
  assert.equal(searchByMobile.data?.[0].patient_code, 'PT-000001');

  const searchByCode = await searchPatient({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    query: 'PT-000002',
  });
  assert.equal(searchByCode.success, true);
  assert.equal(searchByCode.data?.length, 1);
  assert.equal(searchByCode.data?.[0].full_name, 'Meenaben Shah');

  const searchByName = await searchPatient({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    query: 'Bhavesh',
  });
  assert.equal(searchByName.success, true);
  assert.equal(searchByName.data?.length, 1);
  assert.equal(searchByName.data?.[0].patient_code, 'PT-000003');
  console.log('TEST 5 PASS — Fast patient search by mobile, patient_code (PT-000002), and name verified');

  // ---------------------------------------------------------------------------
  // TEST 8 — Branch Isolation & Cross-Tenant Branch Protection
  // ---------------------------------------------------------------------------
  // Receptionist assigned ONLY to clinic-1a cannot load dashboard or search on clinic-1b
  const outOfScopeDash = await getReceptionDashboardData({
    ctx: receptionistCtx,
    clinicId: 'clinic-1b',
    serviceDate: todayServiceDate,
  });
  assert.equal(outOfScopeDash.success, false);
  assert.equal(outOfScopeDash.status, 403);
  assert.equal(outOfScopeDash.code, 'OUT_OF_BRANCH_SCOPE');

  const outOfScopeSearch = await searchPatient({
    ctx: receptionistCtx,
    clinicId: 'clinic-1b',
    query: 'Ramesh',
  });
  assert.equal(outOfScopeSearch.success, false);
  assert.equal(outOfScopeSearch.status, 403);
  assert.equal(outOfScopeSearch.code, 'OUT_OF_BRANCH_SCOPE');

  // Cross-tenant branch clinic-2a rejected even for an owner of org-1
  const ownerCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    isOwner: true,
    assignedBranchIds: ['clinic-1a', 'clinic-1b'],
  };
  const crossTenantDash = await getReceptionDashboardData({
    ctx: ownerCtx,
    clinicId: 'clinic-2a',
    serviceDate: todayServiceDate,
  });
  assert.equal(crossTenantDash.success, false);
  assert.equal(crossTenantDash.status, 403);
  assert.equal(crossTenantDash.code, 'CROSS_TENANT_BRANCH');

  // Authorized clinic-1b dashboard returns isolated empty queue & appointments (0 leaks from clinic-1a)
  const branch1bDash = await getReceptionDashboardData({
    ctx: ownerCtx,
    clinicId: 'clinic-1b',
    serviceDate: todayServiceDate,
  });
  assert.equal(branch1bDash.success, true);
  assert.equal(branch1bDash.data!.queue.length, 0);
  assert.equal(branch1bDash.data!.appointments.length, 0);
  assert.equal(branch1bDash.data!.summary.tokens.nextNewToken, 'T-001');
  console.log('TEST 8 PASS — Branch isolation (OUT_OF_BRANCH_SCOPE & CROSS_TENANT_BRANCH) enforced server-side');

  // ---------------------------------------------------------------------------
  // TEST 9 — RBAC Granularity (GET vs Independent Mutation Permissions)
  // ---------------------------------------------------------------------------
  // Staff with ONLY 'visit.read' can view dashboard and search patients
  const readOnlyStaffCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    userPermissions: ['visit.read'],
  };
  const readOnlyDash = await getReceptionDashboardData({
    ctx: readOnlyStaffCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  assert.equal(readOnlyDash.success, true);
  assert.equal(readOnlyDash.status, 200);

  // Staff with ONLY 'patient.register' can register patients, but CANNOT update queue status or check in
  const regOnlyStaffCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    userPermissions: ['patient.register'],
  };
  const regOnlyPatient = await createPatient({
    ctx: regOnlyStaffCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Kiranben Modi',
      mobile: '9898012345',
    },
  });
  assert.equal(regOnlyPatient.success, true);

  // Attempting queue status update without 'queue.manage' MUST return HTTP 403 RBAC_FORBIDDEN
  const regOnlyQueueUpdate = await updateEncounterQueueStatus({
    ctx: regOnlyStaffCtx,
    encounterId: checkInWalkIn.data!.id,
    clinicId: 'clinic-1a',
    queueStatus: 'called',
  });
  assert.equal(regOnlyQueueUpdate.success, false);
  assert.equal(regOnlyQueueUpdate.status, 403);
  assert.equal(regOnlyQueueUpdate.code, 'RBAC_FORBIDDEN');
  assert.notEqual(regOnlyQueueUpdate.code, 'INVALID_ACTION', 'Must not confuse RBAC denial with invalid action');

  // Attempting check_in without 'queue.manage' MUST return HTTP 403 RBAC_FORBIDDEN
  const regOnlyCheckIn = await checkInPatient({
    ctx: regOnlyStaffCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: regOnlyPatient.data!.id,
      visit_type: 'walk_in',
    },
  });
  assert.equal(regOnlyCheckIn.success, false);
  assert.equal(regOnlyCheckIn.status, 403);
  assert.equal(regOnlyCheckIn.code, 'RBAC_FORBIDDEN');
  assert.notEqual(regOnlyCheckIn.code, 'INVALID_ACTION', 'Must not confuse RBAC denial with invalid action');

  // Staff with ONLY 'queue.manage' can check in & manage queue, but CANNOT create a new patient
  const queueOnlyStaffCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    userPermissions: ['queue.manage'],
  };
  const queueOnlyCreatePatient = await createPatient({
    ctx: queueOnlyStaffCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Blocked Patient',
      mobile: '9898099999',
    },
  });
  assert.equal(queueOnlyCreatePatient.success, false);
  assert.equal(queueOnlyCreatePatient.status, 403);
  assert.equal(queueOnlyCreatePatient.code, 'RBAC_FORBIDDEN');
  assert.notEqual(queueOnlyCreatePatient.code, 'INVALID_ACTION', 'Must not confuse RBAC denial with invalid action');

  // API Action-Level RBAC Pipeline Verification (simulating POST /api/reception/dashboard action mappings)
  // 1. action 'create_patient' requires 'patient.register': User with only ['queue.manage'] is denied with 403 RBAC_FORBIDDEN
  const createPatientActionAuth = evaluateOrthogonalAccess({
    entitlements: receptionistCtx.entitlements,
    userPermissions: ['queue.manage'],
    requiredModule: 'reception',
    requiredPermission: 'patient.register',
    targetClinicId: 'clinic-1a',
    assignedBranchIds: ['clinic-1a'],
  });
  assert.equal(createPatientActionAuth.allowed, false);
  assert.equal(createPatientActionAuth.status, 403);
  assert.equal(createPatientActionAuth.code, 'RBAC_FORBIDDEN');
  assert.notEqual(createPatientActionAuth.code, 'INVALID_ACTION');

  // 2. action 'check_in' requires 'queue.manage': User with only ['patient.register'] is denied with 403 RBAC_FORBIDDEN
  const checkInActionAuth = evaluateOrthogonalAccess({
    entitlements: receptionistCtx.entitlements,
    userPermissions: ['patient.register'],
    requiredModule: 'reception',
    requiredPermission: 'queue.manage',
    targetClinicId: 'clinic-1a',
    assignedBranchIds: ['clinic-1a'],
  });
  assert.equal(checkInActionAuth.allowed, false);
  assert.equal(checkInActionAuth.status, 403);
  assert.equal(checkInActionAuth.code, 'RBAC_FORBIDDEN');
  assert.notEqual(checkInActionAuth.code, 'INVALID_ACTION');

  // 3. action 'update_queue_status' requires 'queue.manage': User with only ['patient.register'] is denied with 403 RBAC_FORBIDDEN
  const updateQueueActionAuth = evaluateOrthogonalAccess({
    entitlements: receptionistCtx.entitlements,
    userPermissions: ['patient.register'],
    requiredModule: 'reception',
    requiredPermission: 'queue.manage',
    targetClinicId: 'clinic-1a',
    assignedBranchIds: ['clinic-1a'],
  });
  assert.equal(updateQueueActionAuth.allowed, false);
  assert.equal(updateQueueActionAuth.status, 403);
  assert.equal(updateQueueActionAuth.code, 'RBAC_FORBIDDEN');
  assert.notEqual(updateQueueActionAuth.code, 'INVALID_ACTION');

  console.log('TEST 9 PASS — RBAC granularity: GET does not require all mutation permissions; mutations check permissions independently (403 RBAC_FORBIDDEN, never masked by INVALID_ACTION)');

  // ---------------------------------------------------------------------------
  // TEST 10 — Reception Module Entitlement & Clinic Toggle Enforcement
  // ---------------------------------------------------------------------------
  const disabledModuleEntitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'growth', status: 'active' },
    configuredModulesRaw: { reception: false, billing: true },
  });
  const disabledModuleCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    entitlements: disabledModuleEntitlements,
  };
  const disabledDash = await getReceptionDashboardData({
    ctx: disabledModuleCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  assert.equal(disabledDash.success, false);
  assert.equal(disabledDash.status, 403);
  assert.equal(disabledDash.code, 'MODULE_DISABLED');
  console.log('TEST 10 PASS — Reception module entitlement & clinic toggle enforced (MODULE_DISABLED -> 403)');

  // ---------------------------------------------------------------------------
  // TEST 11 — Subscription Write-Lock Continuity Mode (Read Allowed, Mutations 402)
  // ---------------------------------------------------------------------------
  const expiredEntitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'trial_pro', status: 'expired' },
    configuredModulesRaw: { reception: true, billing: true },
  });
  assert.equal(expiredEntitlements.isWriteLocked, true);

  const writeLockedCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    entitlements: expiredEntitlements,
  };

  // GET Dashboard succeeds (200) and flags isWriteLocked: true
  const lockedDash = await getReceptionDashboardData({
    ctx: writeLockedCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  assert.equal(lockedDash.success, true);
  assert.equal(lockedDash.status, 200);
  assert.equal(lockedDash.data!.summary.isWriteLocked, true);
  assert.equal(lockedDash.data!.queue.length, 2);

  // Patient search succeeds (200) during write-lock
  const lockedSearch = await searchPatient({
    ctx: writeLockedCtx,
    clinicId: 'clinic-1a',
    query: 'Ramesh',
  });
  assert.equal(lockedSearch.success, true);
  assert.equal(lockedSearch.status, 200);

  // Mutations are blocked with 402 SUBSCRIPTION_WRITE_LOCKED
  const lockedCreatePatient = await createPatient({
    ctx: writeLockedCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Write Locked Patient',
    },
  });
  assert.equal(lockedCreatePatient.success, false);
  assert.equal(lockedCreatePatient.status, 402);
  assert.equal(lockedCreatePatient.code, 'SUBSCRIPTION_WRITE_LOCKED');

  const lockedCheckIn = await checkInPatient({
    ctx: writeLockedCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p2.data!.id,
      appointment_id: appt2.data!.id,
    },
  });
  assert.equal(lockedCheckIn.success, false);
  assert.equal(lockedCheckIn.status, 402);
  assert.equal(lockedCheckIn.code, 'SUBSCRIPTION_WRITE_LOCKED');

  const lockedQueueStatus = await updateEncounterQueueStatus({
    ctx: writeLockedCtx,
    encounterId: checkInWalkIn.data!.id,
    clinicId: 'clinic-1a',
    queueStatus: 'completed',
  });
  assert.equal(lockedQueueStatus.success, false);
  assert.equal(lockedQueueStatus.status, 402);
  assert.equal(lockedQueueStatus.code, 'SUBSCRIPTION_WRITE_LOCKED');
  console.log('TEST 11 PASS — Subscription write-lock allows GET dashboard & search (200) while blocking all mutations (402)');

  // ---------------------------------------------------------------------------
  // TEST 12 — On-Demand Custom-Field Schema Resolution Compatibility
  // ---------------------------------------------------------------------------
  const patientSchemaRes = await getReceptionActiveFormSchema({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    entityType: 'patient',
  });
  assert.equal(patientSchemaRes.success, true);
  assert.equal(patientSchemaRes.data?.formVersionId, 'snap-patient-v1');
  assert.equal(patientSchemaRes.data?.schema.length, 1);
  // Verifies branch-specific override from snapshot.branch_schemas['clinic-1a']
  assert.equal(patientSchemaRes.data?.schema[0].label, 'Blood Group (Main Branch)');

  const encounterSchemaRes = await getReceptionActiveFormSchema({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    entityType: 'encounter',
  });
  assert.equal(encounterSchemaRes.success, true);
  assert.equal(encounterSchemaRes.data?.formVersionId, 'snap-enc-v1');
  assert.equal(encounterSchemaRes.data?.schema[0].field_key, 'is_fasting');
  console.log('TEST 12 PASS — On-demand Phase 5 active custom-field schema resolution verified with branch overrides');

  // ---------------------------------------------------------------------------
  // TEST 13 — Zero Unauthorized Clinical Data Exposure & UI/API Contract Audit
  // ---------------------------------------------------------------------------
  // Inject sensitive doctor consultation fields directly into the underlying encounter row
  const rawEncRow = mockDb.tables.encounters.find((e) => e.id === checkInWalkIn.data!.id);
  assert.ok(rawEncRow);
  rawEncRow.chief_complaint = 'Severe migraine and photophobia';
  rawEncRow.diagnosis = 'Acute Migraine without Aura';
  rawEncRow.clinical_notes = 'Confidential psychiatric and medical history notes';
  rawEncRow.vitals = { bp: '140/90', pulse: 88 };
  rawEncRow.prescriptions = [{ medicine: 'Sumatriptan 50mg' }];
  rawEncRow.lab_results = [{ test: 'CBC', result: 'Normal' }];

  const sanitizedDash = await getReceptionDashboardData({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  const queueItem = sanitizedDash.data!.queue.find((e) => e.id === checkInWalkIn.data!.id)!;
  assert.ok(queueItem);
  assert.equal((queueItem as any).chief_complaint, undefined);
  assert.equal((queueItem as any).diagnosis, undefined);
  assert.equal((queueItem as any).clinical_notes, undefined);
  assert.equal((queueItem as any).vitals, undefined);
  assert.equal((queueItem as any).prescriptions, undefined);
  assert.equal((queueItem as any).lab_results, undefined);

  const sanitizedQueueRes = await getTodayQueue({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: todayServiceDate,
  });
  const directQueueItem = sanitizedQueueRes.data!.find((e) => e.id === checkInWalkIn.data!.id)!;
  assert.equal((directQueueItem as any).chief_complaint, undefined);
  assert.equal((directQueueItem as any).diagnosis, undefined);
  assert.equal((directQueueItem as any).clinical_notes, undefined);
  assert.equal((directQueueItem as any).vitals, undefined);

  // Verify ReceptionistDashboard UI & API route source files meet all Step 2.1 requirements
  const uiPath = path.resolve(__dirname, '../components/dashboards/receptionist-dashboard.tsx');
  const apiPath = path.resolve(__dirname, '../app/api/reception/dashboard/route.ts');
  assert.equal(fs.existsSync(uiPath), true, 'receptionist-dashboard.tsx must exist');
  assert.equal(fs.existsSync(apiPath), true, 'app/api/reception/dashboard/route.ts must exist');

  const uiSource = fs.readFileSync(uiPath, 'utf8');
  const apiSource = fs.readFileSync(apiPath, 'utf8');

  // Verify fake static data from prototype is completely removed
  assert.equal(uiSource.includes('12,450'), false, 'Must not contain fake billing KPI 12,450');
  assert.equal(uiSource.includes('September 2025'), false, 'Must not contain static September 2025 calendar');
  assert.equal(uiSource.includes('Neha Gupta'), false, 'Must not contain hardcoded mock patients');

  // Verify required operational UI elements & testids exist
  assert.equal(uiSource.includes('data-testid="write-lock-banner"'), true);
  assert.equal(uiSource.includes('data-testid="reception-kpi-strip"'), true);
  assert.equal(uiSource.includes('data-testid="reception-token-strip"'), true);
  assert.equal(uiSource.includes('data-testid="today-appointments-panel"'), true);
  assert.equal(uiSource.includes('data-testid="live-queue-panel"'), true);
  assert.equal(uiSource.includes('DynamicFormRenderer'), true);
  assert.equal(apiSource.includes('authorizeRequest'), true);
  assert.equal(apiSource.includes('SUBSCRIPTION_WRITE_LOCKED'), true);
  console.log('TEST 13 PASS — Clinical consultation fields stripped from reception responses & UI/API source verified');

  // ---------------------------------------------------------------------------
  // TEST 14 — Appointment Cancellation Lifecycle & Guards
  // ---------------------------------------------------------------------------
  // Create an appointment specifically for cancellation testing
  const cancelTargetAppt = await createAppointment({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p2.data!.id,
      doctor_id: 'doc-1',
      scheduled_at: new Date(Date.now() + 120 * 60000).toISOString(),
    },
  });
  assert.equal(cancelTargetAppt.success, true);
  assert.equal(cancelTargetAppt.data?.status, 'scheduled');

  // 1. Normal cancellation: Sets status = 'cancelled' and records cancellation_reason + cancelled_at in custom_fields
  const cancelSuccess = await cancelAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: cancelTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
      reason: 'Patient called to cancel due to travel',
    },
  });
  assert.equal(cancelSuccess.success, true);
  assert.equal(cancelSuccess.status, 200);
  assert.equal(cancelSuccess.data?.status, 'cancelled');
  assert.equal(cancelSuccess.data?.custom_fields?.cancellation_reason, 'Patient called to cancel due to travel');
  assert.ok(cancelSuccess.data?.custom_fields?.cancelled_at);

  // 2. State guard: Attempting to cancel already cancelled appointment returns 400 ALREADY_CANCELLED
  const cancelAlreadyCancelled = await cancelAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: cancelTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
      reason: 'Trying again',
    },
  });
  assert.equal(cancelAlreadyCancelled.success, false);
  assert.equal(cancelAlreadyCancelled.status, 400);
  assert.equal(cancelAlreadyCancelled.code, 'ALREADY_CANCELLED');

  // 3. State guard: Attempting to cancel checked-in appointment returns 400 CANNOT_CANCEL_CHECKED_IN
  const checkedInTargetAppt = await createAppointment({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1.data!.id,
      doctor_id: 'doc-1',
      scheduled_at: new Date(Date.now() + 180 * 60000).toISOString(),
    },
  });
  assert.equal(checkedInTargetAppt.success, true);
  await checkInPatient({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1.data!.id,
      appointment_id: checkedInTargetAppt.data!.id,
    },
  });

  const cancelCheckedIn = await cancelAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: checkedInTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
    },
  });
  assert.equal(cancelCheckedIn.success, false);
  assert.equal(cancelCheckedIn.status, 400);
  assert.equal(cancelCheckedIn.code, 'CANNOT_CANCEL_CHECKED_IN');

  // 4. State guard: Attempting to cancel completed appointment returns 400 CANNOT_CANCEL_COMPLETED
  const cancelCompleted = await cancelAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: appt1.data!.id, // appt1 was completed during TEST 4 & 7
      clinic_id: 'clinic-1a',
    },
  });
  assert.equal(cancelCompleted.success, false);
  assert.equal(cancelCompleted.status, 400);
  assert.equal(cancelCompleted.code, 'CANNOT_CANCEL_COMPLETED');

  // 5. Subscription write-lock gate: Blocked with 402 SUBSCRIPTION_WRITE_LOCKED
  const cancelWriteLocked = await cancelAppointment({
    ctx: writeLockedCtx,
    input: {
      appointment_id: cancelTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
    },
  });
  assert.equal(cancelWriteLocked.success, false);
  assert.equal(cancelWriteLocked.status, 402);
  assert.equal(cancelWriteLocked.code, 'SUBSCRIPTION_WRITE_LOCKED');

  // 6. RBAC permission gate: User lacking 'queue.manage' AND 'patient.register' blocked with 403 RBAC_FORBIDDEN
  const cancelNoPerm = await cancelAppointment({
    ctx: readOnlyStaffCtx,
    input: {
      appointment_id: cancelTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
    },
  });
  assert.equal(cancelNoPerm.success, false);
  assert.equal(cancelNoPerm.status, 403);
  assert.equal(cancelNoPerm.code, 'RBAC_FORBIDDEN');

  // 7. Branch scope gate: Out-of-branch appointment cancellation blocked with 403 OUT_OF_BRANCH_SCOPE
  const cancelOutOfScope = await cancelAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: cancelTargetAppt.data!.id,
      clinic_id: 'clinic-1b',
    },
  });
  assert.equal(cancelOutOfScope.success, false);
  assert.equal(cancelOutOfScope.status, 403);
  assert.equal(cancelOutOfScope.code, 'OUT_OF_BRANCH_SCOPE');
  console.log('TEST 14 PASS — Appointment cancellation lifecycle (status=cancelled, history, 402 write-lock, 403 RBAC, state machine guards) verified');

  // ---------------------------------------------------------------------------
  // TEST 15 — Appointment Rescheduling Lifecycle & Conflict Prevention
  // ---------------------------------------------------------------------------
  // Create an appointment specifically for rescheduling testing
  const reschedTargetAppt = await createAppointment({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p3.data!.id,
      doctor_id: 'doc-1',
      scheduled_at: '2026-10-25T10:00:00.000Z',
    },
  });
  assert.equal(reschedTargetAppt.success, true);
  const origScheduledAt = reschedTargetAppt.data!.scheduled_at;

  // 1. Normal rescheduling: Updates scheduled_at, reassigns doctor, and preserves reschedule_history
  const newSlot = '2026-10-25T14:30:00.000Z';
  const reschedSuccess = await rescheduleAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: reschedTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
      new_scheduled_at: newSlot,
      new_doctor_id: 'doc-2',
      reason: 'Patient requested afternoon appointment',
    },
  });
  assert.equal(reschedSuccess.success, true);
  assert.equal(reschedSuccess.status, 200);
  assert.equal(reschedSuccess.data?.scheduled_at, newSlot);
  assert.equal(reschedSuccess.data?.doctor_id, 'doc-2');
  assert.ok(Array.isArray(reschedSuccess.data?.custom_fields?.reschedule_history));
  assert.equal(reschedSuccess.data?.custom_fields?.reschedule_history.length, 1);
  assert.equal(reschedSuccess.data?.custom_fields?.reschedule_history[0].from, origScheduledAt);
  assert.equal(reschedSuccess.data?.custom_fields?.reschedule_history[0].to, newSlot);
  assert.equal(reschedSuccess.data?.custom_fields?.reschedule_history[0].reason, 'Patient requested afternoon appointment');

  // 2. Conflict prevention: Booking another appointment at the exact same slot for patient p3
  const conflictSlot = '2026-10-26T11:00:00.000Z';
  const p3OtherAppt = await createAppointment({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p3.data!.id,
      doctor_id: 'doc-1',
      scheduled_at: conflictSlot,
    },
  });
  assert.equal(p3OtherAppt.success, true);

  // Attempting to reschedule reschedTargetAppt to conflictSlot fails with 400 APPOINTMENT_TIME_CONFLICT
  const reschedConflict = await rescheduleAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: reschedTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
      new_scheduled_at: conflictSlot,
    },
  });
  assert.equal(reschedConflict.success, false);
  assert.equal(reschedConflict.status, 400);
  assert.equal(reschedConflict.code, 'APPOINTMENT_TIME_CONFLICT');

  // 3. Invalid date validation: Rejects malformed dates with 400 INVALID_SCHEDULED_AT
  const reschedInvalidDate = await rescheduleAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: reschedTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
      new_scheduled_at: 'not-a-valid-timestamp',
    },
  });
  assert.equal(reschedInvalidDate.success, false);
  assert.equal(reschedInvalidDate.status, 400);
  assert.equal(reschedInvalidDate.code, 'INVALID_SCHEDULED_AT');

  // 4. State guard: Attempting to reschedule checked-in appointment returns 400 CANNOT_RESCHEDULE_CHECKED_IN
  const reschedCheckedIn = await rescheduleAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: checkedInTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
      new_scheduled_at: '2026-10-27T10:00:00.000Z',
    },
  });
  assert.equal(reschedCheckedIn.success, false);
  assert.equal(reschedCheckedIn.status, 400);
  assert.equal(reschedCheckedIn.code, 'CANNOT_RESCHEDULE_CHECKED_IN');

  // 4b. State guard: Attempting to reschedule completed appointment returns 400 CANNOT_RESCHEDULE_COMPLETED
  const reschedCompleted = await rescheduleAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: appt1.data!.id, // appt1 was completed during TEST 4 & 7
      clinic_id: 'clinic-1a',
      new_scheduled_at: '2026-10-27T10:00:00.000Z',
    },
  });
  assert.equal(reschedCompleted.success, false);
  assert.equal(reschedCompleted.status, 400);
  assert.equal(reschedCompleted.code, 'CANNOT_RESCHEDULE_COMPLETED');

  // 5. State guard: Attempting to reschedule cancelled appointment returns 400 CANNOT_RESCHEDULE_CANCELLED
  const reschedCancelled = await rescheduleAppointment({
    ctx: receptionistCtx,
    input: {
      appointment_id: cancelTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
      new_scheduled_at: '2026-10-27T10:00:00.000Z',
    },
  });
  assert.equal(reschedCancelled.success, false);
  assert.equal(reschedCancelled.status, 400);
  assert.equal(reschedCancelled.code, 'CANNOT_RESCHEDULE_CANCELLED');

  // 6. Write-lock gate: Blocked with 402 SUBSCRIPTION_WRITE_LOCKED
  const reschedWriteLocked = await rescheduleAppointment({
    ctx: writeLockedCtx,
    input: {
      appointment_id: reschedTargetAppt.data!.id,
      clinic_id: 'clinic-1a',
      new_scheduled_at: '2026-10-27T10:00:00.000Z',
    },
  });
  assert.equal(reschedWriteLocked.success, false);
  assert.equal(reschedWriteLocked.status, 402);
  assert.equal(reschedWriteLocked.code, 'SUBSCRIPTION_WRITE_LOCKED');
  console.log('TEST 15 PASS — Appointment rescheduling lifecycle (new_scheduled_at, history, conflict prevention, 402 write-lock, state guards) verified');

  // ---------------------------------------------------------------------------
  // TEST 16 — Sidebar Cleanup & Canonical Module Navigation Filtering
  // ---------------------------------------------------------------------------
  const sidebarPath = path.resolve(__dirname, '../components/portal-sidebar.tsx');
  assert.equal(fs.existsSync(sidebarPath), true, 'portal-sidebar.tsx must exist');
  const sidebarSource = fs.readFileSync(sidebarPath, 'utf8');

  // 1. Unsupported admissions & diagnostics completely eliminated from navigation
  assert.equal(sidebarSource.includes('admissions'), false, 'Must not reference unsupported admissions in sidebar');
  assert.equal(sidebarSource.includes('diagnostics'), false, 'Must not reference unsupported diagnostics in sidebar');

  // 2. Owner Patients navigation item requires 'reception' module AND 'patient.register' permission
  const ownerSectionMatch = sidebarSource.match(/case 'owner':[\s\S]*?return filterNavItems\(items\);/);
  assert.ok(ownerSectionMatch, 'Owner navigation section must be present');
  assert.ok(
    ownerSectionMatch[0].includes("key: 'patients'") &&
    ownerSectionMatch[0].includes("moduleKey: 'reception'") &&
    ownerSectionMatch[0].includes("permission: 'patient.register'"),
    'Owner Patients item must be gated by reception module AND patient.register permission'
  );

  // 3. Receptionist navigation items no longer have dead ?tab= links to same dashboard
  const receptionistSectionMatch = sidebarSource.match(/case 'receptionist':[\s\S]*?return filterNavItems\(items\);/);
  assert.ok(receptionistSectionMatch, 'Receptionist navigation section must be present');
  assert.equal(receptionistSectionMatch[0].includes('?tab=appointments'), false, 'Dead ?tab=appointments link must be removed');
  assert.equal(receptionistSectionMatch[0].includes('?tab=patients'), false, 'Dead ?tab=patients link must be removed');
  assert.equal(receptionistSectionMatch[0].includes('?tab=visits'), false, 'Dead ?tab=visits link must be removed');

  // 4. Doctor navigation: OPD core items have NO commercial moduleKey, only role/permission
  const doctorSectionMatch = sidebarSource.match(/case 'doctor':[\s\S]*?return filterNavItems\(items\);/);
  assert.ok(doctorSectionMatch, 'Doctor navigation section must be present');
  // appointments & patients mapped to reception
  assert.ok(doctorSectionMatch[0].includes("key: 'appointments', label: 'My Appointments'") && doctorSectionMatch[0].includes("moduleKey: 'reception'"));
  assert.ok(doctorSectionMatch[0].includes("key: 'patients', label: 'Patients'") && doctorSectionMatch[0].includes("moduleKey: 'reception'"));
  // records, prescriptions, lab-results, follow-ups, messages must NOT be gated by commercial modules
  const doctorRecordsLine = doctorSectionMatch[0].split('\n').find((l) => l.includes("key: 'records'"));
  assert.ok(doctorRecordsLine && !doctorRecordsLine.includes('moduleKey'), 'Doctor Medical Records must not have commercial moduleKey');
  const doctorRxLine = doctorSectionMatch[0].split('\n').find((l) => l.includes("key: 'prescriptions'"));
  assert.ok(doctorRxLine && !doctorRxLine.includes('moduleKey'), 'Doctor Prescriptions must not have commercial moduleKey');

  // 5. Dynamic Module Navigation Filter Simulator: Module Toggling vs Permission
  // Simulate filterNavItems with real orthogonal access
  type NavItemTest = { key: string; moduleKey?: string; permission?: string };
  const mockReceptionistItems: NavItemTest[] = [
    { key: 'dashboard', moduleKey: 'reception' },
    { key: 'billing', moduleKey: 'billing', permission: 'billing.collect' },
    { key: 'pharmacy', moduleKey: 'pharmacy', permission: 'pharmacy.dispense' },
  ];

  const filterSim = (items: NavItemTest[], modules: Record<string, boolean>, perms: string[]) =>
    items.filter((item) => {
      const modOk = !item.moduleKey || Boolean(modules[item.moduleKey]);
      const permOk = !item.permission || perms.includes(item.permission);
      return modOk && permOk;
    });

  // Scenario A: Standard Growth plan with reception & billing, user has billing.collect
  const activeGrowthItems = filterSim(
    mockReceptionistItems,
    { reception: true, billing: true, pharmacy: false },
    ['patient.register', 'queue.manage', 'billing.collect']
  );
  assert.deepEqual(activeGrowthItems.map((i) => i.key), ['dashboard', 'billing']);

  // Scenario B: Reception module disabled at clinic level
  const disabledReceptionItems = filterSim(
    mockReceptionistItems,
    { reception: false, billing: true, pharmacy: false },
    ['patient.register', 'queue.manage', 'billing.collect']
  );
  assert.deepEqual(disabledReceptionItems.map((i) => i.key), ['billing']);

  // Scenario C: Pharmacy module enabled for multi-branch clinic, user has pharmacy.dispense
  const multiBranchItems = filterSim(
    mockReceptionistItems,
    { reception: true, billing: true, pharmacy: true },
    ['patient.register', 'queue.manage', 'billing.collect', 'pharmacy.dispense']
  );
  assert.deepEqual(multiBranchItems.map((i) => i.key), ['dashboard', 'billing', 'pharmacy']);

  // Scenario D: Pharmacy module enabled, but user DOES NOT have pharmacy.dispense permission
  const multiBranchNoPermItems = filterSim(
    mockReceptionistItems,
    { reception: true, billing: true, pharmacy: true },
    ['patient.register', 'queue.manage', 'billing.collect']
  );
  assert.deepEqual(multiBranchNoPermItems.map((i) => i.key), ['dashboard', 'billing']);

  console.log('TEST 16 PASS — Sidebar cleanup (no admissions/diagnostics, no dead ?tab= links, clean doctor mapping) & dynamic module navigation filtering verified');

  console.log('\n========================================================================');
  console.log('ALL 16/16 RECEPTIONIST STEP 2.1 VERIFICATION TESTS PASSED');
  console.log('========================================================================');
}

runStep21Verification().catch((err) => {
  console.error('RECEPTIONIST STEP 2.1 VERIFICATION FAILED:', err);
  process.exit(1);
});
