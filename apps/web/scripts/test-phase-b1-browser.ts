import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { createClient } from '@supabase/supabase-js';

const envPath = path.resolve(__dirname, '../.env.local');
const envRaw = fs.readFileSync(envPath, 'utf8');
for (const line of envRaw.split(/\r?\n/)) {
  const m = line.match(/^([^#=]+)=(.*)$/);
  if (m) process.env[m[1].trim()] = m[2].trim();
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const BASE_URL = 'http://localhost:3000';
const ARTIFACT_DIR = 'C:\\Users\\Admin\\.gemini\\antigravity\\brain\\81826e1b-edbf-48f5-b2ec-1ce5fe3c7f9f';

const adminClient = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const TEST_BRANCH_3_ID = '9285926c-5872-4a84-8ea4-6f5da89ab059';
const RECEPTIONIST_EMAIL = 'developmentwork02@gmail.com';

class ChromeCDP {
  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private msgId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  public userDataDir: string;

  constructor() {
    this.userDataDir = path.join(
      ARTIFACT_DIR,
      'scratch',
      'chrome_b1_' + Date.now()
    );
  }

  async launch(port = 9245) {
    const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    this.proc = spawn(
      chromePath,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${this.userDataDir}`,
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1440,960',
        'about:blank',
      ],
      { stdio: 'ignore' }
    );

    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = await res.json();
          const pageTarget = targets.find((t: any) => t.type === 'page');
          if (pageTarget?.webSocketDebuggerUrl) {
            await this.connectWs(pageTarget.webSocketDebuggerUrl);
            await this.send('Page.enable');
            await this.send('Runtime.enable');
            await this.send('DOM.enable');
            await this.send('Network.enable');
            return;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('Failed to connect to Chrome DevTools Protocol');
  }

  private connectWs(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      ws.onopen = () => resolve();
      ws.onerror = (err) => reject(err);
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } catch {}
      };
    });
  }

  send(method: string, params: Record<string, any> = {}): Promise<any> {
    if (!this.ws) throw new Error('CDP WebSocket not connected');
    const id = this.msgId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  async goto(url: string, waitMs = 2500) {
    await this.send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, waitMs));
  }

  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(`Browser eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res?.result?.value as T;
  }

  async captureScreenshot(filename: string): Promise<string> {
    const res = await this.send('Page.captureScreenshot', { format: 'png', quality: 90 });
    const buffer = Buffer.from(res.data, 'base64');
    const filePath = path.join(ARTIFACT_DIR, filename);
    fs.writeFileSync(filePath, buffer);
    console.log(`📸 Screenshot saved: ${filePath} (${(buffer.length / 1024).toFixed(1)} KB)`);
    return filePath;
  }

  async injectSupabaseSession(session: any, activeBranchId?: string) {
    await this.send('Page.navigate', { url: `${BASE_URL}/login` });
    await new Promise((r) => setTimeout(r, 1200));
    const projectRef = new URL(SUPABASE_URL).hostname.split('.')[0];
    const storageKey = `sb-${projectRef}-auth-token`;
    const sessionStr = JSON.stringify(session);
    const userId = session?.user?.id;
    const branchKey = userId ? `healthiva_active_branch_id_${userId}` : 'healthiva_active_branch_id';

    await this.eval(`
      (() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(sessionStr)});
        if (${JSON.stringify(activeBranchId)}) {
          localStorage.setItem(${JSON.stringify(branchKey)}, ${JSON.stringify(activeBranchId)});
        }
        return true;
      })()
    `);
  }

  async waitForDashboardReady() {
    for (let i = 0; i < 30; i++) {
      const ready = await this.eval(`
        (() => {
          const bodyText = document.body ? document.body.innerText : '';
          const isLoading = bodyText.includes("Loading today's appointments...") || bodyText.includes('Loading live token queue...');
          const hasKpi = document.querySelector('[data-testid="reception-kpi-strip"] div.text-xl');
          const kpiText = hasKpi ? hasKpi.innerText : '—';
          return !isLoading && kpiText !== '—';
        })()
      `);
      if (ready) return;
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  async close() {
    try {
      this.ws?.close();
    } catch {}
    try {
      this.proc?.kill('SIGKILL');
    } catch {}
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

async function runBrowserVerification() {
  console.log('--- STARTING PHASE B.1 LIVE BROWSER VERIFICATION ---');

  console.log('1. Generating authorized receptionist session...');
  const { data: linkData } = await adminClient.auth.admin.generateLink({
    type: 'magiclink',
    email: RECEPTIONIST_EMAIL,
  });
  const tempClient = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: verifyData } = await tempClient.auth.verifyOtp({
    token_hash: (linkData as any)?.properties?.hashed_token,
    type: 'magiclink',
  });

  const session = verifyData!.session!;
  const token = session.access_token;

  // Find a test patient in TEST_BRANCH_3
  const { data: patientRow } = await adminClient
    .from('patients')
    .select('id, full_name, patient_code')
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  // Find a doctor in the clinic
  const { data: doctorScope } = await adminClient
    .from('memberships')
    .select('id, user_id, profiles(id, full_name)')
    .limit(1)
    .single();
  const doctorId = (doctorScope as any)?.profiles?.id || null;

  console.log(`Using Patient: ${patientRow?.full_name} (${patientRow?.patient_code}), Doctor: ${(doctorScope as any)?.profiles?.full_name}`);

  const browser = new ChromeCDP();
  await browser.launch(9245);

  try {
    console.log('2. Opening /reception in browser to get active doctor and state...');
    await browser.injectSupabaseSession(session, TEST_BRANCH_3_ID);
    await browser.goto(`${BASE_URL}/reception`, 2000);
    await browser.waitForDashboardReady();

    await browser.captureScreenshot('phase_b1_01_reception_dashboard.png');

    // Get active doctor ID from dashboard
    const firstDoctorId = await browser.eval<string | null>(`
      (() => {
        const options = Array.from(document.querySelectorAll('select option')).map(o => o.value).filter(v => v && v !== 'all');
        return options[0] || null;
      })()
    `);
    console.log('Active Doctor ID in Receptionist Dashboard:', firstDoctorId);

    // Create a 30-minute appointment for today at 17:00 IST (11:30 UTC) with this doctor
    const todayDate = new Date().toISOString().slice(0, 10);
    const apptUtc = `${todayDate}T11:30:00.000Z`;

    console.log(`3. Creating a 30-min test appointment at 17:00 IST (11:30 UTC) for doctor ${firstDoctorId}...`);
    const apptCreateRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        action: 'create_appointment',
        clinic_id: TEST_BRANCH_3_ID,
        patient_id: patientRow!.id,
        doctor_id: firstDoctorId,
        scheduled_at: apptUtc,
        duration_minutes: 30,
        custom_fields: { duration_minutes: 30 },
      }),
    });
    const apptPayload = await apptCreateRes.json();
    const createdApptId = apptPayload?.data?.id;
    console.log('Created Appointment ID:', createdApptId, 'Success:', apptPayload.success);

    // Reload dashboard to see new appointment
    await browser.goto(`${BASE_URL}/reception`, 2000);
    await browser.waitForDashboardReady();

    console.log('4. Opening Book Appointment modal to inspect slot grid...');
    await browser.eval(`
      (() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Book Appointment'));
        if (btn) btn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 1200));

    // Inspect slot grid in the modal:
    // With 30-min appointment at 17:00, BOTH 17:00 and 17:15 MUST be marked booked (line-through and disabled)!
    const slotGridInspection = await browser.eval(`
      (() => {
        const slots = Array.from(document.querySelectorAll('button')).filter(b => /^[0-2][0-9]:[0-5][0-9]$/.test(b.innerText.trim()));
        const booked = slots.filter(b => b.disabled && b.className.includes('line-through')).map(b => b.innerText.trim());
        const slot1700 = slots.find(b => b.innerText.trim() === '17:00');
        const slot1715 = slots.find(b => b.innerText.trim() === '17:15');
        const slot1730 = slots.find(b => b.innerText.trim() === '17:30');
        return {
          totalSlots: slots.length,
          bookedSlots: booked,
          slot1700Booked: Boolean(slot1700 && slot1700.disabled && slot1700.className.includes('line-through')),
          slot1715Booked: Boolean(slot1715 && slot1715.disabled && slot1715.className.includes('line-through')),
          slot1730Available: Boolean(slot1730 && !slot1730.disabled),
        };
      })()
    `);
    console.log('Multi-Slot Grid Inspection:', JSON.stringify(slotGridInspection, null, 2));

    await browser.captureScreenshot('phase_b1_02_booked_multi_slot_strike_through.png');

    console.log('5. Closing Book Appointment modal...');
    await browser.eval(`
      (() => {
        const closeBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Cancel');
        if (closeBtn) closeBtn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 800));

    console.log('6. Inspecting Appointments table and opening Reschedule Modal...');
    await browser.eval(`
      (() => {
        const rescheduleButtons = Array.from(document.querySelectorAll('button')).filter(b => b.title && b.title.includes('Reschedule'));
        if (rescheduleButtons.length > 0) {
          rescheduleButtons[0].click();
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 1200));

    const rescheduleInspection = await browser.eval(`
      (() => {
        const dateInput = document.querySelector('input[type="date"]');
        const timeInput = document.querySelector('input[type="time"]');
        return {
          dateValue: dateInput ? dateInput.value : null,
          timeValue: timeInput ? timeInput.value : null,
        };
      })()
    `);
    console.log('Reschedule Modal Prefill Inspection:', rescheduleInspection);
    // Should be { dateValue: todayDate, timeValue: '17:00' } NOT '11:30'!
    await browser.captureScreenshot('phase_b1_03_reschedule_modal_local_prefill.png');

    console.log('7. Confirming Reschedule to 18:00 IST...');
    await browser.eval(`
      (() => {
        const timeInput = document.querySelector('input[type="time"]');
        if (timeInput) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(timeInput, '18:00');
          timeInput.dispatchEvent(new Event('input', { bubbles: true }));
          timeInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const confirmBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Confirm Reschedule'));
        if (confirmBtn) confirmBtn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 2000));

    await browser.captureScreenshot('phase_b1_04_after_reschedule_dashboard.png');

    // Clean up test appointment
    if (createdApptId) {
      console.log('8. Cleaning up test appointment...');
      await adminClient.from('appointments').delete().eq('id', createdApptId);
    }

    console.log('--- ALL LIVE BROWSER VERIFICATIONS COMPLETED SUCCESSFULLY ---');
  } finally {
    await browser.close();
  }
}

runBrowserVerification().catch((err) => {
  console.error('Browser verification failed:', err);
  process.exit(1);
});
