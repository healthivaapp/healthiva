import { NextRequest, NextResponse } from 'next/server';
import { getServiceRoleClient } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

/**
 * Healthiva Patient Import/Export Retention Cron Handler
 *
 * Protected strictly by `Bearer <CRON_SECRET>` authorization.
 * Invokes `public.fn_prune_patient_import_retention(p_retention_days := 30)`
 * via `service_role`, clearing raw/validated payloads and anonymizing filenames
 * for terminal import jobs older than 30 days while preserving patient records.
 */
async function handleRetentionCron(req: NextRequest) {
  const startTime = Date.now();
  try {
    const authHeader = req.headers.get('authorization') || '';
    const cronSecret = process.env.CRON_SECRET;

    if (!cronSecret) {
      console.error('[Patient Import Retention Cron]: CRON_SECRET is not configured.');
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
    const { data, error } = await adminClient.rpc('fn_prune_patient_import_retention', {
      p_retention_days: 30,
    });

    if (error) {
      console.error('[Patient Import Retention Cron RPC Error]:', {
        code: error.code,
        message: error.message,
      });
      return NextResponse.json(
        { success: false, error: 'Retention cleanup failed.' },
        { status: 500 }
      );
    }

    const prunedCount = Number(data ?? 0);
    if (!Number.isSafeInteger(prunedCount) || prunedCount < 0) {
      return NextResponse.json(
        { success: false, error: 'Retention cleanup returned invalid count.' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      prunedJobs: prunedCount,
      retentionDays: 30,
      durationMs: Date.now() - startTime,
    });
  } catch (err) {
    console.error('[Patient Import Retention Cron Error]:', err);
    return NextResponse.json(
      { success: false, error: 'Retention cleanup failed.' },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return handleRetentionCron(req);
}

export async function POST(req: NextRequest) {
  return handleRetentionCron(req);
}
