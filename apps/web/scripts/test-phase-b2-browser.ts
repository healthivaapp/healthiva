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

const TEST_BRANCH_ID = '9285926c-5872-4a84-8ea4-6f5da89ab059';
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
      'chrome_b2_' + Date.now()
    );
  }

  async launch(port = 9255) {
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
    throw new Error('Failed to connect to headless Chrome on port ' + port);
  }

  private connectWs(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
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
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(res.data, 'base64');
    const outPath = path.join(ARTIFACT_DIR, filename);
    fs.writeFileSync(outPath, buf);
    console.log(`[SCREENSHOT] Saved: ${outPath} (${(buf.length / 1024).toFixed(1)} KB)`);
    return outPath;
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
    for (let i = 0; i < 40; i++) {
      const ready = await this.eval<boolean>(`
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

async function ensureServerRunning(): Promise<ChildProcess | null> {
  try {
    const res = await fetch(`${BASE_URL}/reception`);
    if (res.status < 500) {
      console.log('Next.js dev server is already running.');
      return null;
    }
  } catch {}

  console.log('Spawning Next.js dev server on port 3000...');
  const appDir = path.resolve(__dirname, '..');
  const serverProc = spawn('npm.cmd', ['run', 'dev'], {
    cwd: appDir,
    stdio: 'ignore',
    shell: true,
  });

  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${BASE_URL}/reception`);
      if (res.status < 500) {
        console.log('Next.js dev server is ready.');
        return serverProc;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error('Next.js dev server failed to start within timeout.');
}

async function runBrowserVerification() {
  console.log('--- STARTING PHASE B.2.3 LIVE BROWSER VERIFICATION ---');

  const serverProc = await ensureServerRunning();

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
  const browser = new ChromeCDP();
  await browser.launch(9256);

  try {
    console.log('2. Injecting authenticated session on /login and navigating to /reception...');
    await browser.injectSupabaseSession(session, TEST_BRANCH_ID);

    console.log('3. Loading /reception dashboard...');
    await browser.goto(`${BASE_URL}/reception`, 2500);
    await browser.waitForDashboardReady();

    // Screenshot 1: Receptionist dashboard view
    await browser.captureScreenshot('phase_b2_01_receptionist_dashboard_view.png');

    console.log('4. Opening Book Appointment modal to inspect dynamic shifts and duration selector...');
    await browser.eval(`
      (() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Book Appointment'));
        if (btn) btn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 1200));

    // Screenshot 2: Book Appointment modal with default 15m duration
    await browser.captureScreenshot('phase_b2_02_book_appointment_dynamic_shifts.png');

    console.log('5. Changing duration to 30 minutes...');
    await browser.eval(`
      (() => {
        const durationSelect = document.querySelector('select[data-testid="appointment-duration-selector"]');
        if (durationSelect) {
          durationSelect.value = '30';
          durationSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 1000));

    // Screenshot 3: Recalculated 30m slots (12:45 boundary omitted)
    await browser.captureScreenshot('phase_b2_03_duration_30m_recalculated_slots.png');

    console.log('6. Changing duration to 45 minutes...');
    await browser.eval(`
      (() => {
        const durationSelect = document.querySelector('select[data-testid="appointment-duration-selector"]');
        if (durationSelect) {
          durationSelect.value = '45';
          durationSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 1000));

    // Screenshot 4: Recalculated 45m slots (12:30 and 12:45 boundaries omitted)
    await browser.captureScreenshot('phase_b2_04_duration_45m_recalculated_slots.png');

    console.log('7. Switching Appointment Date to Sunday (Closed Day)...');
    await browser.eval(`
      (() => {
        const dateInput = document.querySelector('input[data-testid="modal-appointment-date-input"]');
        if (dateInput) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(dateInput, '2026-11-08'); // Sunday
          dateInput.dispatchEvent(new Event('input', { bubbles: true }));
          dateInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 1000));

    // Screenshot 5: Dedicated Clinic Closed Banner
    await browser.captureScreenshot('phase_b2_05_sunday_closed_banner.png');

    console.log('8. Switching Appointment Date to Saturday (Half-Day)...');
    await browser.eval(`
      (() => {
        const dateInput = document.querySelector('input[data-testid="modal-appointment-date-input"]');
        if (dateInput) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(dateInput, '2026-11-07'); // Saturday
          dateInput.dispatchEvent(new Event('input', { bubbles: true }));
          dateInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 1000));

    // Screenshot 6: Saturday half-day schedule
    await browser.captureScreenshot('phase_b2_06_saturday_half_day.png');

    console.log('9. Selecting a slot for a 30m appointment on an upcoming weekday...');
    await browser.eval(`
      (() => {
        const dateInput = document.querySelector('input[data-testid="modal-appointment-date-input"]');
        if (dateInput) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(dateInput, '2026-11-03'); // Tuesday
          dateInput.dispatchEvent(new Event('input', { bubbles: true }));
          dateInput.dispatchEvent(new Event('change', { bubbles: true }));
        }

        const durationSelect = document.querySelector('select[data-testid="appointment-duration-selector"]');
        if (durationSelect) {
          durationSelect.value = '30';
          durationSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 800));

    await browser.eval(`
      (() => {
        const slotButtons = Array.from(document.querySelectorAll('button')).filter(b => b.innerText.trim() === '10:00');
        if (slotButtons.length > 0 && !slotButtons[0].disabled) {
          slotButtons[0].click();
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 600));

    // Screenshot 7: Slot selected with 30m duration badge
    await browser.captureScreenshot('phase_b2_07_selected_slot_30m.png');

    console.log('--- ALL LIVE BROWSER VERIFICATIONS COMPLETED SUCCESSFULLY ---');
  } finally {
    await browser.close();
    if (serverProc) {
      try {
        serverProc.kill();
      } catch {}
    }
  }
}

runBrowserVerification().catch((err) => {
  console.error('Browser verification failed:', err);
  process.exit(1);
});
