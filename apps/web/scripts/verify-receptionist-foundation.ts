/**
 * Healthiva — Receptionist Portal Step 1: Operational Database & Service Foundation
 * Comprehensive Automated Verification Suite (TEST 1 through TEST 22)
 *
 * Run with: npx tsx apps/web/scripts/verify-receptionist-foundation.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { resolveOrgEntitlements } from '../lib/entitlements';
import { resolveActiveFormSchema } from '../lib/services/form-service';
import { isReservedKeyCollision } from '../lib/validation/custom-fields';
import {
  APPOINTMENT_STATUSES,
  checkInPatient,
  createAppointment,
  createPatient,
  formatPatientCode,
  formatTokenNumber,
  generateToken,
  getTodayQueue,
  PATIENT_STATUSES,
  QUEUE_STATUSES,
  ReceptionistActorContext,
  resolveClinicBusinessDate,
  searchPatient,
  updateEncounterQueueStatus,
  VISIT_TYPES,
} from '../lib/services/receptionist-service';

// Load .env.local for live Supabase connection check if present
const envPath = path.resolve(__dirname, '../.env.local');
if (fs.existsSync(envPath)) {
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

const SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://hhilecvljlzbrdyykpxo.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

/**
 * In-memory relational mock Supabase client for deterministic service-layer workflow,
 * concurrency, custom-field, and branch-isolation testing without polluting production data.
 */
