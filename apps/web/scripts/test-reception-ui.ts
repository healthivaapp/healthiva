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
      'C:\\Users\\Admin\\.gemini\\antigravity\\brain\\81826e1b-edbf-48f5-b2ec-1ce5fe3c7f9f\\scratch',
      'chrome_test_' + Date.now()
    );
  }

  async launch(port = 9233) {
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
        '--window-size=1440,900',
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
          if (msg.method === 'Runtime.consoleAPICalled') {
            console.log('[BROWSER CONSOLE]:', msg.params.type, msg.params.args.map((a: any) => a.value || a.description).join(' '));
          }
          if (msg.method === 'Network.requestWillBeSent') {
            const url = msg.params.request.url;
            if (url.includes('/api/')) console.log('[BROWSER REQ]:', msg.params.request.method, url);
          }
          if (msg.method === 'Network.responseReceived') {
            const url = msg.params.response.url;
            if (url.includes('/api/')) console.log('[BROWSER RESP]:', msg.params.response.status, url);
          }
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

async function main() {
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

  const browser = new ChromeCDP();
  await browser.launch(9233);
  try {
    await browser.injectSupabaseSession(verifyData!.session, TEST_BRANCH_3_ID);
    await browser.goto(`${BASE_URL}/reception`, 1500);
    await browser.waitForDashboardReady();

    // Check with nativeInputValueSetter + InputEvent
    await browser.eval(`
      (() => {
        const input = document.querySelector('input[placeholder*="Quick patient lookup"]');
        input.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, 'Test');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()
    `);

    await new Promise((r) => setTimeout(r, 1200));

    const check = await browser.eval(`
      (() => {
        const dropdown = document.querySelector('.relative.flex-1 div.absolute');
        return {
          hasDropdown: Boolean(dropdown),
          text: dropdown?.innerText || ''
        };
      })()
    `);
    console.log('CHECK RESULT:', check);
  } finally {
    await browser.close();
  }
}

main().catch(console.error);
