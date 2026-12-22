import { NextRequest, NextResponse } from 'next/server';
import { getServiceRoleClient } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

/**
 * Healthiva Automated Patient Lifecycle Cron Handler
 * 
 * Scheduled execution: Daily at 02:00 IST (20:30 UTC) via Vercel Cron.
 * Security: Protected strictly by exact `Bearer <CRON_SECRET>` authorization.
 * Role: Invokes PostgreSQL `public.process_patient_lifecycle_transitions()`
 * via the privileged service_role client.
 * 
 * Transitions:
 * - Active -> Inactive after 90 days without qualifying clinical activity.
 * - Inactive -> Archived after 3 additional days since inactivation.
 * - Records audit entries in `public.audit_events`.
 * - Zero hard deletion.
 * 
 * Error Security Mandate:
 * - Never expose internal database errors or exception messages to callers.
 * - Detailed diagnostic errors are kept strictly in server logs.
 * - Callers receive sanitized, generic error responses with appropriate HTTP codes.
 * - Missing or malformed RPC data yields an immediate HTTP 500 error instead of false success.
 * - Requires transition counts to be non-negative safe integers.
 */
async function handleLifecycleCron(req: NextRequest) {
  const startTime = Date.now();

  try {
    // 1. Authenticate Request via Strict CRON_SECRET Bearer Token Structure
    const authHeader = req.headers.get('authorization') || '';
    const cronSecret = process.env.CRON_SECRET;

    if (!cronSecret) {
      console.error('[Patient Lifecycle Cron Error]: CRON_SECRET is not configured on the server.');
      return NextResponse.json(
        {
          success: false,
          error: 'Internal server configuration error.',
        },
        { status: 500 }
      );
    }

    // Require strict "Bearer " prefix; reject tokens missing the prefix
    if (!authHeader.startsWith('Bearer ')) {
      return NextResponse.json(
        {
          success: false,
          error: 'Unauthorized.',
        },
        { status: 401 }
      );
    }

    const providedToken = authHeader.slice(7).trim();
    if (!providedToken || providedToken !== cronSecret) {
      return NextResponse.json(
        {
          success: false,
          error: 'Unauthorized.',
        },
        { status: 401 }
      );
    }

    // 2. Invoke Hardened Stored Procedure via Privileged service_role Client
    const adminClient = getServiceRoleClient();
    const { data, error } = await adminClient.rpc('process_patient_lifecycle_transitions');

    if (error) {
      // Keep raw database error details in secure server logs only
      console.error('[Patient Lifecycle Cron RPC Error]:', {
        message: error.message,
        code: error.code,
        details: error.details,
        hint: error.hint,
      });

      return NextResponse.json(
        {
          success: false,
          error: 'An internal error occurred while processing patient lifecycle transitions.',
        },
        { status: 500 }
      );
    }

    // 3. Strict RPC Count Validation
    // Require both inactivated_count and archived_count to be non-negative safe integers.
    // Reject negative, fractional, NaN, Infinity, missing, or malformed values.
    const firstRow = Array.isArray(data) && data.length > 0 ? data[0] : null;
    const isValidTransitionResult =
      firstRow !== null &&
      typeof firstRow === 'object' &&
      Number.isSafeInteger(firstRow.inactivated_count) &&
      firstRow.inactivated_count >= 0 &&
      Number.isSafeInteger(firstRow.archived_count) &&
      firstRow.archived_count >= 0;

    if (!isValidTransitionResult) {
      console.error('[Patient Lifecycle Cron Malformed RPC Data Error]:', {
        data,
        dataType: typeof data,
        isArray: Array.isArray(data),
        firstRow,
      });

      return NextResponse.json(
        {
          success: false,
          error: 'An internal error occurred while processing patient lifecycle transitions.',
        },
        { status: 500 }
      );
    }

    const durationMs = Date.now() - startTime;

    return NextResponse.json(
      {
        success: true,
        data: {
          inactivated_count: firstRow.inactivated_count,
          archived_count: firstRow.archived_count,
          executed_at: new Date().toISOString(),
          duration_ms: durationMs,
        },
      },
      { status: 200 }
    );
  } catch (err: any) {
    // Keep stack trace and internal error in server logs only
    console.error('[Patient Lifecycle Cron Uncaught Exception]:', err);

    return NextResponse.json(
      {
        success: false,
        error: 'An unexpected error occurred while executing the lifecycle scheduler.',
      },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return handleLifecycleCron(req);
}

export async function POST(req: NextRequest) {
  return handleLifecycleCron(req);
}