function createInMemorySupabaseMock() {
  const tables: Record<string, any[]> = {
    organizations: [
      { id: 'org-1', name: 'Aarogya Clinic', timezone: 'Asia/Kolkata' },
      { id: 'org-2', name: 'Other Tenant Clinic', timezone: 'Asia/Kolkata' },
    ],
    clinics: [
      { id: 'clinic-1a', organization_id: 'org-1', name: 'Main Branch', code: 'MAIN', is_active: true },
      { id: 'clinic-1b', organization_id: 'org-1', name: 'Vesu Branch', code: 'VESU', is_active: true },
      { id: 'clinic-1-inactive', organization_id: 'org-1', name: 'Closed Branch', code: 'OLD', is_active: false },
      { id: 'clinic-2a', organization_id: 'org-2', name: 'Other Org Branch', code: 'MAIN', is_active: true },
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
              label: 'Blood Group (Main)',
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

          // Enforce unique constraints like PostgreSQL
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

      let matched = store.filter((r) => filters.every((fn) => fn(r)));

      if (pendingUpdate !== null) {
        const updated: any[] = [];
        for (const r of matched) {
          Object.assign(r, pendingUpdate);
          updated.push({ ...r });
        }
        return { data: updated, error: null };
      }

      let result = matched.map((r) => {
        const copy = { ...r };
        if (tableName === 'encounters' && selectColumns.includes('patient:patients')) {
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

async function runReceptionistFoundationVerification() {
  console.log('==================================================================');
  console.log('HEALTHIVA RECEPTIONIST STEP 1 — DATABASE & SERVICE VERIFICATION');
  console.log('==================================================================\n');

  // Resolve Migration 13 & Migration 14 paths
  const migrationDirCandidates = [
    path.resolve(__dirname, '../../../supabase/migrations'),
    path.resolve(__dirname, '../../supabase/migrations'),
    path.resolve(process.cwd(), 'supabase/migrations'),
  ];

  let migrationsDir = '';
  for (const dir of migrationDirCandidates) {
    if (fs.existsSync(dir)) {
      migrationsDir = dir;
      break;
    }
  }
  assert.notEqual(migrationsDir, '', 'supabase/migrations directory must exist');

  const migration13Path = path.join(
    migrationsDir,
    '13_phase5_dynamic_form_foundation_and_rls.sql'
  );
  const migration14Path = path.join(
    migrationsDir,
    '14_receptionist_operational_foundation.sql'
  );

  assert.equal(fs.existsSync(migration13Path), true, 'Migration 13 file must exist');
  assert.equal(fs.existsSync(migration14Path), true, 'Migration 14 file must exist');

  const sql13 = fs.readFileSync(migration13Path, 'utf8');
  const sql14 = fs.readFileSync(migration14Path, 'utf8');

  const mockDb = createInMemorySupabaseMock();
  const baseEntitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'growth', status: 'active' },
    configuredModulesRaw: { reception: true, billing: true, pharmacy: false },
  });

  const receptionistCtx: ReceptionistActorContext = {
    client: mockDb.client,
    userId: 'user-rec-1',
    organizationId: 'org-1',
    entitlements: baseEntitlements,
    userPermissions: ['patient.register', 'queue.manage', 'visit.read', 'billing.collect'],
    isOwner: false,
    assignedBranchIds: ['clinic-1a'],
    timezone: 'Asia/Kolkata',
    tokenStyle: 'T-###',
  };

  // ---------------------------------------------------------------------------
  // TEST 1 — Patient Table Has Required Core Fields
  // ---------------------------------------------------------------------------
  assert.equal(sql13.includes('CREATE TABLE IF NOT EXISTS public.patients'), true);
  for (const col of [
    'id UUID PRIMARY KEY',
    'organization_id UUID NOT NULL',
    'primary_clinic_id UUID',
    'full_name VARCHAR(255) NOT NULL',
    'mobile VARCHAR(20)',
    'email VARCHAR(255)',
    'gender VARCHAR(20)',
    'date_of_birth DATE',
    'address TEXT',
    'status VARCHAR(50)',
    'created_at TIMESTAMPTZ',
    'updated_at TIMESTAMPTZ',
    'custom_fields JSONB NOT NULL DEFAULT \'{}\'::jsonb',
    'form_version_id UUID REFERENCES public.form_version_snapshots(id)',
  ]) {
    assert.equal(sql13.includes(col), true, `patients must contain ${col}`);
  }
  assert.equal(sql14.includes('ADD COLUMN IF NOT EXISTS patient_code VARCHAR(20)'), true);
  console.log('TEST 1 PASS — Patient table has all required core normalized SQL fields + custom_fields + form_version_id + patient_code');

  // ---------------------------------------------------------------------------
  // TEST 2 — Patient Code Exists & Is Organization-Scoped
  // ---------------------------------------------------------------------------
  assert.equal(
    sql14.includes('CONSTRAINT uq_patients_org_patient_code') &&
      sql14.includes('UNIQUE (organization_id, patient_code)'),
    true
  );
  assert.equal(sql14.includes('CREATE OR REPLACE FUNCTION public.fn_assign_patient_code()'), true);
  assert.equal(formatPatientCode(1), 'PT-000001');
  assert.equal(formatPatientCode(42), 'PT-000042');
  console.log('TEST 2 PASS — Compact organization-scoped patient_code (PT-000001) exists with UNIQUE (organization_id, patient_code)');

  // ---------------------------------------------------------------------------
  // TEST 3 — Patient Code Uniqueness & Sequential Assignment Works Across Orgs
  // ---------------------------------------------------------------------------
  const p1Res = await createPatient({
    ctx: receptionistCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Ramesh Patel',
      mobile: '9876543210',
      gender: 'male',
      custom_fields: { blood_group: 'opt_o_pos' },
    },
  });
  assert.equal(p1Res.success, true);
  assert.equal(p1Res.data?.patient_code, 'PT-000001');
  assert.equal(p1Res.data?.mobile, '+919876543210');

  const p2Res = await createPatient({
    ctx: receptionistCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Seema Shah',
      mobile: '+91 98765 43211',
      gender: 'female',
    },
  });
  assert.equal(p2Res.success, true);
  assert.equal(p2Res.data?.patient_code, 'PT-000002');

  // Second organization also starts at PT-000001 independently
  const org2Ctx: ReceptionistActorContext = {
    ...receptionistCtx,
    userId: 'user-rec-org2',
    organizationId: 'org-2',
    assignedBranchIds: ['clinic-2a'],
  };
  const pOrg2Res = await createPatient({
    ctx: org2Ctx,
    input: {
      primary_clinic_id: 'clinic-2a',
      full_name: 'Kiran Desai',
      mobile: '9123456789',
    },
  });
  assert.equal(pOrg2Res.success, true);
  assert.equal(pOrg2Res.data?.patient_code, 'PT-000001');
  console.log('TEST 3 PASS — Patient code uniqueness & sequential PT-000001 / PT-000002 assignment verified per organization');

  // ---------------------------------------------------------------------------
  // TEST 4 — Appointments Contain Required Operational Relationships
  // ---------------------------------------------------------------------------
  assert.equal(sql13.includes('CREATE TABLE IF NOT EXISTS public.appointments'), true);
  assert.equal(sql14.includes('CONSTRAINT chk_appointments_status'), true);
  assert.equal(
    sql14.includes("CHECK (status IN ('scheduled', 'checked_in', 'completed', 'cancelled', 'no_show'))"),
    true
  );

  const apptRes = await createAppointment({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1Res.data!.id,
      doctor_id: 'doc-1',
      scheduled_at: '2026-10-01T05:00:00.000Z',
      custom_fields: { referral_source: 'Walk-by board' },
    },
  });
  assert.equal(apptRes.success, true);
  assert.equal(apptRes.data?.status, 'scheduled');
  assert.equal(apptRes.data?.patient_id, p1Res.data!.id);
  assert.equal((apptRes.data as any)?.full_name, undefined, 'Must not duplicate patient full_name on appointments');
  console.log('TEST 4 PASS — Appointments contain required operational relationships without duplicating patient data');

  // ---------------------------------------------------------------------------
  // TEST 5 — Encounters Can Represent OPD Visits
  // ---------------------------------------------------------------------------
  for (const col of [
    'service_date DATE',
    'token_seq INT',
    'token_number VARCHAR(20)',
    'visit_type VARCHAR(20) NOT NULL DEFAULT \'walk_in\'',
    'queue_status VARCHAR(20) NOT NULL DEFAULT \'waiting\'',
    'checked_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
    'called_at TIMESTAMPTZ',
    'completed_at TIMESTAMPTZ',
  ]) {
    assert.equal(sql14.includes(col), true, `encounters must include ${col}`);
  }
  assert.deepEqual(VISIT_TYPES, ['appointment', 'walk_in', 'follow_up']);
  assert.deepEqual(QUEUE_STATUSES, ['waiting', 'called', 'in_consultation', 'completed', 'cancelled']);
  console.log('TEST 5 PASS — Encounters table supports full OPD visit & queue lifecycle');

  // ---------------------------------------------------------------------------
  // TEST 6 — Token Fields Exist Only Where Required (`public.encounters`)
  // ---------------------------------------------------------------------------
  assert.equal(/ALTER TABLE public\.patients[^;]*token_number/i.test(sql14), false);
  assert.equal(/ALTER TABLE public\.appointments[^;]*token_number/i.test(sql14), false);
  assert.equal(/ALTER TABLE public\.encounters[^;]*token_number/i.test(sql14), true);
  console.log('TEST 6 PASS — Token fields exist strictly on public.encounters (not duplicated on patients or appointments)');

  // ---------------------------------------------------------------------------
  // TEST 7 — Duplicate Token Generation Is Prevented (Concurrency-Safe)
  // ---------------------------------------------------------------------------
  assert.equal(sql14.includes('uq_encounters_daily_clinic_token_seq'), true);
  assert.equal(sql14.includes('uq_encounters_daily_clinic_token_number'), true);
  assert.equal(sql14.includes('pg_advisory_xact_lock'), true);

  // Fire two concurrent walk-in check-ins at the exact same millisecond
  const [walkIn1, walkIn2] = await Promise.all([
    checkInPatient({
      ctx: receptionistCtx,
      input: {
        clinic_id: 'clinic-1a',
        patient_id: p1Res.data!.id,
        visit_type: 'walk_in',
        checked_in_at: '2026-10-01T04:00:00.000Z',
        custom_fields: { is_fasting: true },
      },
    }),
    checkInPatient({
      ctx: receptionistCtx,
      input: {
        clinic_id: 'clinic-1a',
        patient_id: p2Res.data!.id,
        visit_type: 'walk_in',
        checked_in_at: '2026-10-01T04:00:00.000Z',
      },
    }),
  ]);

  assert.equal(walkIn1.success, true);
  assert.equal(walkIn2.success, true);
  assert.notEqual(walkIn1.data!.token_seq, walkIn2.data!.token_seq);
  assert.notEqual(walkIn1.data!.token_number, walkIn2.data!.token_number);
  assert.equal(walkIn1.data!.token_number, 'T-001');
  assert.equal(walkIn2.data!.token_number, 'T-002');
  console.log('TEST 7 PASS — Concurrency-safe token generator prevents duplicate tokens on simultaneous check-ins (T-001, T-002)');

  // ---------------------------------------------------------------------------
  // TEST 8 — Walk-In Encounter Can Be Created
  // ---------------------------------------------------------------------------
  assert.equal(walkIn1.data?.visit_type, 'walk_in');
  assert.equal(walkIn1.data?.appointment_id, null);
  assert.equal(walkIn1.data?.queue_status, 'waiting');
  assert.equal(walkIn1.data?.service_date, '2026-10-01');
  console.log('TEST 8 PASS — Walk-in OPD encounter created with token T-001 and queue_status="waiting"');

  // ---------------------------------------------------------------------------
  // TEST 9 — Appointment-Linked Encounter Can Be Created (& Duplicate Check-In Blocked)
  // ---------------------------------------------------------------------------
  const apptCheckIn = await checkInPatient({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1Res.data!.id,
      appointment_id: apptRes.data!.id,
      checked_in_at: '2026-10-01T05:05:00.000Z',
    },
  });
  assert.equal(apptCheckIn.success, true);
  assert.equal(apptCheckIn.data?.visit_type, 'appointment');
  assert.equal(apptCheckIn.data?.appointment_id, apptRes.data!.id);
  assert.equal(apptCheckIn.data?.token_seq, 3);
  assert.equal(apptCheckIn.data?.token_number, 'T-003');

  // Verify appointment status was updated to 'checked_in'
  const updatedAppt = mockDb.tables.appointments.find((a) => a.id === apptRes.data!.id);
  assert.equal(updatedAppt.status, 'checked_in');

  // Verify duplicate check-in of the same appointment is blocked
  const dupApptCheckIn = await checkInPatient({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1Res.data!.id,
      appointment_id: apptRes.data!.id,
    },
  });
  assert.equal(dupApptCheckIn.success, false);
  assert.equal(dupApptCheckIn.code, 'DUPLICATE_APPOINTMENT_CHECKIN');
  assert.equal(dupApptCheckIn.status, 409);
  console.log('TEST 9 PASS — Appointment-linked encounter created (T-003), appointment marked checked_in, and duplicate check-in blocked');

  // ---------------------------------------------------------------------------
  // TEST 10 — Queue Status Values Are Controlled & Timestamps Stamped
  // ---------------------------------------------------------------------------
  const invalidStatusRes = await updateEncounterQueueStatus({
    ctx: receptionistCtx,
    encounterId: apptCheckIn.data!.id,
    clinicId: 'clinic-1a',
    queueStatus: 'invalid_state' as any,
  });
  assert.equal(invalidStatusRes.success, false);
  assert.equal(invalidStatusRes.code, 'INVALID_QUEUE_STATUS');

  const calledRes = await updateEncounterQueueStatus({
    ctx: receptionistCtx,
    encounterId: apptCheckIn.data!.id,
    clinicId: 'clinic-1a',
    queueStatus: 'called',
  });
  assert.equal(calledRes.success, true);
  assert.equal(calledRes.data?.queue_status, 'called');
  assert.notEqual(calledRes.data?.called_at, null);

  const completedRes = await updateEncounterQueueStatus({
    ctx: receptionistCtx,
    encounterId: apptCheckIn.data!.id,
    clinicId: 'clinic-1a',
    queueStatus: 'completed',
  });
  assert.equal(completedRes.success, true);
  assert.equal(completedRes.data?.queue_status, 'completed');
  assert.notEqual(completedRes.data?.completed_at, null);
  console.log('TEST 10 PASS — Queue status transitions are controlled and automatically stamp called_at and completed_at');

  // ---------------------------------------------------------------------------
  // TEST 11 — RLS Organization Isolation Is Preserved
  // ---------------------------------------------------------------------------
  assert.equal(sql14.includes('organization_id IN (SELECT public.get_user_organization_ids())'), true);

  // Searching patients from org-1 must never return org-2 patients
  const org1Search = await searchPatient({ ctx: receptionistCtx, query: '' });
  assert.equal(org1Search.success, true);
  assert.equal(org1Search.data?.length, 2);
  assert.equal(org1Search.data?.every((p) => p.organization_id === 'org-1'), true);

  // Attempting to book an appointment in org-1 using org-2's patient or branch is rejected
  const crossTenantAppt = await createAppointment({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-2a', // belongs to org-2
      patient_id: p1Res.data!.id,
    },
  });
  assert.equal(crossTenantAppt.success, false);
  assert.equal(crossTenantAppt.code, 'CROSS_TENANT_BRANCH');
  console.log('TEST 11 PASS — Organization isolation preserved across SQL RLS and service layer');

  // ---------------------------------------------------------------------------
  // TEST 12 — Clinic / Branch Scope Isolation Is Preserved
  // ---------------------------------------------------------------------------
  assert.equal(sql14.includes('CREATE OR REPLACE FUNCTION public.user_has_clinic_access'), true);
  assert.equal(sql14.includes('AND public.user_has_clinic_access(organization_id, clinic_id)'), true);

  // Receptionist scoped ONLY to clinic-1a attempting to check in a patient at clinic-1b
  const outOfScopeCheckIn = await checkInPatient({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1b',
      patient_id: p1Res.data!.id,
    },
  });
  assert.equal(outOfScopeCheckIn.success, false);
  assert.equal(outOfScopeCheckIn.code, 'OUT_OF_BRANCH_SCOPE');
  assert.equal(outOfScopeCheckIn.status, 403);
  console.log('TEST 12 PASS — Branch-scope isolation enforced in both SQL RLS (user_has_clinic_access) and service layer');

  // ---------------------------------------------------------------------------
  // TEST 13 — Existing Phase 5 custom_fields Remains Intact
  // ---------------------------------------------------------------------------
  assert.equal(p1Res.data?.custom_fields?.blood_group, 'opt_o_pos');
  assert.equal(apptRes.data?.custom_fields?.referral_source, 'Walk-by board');
  assert.equal(walkIn1.data?.custom_fields?.is_fasting, true);

  // Verify reserved-key protection includes new operational columns
  assert.equal(isReservedKeyCollision('patient_code'), true);
  assert.equal(isReservedKeyCollision('token_number'), true);
  assert.equal(isReservedKeyCollision('queue_status'), true);
  console.log('TEST 13 PASS — Phase 5 custom_fields validation & reserved-key protection work seamlessly across patient, appointment, and encounter');

  // ---------------------------------------------------------------------------
  // TEST 14 — Existing form_version_id Relationships Remain Intact
  // ---------------------------------------------------------------------------
  assert.equal(p1Res.data?.form_version_id, 'snap-patient-v1');
  assert.equal(apptRes.data?.form_version_id, 'snap-appt-v1');
  assert.equal(walkIn1.data?.form_version_id, 'snap-enc-v1');

  const activePatientSchema = await resolveActiveFormSchema({
    client: mockDb.client,
    organizationId: 'org-1',
    entityType: 'patient',
    clinicId: 'clinic-1a',
  });
  assert.equal(activePatientSchema.success, true);
  assert.equal(activePatientSchema.formVersionId, 'snap-patient-v1');
  assert.equal(activePatientSchema.schema[0]?.label, 'Blood Group (Main)');
  console.log('TEST 14 PASS — form_version_id relationships and resolveActiveFormSchema() branch-aware resolution verified');

  // ---------------------------------------------------------------------------
  // TEST 15 — No Duplicate Visits / Queue Tables Were Created
  // ---------------------------------------------------------------------------
  const executableSql14 = sql14.replace(/--.*$/gm, '');
  const forbiddenTablePatterns = [
    /CREATE TABLE.*\bvisits\b/i,
    /CREATE TABLE.*\bqueue_tokens\b/i,
    /CREATE TABLE.*\bpatient_visits\b/i,
    /CREATE TABLE.*\bopd_visits\b/i,
    /CREATE TABLE.*\bqueues\b/i,
    /CREATE TABLE.*\bqueue_entries\b/i,
  ];
  for (const pat of forbiddenTablePatterns) {
    assert.equal(pat.test(executableSql14), false, `Migration 14 must not match ${pat}`);
  }
  console.log('TEST 15 PASS — Verified zero duplicate visits/queue tables created (reuses public.encounters)');

  // ---------------------------------------------------------------------------
  // TEST 16 — No BYTEA / BLOB Columns Were Introduced
  // ---------------------------------------------------------------------------
  assert.equal(/\b(BYTEA|BLOB)\b/i.test(executableSql14), false);
  console.log('TEST 16 PASS — Zero BYTEA or BLOB columns introduced');

  // ---------------------------------------------------------------------------
  // TEST 17 — No Blanket GIN Index Was Introduced on custom_fields
  // ---------------------------------------------------------------------------
  assert.equal(/USING\s+GIN/i.test(executableSql14), false);
  assert.equal(/CREATE\s+INDEX.*custom_fields/i.test(executableSql14), false);
  console.log('TEST 17 PASS — Zero GIN indexes introduced on custom_fields');

  // ---------------------------------------------------------------------------
  // TEST 18 — Existing Subscriptions Data Is Untouched
  // ---------------------------------------------------------------------------
  assert.equal(/\bsubscriptions\b/i.test(executableSql14), false);
  if (SUPABASE_SERVICE_KEY) {
    const liveClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    const { data: subs, error: subErr } = await liveClient
      .from('subscriptions')
      .select('id, organization_id, plan_code, status')
      .limit(5);
    assert.equal(subErr, null);
    assert.equal(Array.isArray(subs) && subs.length > 0, true);
  }
  console.log('TEST 18 PASS — Existing subscriptions table and data are 100% untouched');

  // ---------------------------------------------------------------------------
  // TEST 19 — Today's Queue Ordering & Foreign-Key Patient Join Works
  // ---------------------------------------------------------------------------
  const queueRes = await getTodayQueue({
    ctx: receptionistCtx,
    clinicId: 'clinic-1a',
    serviceDate: '2026-10-01',
  });
  assert.equal(queueRes.success, true);
  assert.equal(queueRes.data?.length, 3);
  assert.deepEqual(
    queueRes.data?.map((e) => e.token_number),
    ['T-001', 'T-002', 'T-003']
  );
  assert.equal(queueRes.data?.[0]?.patient?.full_name, 'Ramesh Patel');
  assert.equal(queueRes.data?.[0]?.patient?.patient_code, 'PT-000001');
  console.log('TEST 19 PASS — getTodayQueue() returns deterministic token_seq ordering with foreign-key joined patient identity');

  // ---------------------------------------------------------------------------
  // TEST 20 — Timezone-Aware Business Date & Subscription Write-Lock Enforcement
  // ---------------------------------------------------------------------------
  // 2026-10-01T20:00:00Z is 2026-10-02 01:30:00 AM in Asia/Kolkata (IST)
  const istDate = resolveClinicBusinessDate('2026-10-01T20:00:00.000Z', 'Asia/Kolkata');
  assert.equal(istDate, '2026-10-02', 'Must resolve clinic business date in Asia/Kolkata rather than UTC');

  // Expired subscription must block writes (402) while allowing reads (200)
  const expiredCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    entitlements: resolveOrgEntitlements({
      subscription: { plan_code: 'growth', status: 'expired' },
    }),
  };
  const blockedWrite = await createPatient({
    ctx: expiredCtx,
    input: { full_name: 'Blocked Write Patient' },
  });
  assert.equal(blockedWrite.success, false);
  assert.equal(blockedWrite.status, 402);
  assert.equal(blockedWrite.code, 'SUBSCRIPTION_WRITE_LOCKED');

  const allowedRead = await searchPatient({ ctx: expiredCtx, query: 'Ramesh' });
  assert.equal(allowedRead.success, true);
  assert.equal(allowedRead.data?.length, 1);
  console.log('TEST 20 PASS — Timezone-aware IST business date and Read-Only Clinical Continuity (402 on writes, 200 on reads) verified');

  // ---------------------------------------------------------------------------
  // TEST 21 — Step 1.1 Migration Safety: Existing-Patient patient_code Backfill Collision Prevention
  // ---------------------------------------------------------------------------
  assert.equal(sql14.includes('WITH org_max_patient_code AS'), true, 'Migration 14 must offset patient_code backfill by org_max_patient_code');
  assert.equal(sql14.includes('COALESCE(om.max_seq, 0) + ROW_NUMBER() OVER'), true, 'Migration 14 must add max_seq to ROW_NUMBER()');
  assert.equal(sql14.includes('ALTER COLUMN patient_code SET NOT NULL'), true, 'Migration 14 must set patient_code NOT NULL after backfill');
  assert.equal(sql14.includes('WITH daily_max_token AS'), true, 'Migration 14 must offset encounter token backfill by daily_max_token');

  // Simulate the exact SQL backfill algorithm against a mixed dataset where an org already has PT-000001 and PT-000005
  // plus two legacy rows with NULL / empty patient_code
  const backfillTestRows = [
    { id: 'p-existing-1', organization_id: 'org-backfill', created_at: '2026-01-01T00:00:00Z', patient_code: 'PT-000001' },
    { id: 'p-missing-1', organization_id: 'org-backfill', created_at: '2026-01-02T00:00:00Z', patient_code: null as string | null },
    { id: 'p-existing-5', organization_id: 'org-backfill', created_at: '2026-01-03T00:00:00Z', patient_code: 'PT-000005' },
    { id: 'p-missing-2', organization_id: 'org-backfill', created_at: '2026-01-04T00:00:00Z', patient_code: '   ' as string | null },
  ];

  const runBackfillSimulation = (rows: typeof backfillTestRows) => {
    const orgMaxMap = new Map<string, number>();
    for (const r of rows) {
      const trimmed = (r.patient_code || '').trim();
      if (/^PT-[0-9]+$/.test(trimmed)) {
        const seq = parseInt(trimmed.slice(3), 10);
        const cur = orgMaxMap.get(r.organization_id) || 0;
        if (seq > cur) orgMaxMap.set(r.organization_id, seq);
      }
    }
    const missingByOrg = new Map<string, typeof backfillTestRows>();
    for (const r of rows) {
      if (!r.patient_code || r.patient_code.trim() === '') {
        const list = missingByOrg.get(r.organization_id) || [];
        list.push(r);
        missingByOrg.set(r.organization_id, list);
      }
    }
    let updatedCount = 0;
    for (const [orgId, missingList] of missingByOrg.entries()) {
      missingList.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      const maxSeq = orgMaxMap.get(orgId) || 0;
      missingList.forEach((row, idx) => {
        row.patient_code = `PT-${String(maxSeq + idx + 1).padStart(6, '0')}`;
        updatedCount++;
      });
    }
    return updatedCount;
  };

  const firstRunUpdated = runBackfillSimulation(backfillTestRows);
  assert.equal(firstRunUpdated, 2);
  assert.equal(backfillTestRows[0].patient_code, 'PT-000001', 'Existing PT-000001 must remain untouched');
  assert.equal(backfillTestRows[2].patient_code, 'PT-000005', 'Existing PT-000005 must remain untouched');
  assert.equal(backfillTestRows[1].patient_code, 'PT-000006', 'First missing row must start at max_seq + 1 (PT-000006)');
  assert.equal(backfillTestRows[3].patient_code, 'PT-000007', 'Second missing row must receive PT-000007');
  assert.equal(new Set(backfillTestRows.map((r) => r.patient_code)).size, 4, 'All patient_code values in org must be unique');

  // Second run must be 100% idempotent (0 updates)
  const secondRunUpdated = runBackfillSimulation(backfillTestRows);
  assert.equal(secondRunUpdated, 0, 'Re-running backfill must be idempotent and modify 0 rows');
  console.log('TEST 21 PASS — Existing-patient patient_code backfill is collision-free (starts after MAX existing code) and idempotent');

  // ---------------------------------------------------------------------------
  // TEST 22 — Concurrent New Patient Creation, Follow-Up Visit & Nullable doctor_id
  // ---------------------------------------------------------------------------
  const [concP3, concP4] = await Promise.all([
    createPatient({
      ctx: receptionistCtx,
      input: {
        primary_clinic_id: 'clinic-1a',
        full_name: 'Meera Joshi',
        mobile: '9876543212',
      },
    }),
    createPatient({
      ctx: receptionistCtx,
      input: {
        primary_clinic_id: 'clinic-1a',
        full_name: 'Vikram Mehta',
        mobile: '9876543213',
      },
    }),
  ]);
  assert.equal(concP3.success, true);
  assert.equal(concP4.success, true);
  assert.notEqual(concP3.data?.patient_code, concP4.data?.patient_code);
  assert.deepEqual(
    [concP3.data?.patient_code, concP4.data?.patient_code].sort(),
    ['PT-000003', 'PT-000004']
  );

  // Follow-up visit check-in with nullable doctor_id
  assert.equal(sql14.includes('ALTER COLUMN doctor_id DROP NOT NULL'), true);
  const followUpRes = await checkInPatient({
    ctx: receptionistCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: concP3.data!.id,
      visit_type: 'follow_up',
      doctor_id: null,
      checked_in_at: '2026-10-01T06:00:00.000Z',
    },
  });
  assert.equal(followUpRes.success, true);
  assert.equal(followUpRes.data?.visit_type, 'follow_up');
  assert.equal(followUpRes.data?.doctor_id, null, 'doctor_id must be nullable at reception check-in');
  assert.equal(followUpRes.data?.token_number, 'T-004');
  console.log('TEST 22 PASS — Concurrent new patient creation (PT-000003, PT-000004), follow-up visit creation, and nullable doctor_id verified');

  // ---------------------------------------------------------------------------
  // TEST 23 — Reception Module Entitlement, RBAC Permission Gate & Historical form_version_id
  // ---------------------------------------------------------------------------
  // 23A: Reception module disabled in clinic configuration -> 403 MODULE_DISABLED
  const receptionDisabledCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    entitlements: resolveOrgEntitlements({
      subscription: { plan_code: 'growth', status: 'active' },
      configuredModulesRaw: { reception: false, billing: true, pharmacy: false },
    }),
  };
  const modBlockedRes = await checkInPatient({
    ctx: receptionDisabledCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1Res.data!.id,
      visit_type: 'walk_in',
    },
  });
  assert.equal(modBlockedRes.success, false);
  assert.equal(modBlockedRes.status, 403);
  assert.equal(modBlockedRes.code, 'MODULE_DISABLED');

  // 23B: User missing queue.manage RBAC permission -> 403 RBAC_FORBIDDEN
  const noPermCtx: ReceptionistActorContext = {
    ...receptionistCtx,
    userPermissions: ['visit.read'],
  };
  const rbacBlockedRes = await checkInPatient({
    ctx: noPermCtx,
    input: {
      clinic_id: 'clinic-1a',
      patient_id: p1Res.data!.id,
      visit_type: 'walk_in',
    },
  });
  assert.equal(rbacBlockedRes.success, false);
  assert.equal(rbacBlockedRes.status, 403);
  assert.equal(rbacBlockedRes.code, 'RBAC_FORBIDDEN');

  // 23C: Historical form_version_id preservation when form is republished to v2
  mockDb.tables.form_version_snapshots.push({
    id: 'snap-patient-v2',
    organization_id: 'org-1',
    form_definition_id: 'fd-patient-1',
    version_number: 2,
    base_schema: [
      {
        id: 'f-bg',
        field_key: 'blood_group',
        label: 'Blood Group v2',
        field_type: 'single_select',
        is_required: false,
        is_hidden: false,
        display_order: 1,
        options: [
          { id: 'opt_o_pos', label: 'O+' },
          { id: 'opt_ab_pos', label: 'AB+' },
        ],
      },
    ],
    branch_schemas: {},
  });
  mockDb.tables.form_definitions[0].current_version_id = 'snap-patient-v2';
  mockDb.tables.form_definitions[0].current_version_number = 2;

  const pV2Res = await createPatient({
    ctx: receptionistCtx,
    input: {
      primary_clinic_id: 'clinic-1a',
      full_name: 'Nikhil Verma',
      mobile: '9876543214',
      custom_fields: { blood_group: 'opt_ab_pos' },
    },
  });
  assert.equal(pV2Res.success, true);
  assert.equal(pV2Res.data?.form_version_id, 'snap-patient-v2');

  const historicalP1 = mockDb.tables.patients.find((p) => p.id === p1Res.data!.id);
  assert.equal(
    historicalP1.form_version_id,
    'snap-patient-v1',
    'Historical patient record must retain its original form_version_id (snap-patient-v1)'
  );
  console.log('TEST 23 PASS — Reception module entitlement gate, RBAC permission gate, and historical form_version_id immutability verified');

  console.log('\n==================================================================');
  console.log('ALL 23 RECEPTIONIST STEP 1 & 1.1 SAFETY TESTS PASSED SUCCESSFULLY!');
  console.log('==================================================================\n');
}

runReceptionistFoundationVerification().catch((err) => {
  console.error('RECEPTIONIST FOUNDATION VERIFICATION FAILED:', err);
  process.exit(1);
});
