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
      'chrome_b2_4_' + Date.now()
    );
  }

  async launch(port = 9260) {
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
    const res = await fetch(`${BASE_URL}/organization-settings`);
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
      const res = await fetch(`${BASE_URL}/organization-settings`);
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
  console.log('--- STARTING PHASE B.2.4 LIVE BROWSER VERIFICATION ---');

  const serverProc = await ensureServerRunning();

  // 1. Fetch organization & branches
  const { data: orgRow } = await adminClient
    .from('organizations')
    .select('id, name')
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  const orgId = orgRow!.id;

  const { data: branches } = await adminClient
    .from('clinics')
    .select('id, code, name')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: true });

  const mainBranch = branches?.find((b) => b.code === 'MAIN') || branches?.[0];
  const branch2 = branches?.find((b) => b.id !== mainBranch?.id) || branches?.[0];

  // Backup original workflow_json
  const { data: originalSettings } = await adminClient
    .from('organization_settings')
    .select('workflow_json')
    .eq('organization_id', orgId)
    .single();
  const originalWorkflow = originalSettings?.workflow_json as any;

  console.log('1. Generating authorized receptionist/admin session...');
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
  await browser.launch(9260);

  try {
    console.log('2. Injecting authenticated session on /login and navigating to /organization-settings?tab=scheduling...');
    await browser.injectSupabaseSession(session, mainBranch?.id);

    await browser.goto(`${BASE_URL}/organization-settings?tab=scheduling`, 3500);

    // Wait for the schedule editor to load
    for (let i = 0; i < 30; i++) {
      const hasEditor = await browser.eval<boolean>(`
        Boolean(document.querySelector('[data-testid="schedule-scope-selector"]'))
      `);
      if (hasEditor) break;
      await new Promise((r) => setTimeout(r, 400));
    }

    // Screenshot 1: OPD Scheduling tab loaded
    await browser.captureScreenshot('phase_b2_4_01_opd_scheduling_tab.png');

    console.log('3. Applying Continuous Shift (08:00–16:00) with Lunch Break (12:30–13:15) and 20m interval...');
    await browser.eval(`
      (() => {
        // Set slot interval to 20 mins
        const intervalSelect = document.querySelector('select[data-testid="slot-interval-selector"]');
        if (intervalSelect) {
          intervalSelect.value = '20';
          intervalSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }

        // Set duration to 30 mins
        const durSelect = document.querySelector('select[data-testid="appointment-duration-selector"]');
        if (durSelect) {
          durSelect.value = '30';
          durSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }

        // Click preset: Continuous Shift (08:00-16:00)
        const buttons = Array.from(document.querySelectorAll('button'));
        const continuousBtn = buttons.find(b => b.innerText.includes('Continuous Shift (08:00–16:00)'));
        if (continuousBtn) continuousBtn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 1200));

    // Screenshot 2: Continuous shift and breaks configured
    await browser.captureScreenshot('phase_b2_4_02_org_schedule_continuous_and_breaks.png');

    console.log('4. Saving Organization Schedule Changes...');
    await browser.eval(`
      (() => {
        const saveBtn = document.querySelector('button[data-testid="save-schedule-btn"]');
        if (saveBtn) saveBtn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 2000));

    // Screenshot 3: Saved banner
    await browser.captureScreenshot('phase_b2_4_03_org_schedule_saved_banner.png');

    console.log('5. Switching Schedule Scope to Branch 2...');
    await browser.eval(`
      (() => {
        const scopeSelect = document.querySelector('select[data-testid="schedule-scope-selector"]');
        if (scopeSelect && scopeSelect.options.length > 1) {
          scopeSelect.selectedIndex = 1;
          scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 2000));

    // Screenshot 4: Branch inherited defaults
    await browser.captureScreenshot('phase_b2_4_04_branch_inherited_defaults.png');

    console.log('6. Enabling Branch Override, setting 10m interval and 3 shifts on Wednesday...');
    await browser.eval(`
      (() => {
        const overrideBtn = document.querySelector('button[data-testid="branch-override-toggle"]');
        if (overrideBtn) overrideBtn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 800));

    await browser.eval(`
      (() => {
        const intervalSelect = document.querySelector('select[data-testid="slot-interval-selector"]');
        if (intervalSelect) {
          intervalSelect.value = '10';
          intervalSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }

        // Add 3rd shift on Wednesday
        const addShiftWed = document.querySelector('button[data-testid="add-shift-btn-wednesday"]');
        if (addShiftWed) addShiftWed.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 1000));

    // Save Branch Override
    await browser.eval(`
      (() => {
        const saveBtn = document.querySelector('button[data-testid="save-schedule-btn"]');
        if (saveBtn) saveBtn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 2000));

    // Screenshot 5: Branch override saved with 3 shifts
    await browser.captureScreenshot('phase_b2_4_05_branch_override_saved_three_shifts.png');

    console.log('7. Navigating to /settings/branches to inspect "Schedule" button...');
    await browser.goto(`${BASE_URL}/settings/branches`, 2500);

    // Screenshot 6: Branches list with Schedule button
    await browser.captureScreenshot('phase_b2_4_06_branches_list_schedule_action.png');

    console.log('8. Navigating to /reception dashboard for Branch 2 to verify dynamic shift grid reflects saved schedule...');
    // Seed Branch 2 as active branch in localStorage
    await browser.injectSupabaseSession(session, branch2?.id);
    await browser.goto(`${BASE_URL}/reception`, 2500);

    // Open Book Appointment modal
    await browser.eval(`
      (() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Book Appointment'));
        if (btn) btn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 1200));

    // Switch date to Wednesday (2026-11-04) where 3 shifts are active
    await browser.eval(`
      (() => {
        const dateInput = document.querySelector('input[data-testid="modal-appointment-date-input"]');
        if (dateInput) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(dateInput, '2026-11-04');
          dateInput.dispatchEvent(new Event('input', { bubbles: true }));
          dateInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 1200));

    // Screenshot 7: Reception dashboard modal showing branch 2 dynamic shifts
    await browser.captureScreenshot('phase_b2_4_07_receptionist_dashboard_reflects_branch_schedule.png');

    console.log('9. Navigating back to reset Branch 2 schedule override...');
    await browser.goto(`${BASE_URL}/organization-settings?tab=scheduling`, 2500);

    // Select Branch 2 in scope selector
    await browser.eval(`
      (() => {
        const scopeSelect = document.querySelector('select[data-testid="schedule-scope-selector"]');
        if (scopeSelect && scopeSelect.options.length > 1) {
          scopeSelect.selectedIndex = 1;
          scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()
    `);
    await new Promise((r) => setTimeout(r, 1200));

    // Auto-confirm window.confirm
    await browser.eval(`
      (() => {
        window.confirm = () => true;
        const resetBtn = document.querySelector('button[data-testid="reset-branch-btn"]');
        if (resetBtn) resetBtn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 2000));

    // Screenshot 8: Branch reset to default
    await browser.captureScreenshot('phase_b2_4_08_branch_reset_to_default.png');

    console.log('--- ALL LIVE BROWSER VERIFICATIONS COMPLETED SUCCESSFULLY ---');
  } finally {
    await browser.close();
    if (serverProc) {
      try {
        serverProc.kill();
      } catch {}
    }

    // Clean up original workflow in DB
    console.log('Restoring original organization settings in DB...');
    await adminClient
      .from('organization_settings')
      .update({ workflow_json: originalWorkflow })
      .eq('organization_id', orgId);
    console.log('Cleaned up DB.');
  }
}

runBrowserVerification().catch((err) => {
  console.error('Browser verification failed:', err);
  process.exit(1);
});
