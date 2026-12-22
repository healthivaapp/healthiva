import { NextRequest, NextResponse } from 'next/server';
import { getServiceRoleClient } from '@/lib/server-auth';
import { processOverdueNoShowsBatch } from '@/lib/services/receptionist-service';

export const dynamic = 'force-dynamic';

/**
 * Healthiva Automated Appointment No-Show Cron Handler
 *
 * Scheduled execution: Daily via Cloudflare Scheduled Worker / Vercel Cron.
 * Security: Protected strictly by exact `Bearer <CRON_SECRET>` authorization.
 * Role: Invokes `public.fn_process_appointment_no_shows()` via `service_role`,
 *       falling back to idempotent clinic-timezone batch processing when
 *       Migration 31 RPC is not yet installed.
 */
async function handleNoShowCron(req: NextRequest) {
  const startTime = Date.now();

  try {
    const authHeader = req.headers.get('authorization') || '';
    const cronSecret = process.env.CRON_SECRET;

    if (!cronSecret) {
      console.error('[Appointment No-Show Cron Error]: CRON_SECRET is not configured.');
      return NextResponse.json(
        { success: false, error: 'Internal server configuration error.' },
        { status: 500 }
      );
    }

    if (!authHeader.startsWith('Bearer ')) {
      return NextResponse.json({ success: false, error: 'Unauthorized.' }, { status: 401 });
    }

    const providedToken = authHeader.slice(7).trim();
    if (!providedToken || providedToken !== cronSecret) {
      return NextResponse.json({ success: false, error: 'Unauthorized.' }, { status: 401 });
    }

    const adminClient = getServiceRoleClient();
    const result = await processOverdueNoShowsBatch({ adminClient });

    if (!result.success || !result.data) {
      console.error('[Appointment No-Show Cron Failed]:', result.error);
      return NextResponse.json(
        { success: false, error: 'An internal error occurred while processing appointment No Shows.' },
        { status: 500 }
      );
    }

    return NextResponse.json(
      {
        success: true,
        markedCount: result.data.markedCount,
        skippedCount: result.data.skippedCount,
        source: result.data.source,
        durationMs: Date.now() - startTime,
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    console.error('[Appointment No-Show Cron Unhandled Error]:', err);
    return NextResponse.json(
      { success: false, error: 'An internal error occurred while processing appointment No Shows.' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  return handleNoShowCron(req);
}

export async function GET(req: NextRequest) {
  return handleNoShowCron(req);
}
