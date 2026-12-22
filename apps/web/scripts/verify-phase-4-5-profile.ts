import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { createClient } from '@supabase/supabase-js';
import { getInitials } from '../lib/avatar';

// Load .env.local
const envPath = path.resolve(__dirname, '../.env.local');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  for (const line of envContent.split(/\r?\n/)) {
    const match = line.match(/^([^#=]+)=(.*)$/);
    if (match) {
      process.env[match[1].trim()] = match[2].trim();
    }
  }
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const BASE_URL = 'http://localhost:3000';

const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

interface TestRecord {
  id: string;
  category: string;
  title: string;
  passed: boolean;
  detail: string;
}

const results: TestRecord[] = [];

function record(id: string, category: string, title: string, passed: boolean, detail: string) {
  results.push({ id, category, title, passed, detail });
  console.log(`${passed ? '✅ PASS' : '❌ FAIL'} [${id}] ${title} — ${detail}`);
}

// Non-destructive session generator via magiclink + verifyOtp
async function getSessionForEmail(email: string): Promise<{ token: string; userId: string; session: any }> {
  const { data: linkData, error: linkErr } = await adminClient.auth.admin.generateLink({
    type: 'magiclink',
    email,
  });
  if (linkErr || !linkData?.properties?.hashed_token) {
    throw new Error(`Failed to generate link for ${email}: ${linkErr?.message}`);
  }
  const tempClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: verifyData, error: verifyErr } = await tempClient.auth.verifyOtp({
    token_hash: linkData.properties.hashed_token,
    type: 'magiclink',
  });
  if (verifyErr || !verifyData?.session?.access_token || !verifyData.user) {
    throw new Error(`Failed to verify OTP for ${email}: ${verifyErr?.message}`);
  }
  return {
    token: verifyData.session.access_token,
    userId: verifyData.user.id,
    session: verifyData.session,
  };
}

class ChromeCDP {
  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private msgId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  private userDataDir: string;

  constructor() {
    this.userDataDir = path.join(
      'C:\\Users\\Admin\\.gemini\\antigravity\\brain\\81826e1b-edbf-48f5-b2ec-1ce5fe3c7f9f\\scratch',
      'chrome_phase45_' + Date.now()
    );
  }

  async launch(port = 9231) {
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
          const targets: any[] = await res.json();
          const pageTarget = targets.find((t) => t.type === 'page');
          if (pageTarget?.webSocketDebuggerUrl) {
            await this.connectWs(pageTarget.webSocketDebuggerUrl);
            await this.send('Page.enable');
            await this.send('Runtime.enable');
            await this.send('DOM.enable');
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

  async goto(url: string, waitMs = 2000) {
    await this.send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, waitMs));
    for (let i = 0; i < 30; i++) {
      const state = await this.eval(`({
        ready: document.readyState,
        busy: Boolean(document.querySelector('[aria-busy="true"]')),
        headerText: document.querySelector('header') ? document.querySelector('header').innerText : '',
        text: document.body ? document.body.innerText : ''
      })`);
      if (
        state?.ready === 'complete' &&
        !state?.busy &&
        state?.headerText &&
        !state?.headerText.includes('Loading...') &&
        !state?.text?.includes('Verifying clinic session...') &&
        !state?.text?.includes('Verifying workspace access...')
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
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

  async setReactInputValue(selector: string, newValue: string) {
    await this.eval(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      if (!input) return false;
      const lastValue = input.value;
      input.value = ${JSON.stringify(newValue)};
      const event = new Event('input', { bubbles: true });
      const tracker = input._valueTracker;
      if (tracker) {
        tracker.setValue(lastValue);
      }
      input.dispatchEvent(event);
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 250));
  }

  async injectSupabaseSession(session: any) {
    await this.send('Page.navigate', { url: `${BASE_URL}/login` });
    await new Promise((r) => setTimeout(r, 1200));
    const projectRef = new URL(SUPABASE_URL).hostname.split('.')[0];
    const storageKey = `sb-${projectRef}-auth-token`;
    const sessionStr = JSON.stringify(session);
    await this.eval(`
      (() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(sessionStr)});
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

async function main() {
  console.log('================================================================');
  console.log('HEALTHIVA PHASE 4.5 — PROFILE & ACCOUNT FOUNDATION VERIFICATION');
  console.log('================================================================\n');

  const HELIX_ORG_ID = 'c2531bc8-cd5b-4b26-96ea-a6ae70b4a647';
  const APEX_ORG_ID = '1072eadf-50b1-4d19-8987-95bcad51cfa6';

  // ---------------------------------------------------------------------------
  // 1. AVATAR INITIALS MATRIX (Section 41)
  // ---------------------------------------------------------------------------
  record('AVATAR-1', 'Avatar Matrix', '"Mohit Vora" -> "MV"', getInitials('Mohit Vora') === 'MV', `got "${getInitials('Mohit Vora')}"`);
  record('AVATAR-2', 'Avatar Matrix', '"Mohit" -> "M"', getInitials('Mohit') === 'M', `got "${getInitials('Mohit')}"`);
  record('AVATAR-3', 'Avatar Matrix', '"Rahul Patel" -> "RP"', getInitials('Rahul Patel') === 'RP', `got "${getInitials('Rahul Patel')}"`);
  record('AVATAR-4', 'Avatar Matrix', '"Dr. Amit Patel" -> "AP" (strips honorific)', getInitials('Dr. Amit Patel') === 'AP', `got "${getInitials('Dr. Amit Patel')}"`);
  record('AVATAR-5', 'Avatar Matrix', '"  Mohit Vora  " -> "MV" (whitespace trimmed)', getInitials('  Mohit Vora  ') === 'MV', `got "${getInitials('  Mohit Vora  ')}"`);
  record('AVATAR-6', 'Avatar Matrix', 'Empty/null name safe fallback', getInitials('', 'mohit@example.com') === 'M' && getInitials(null, null) === 'U', `got "${getInitials('', 'mohit@example.com')}" / "${getInitials(null, null)}"`);

  // Authenticate Personas non-destructively
  const ownerAuth = await getSessionForEmail('mohitvora617@gmail.com');
  const adminAuth = await getSessionForEmail('applicationdeveloper.617@gmail.com');
  const recAuth = await getSessionForEmail('developmentwork02@gmail.com');
  const apexOwnerAuth = await getSessionForEmail('qa.trial.723871@healthiva.test');

  // ---------------------------------------------------------------------------
  // 2. SECURITY TESTS (Section 39: Tests 1 - 13)
  // ---------------------------------------------------------------------------

  // SEC-1: Unauthenticated GET /api/profile -> denied (401)
  {
    const res = await fetch(`${BASE_URL}/api/profile`);
    record('SEC-1', 'Security', 'Unauthenticated GET /api/profile -> denied', res.status === 401, `HTTP ${res.status}`);
  }

  // SEC-2: Authenticated user GET /api/profile -> own profile only & no sensitive leaks
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      headers: { Authorization: `Bearer ${ownerAuth.token}` },
    });
    const body = await res.json();
    const hasNoSensitiveKeys =
      body.profile &&
      body.profile.organizationId === undefined &&
      body.profile.membershipId === undefined &&
      body.profile.userPermissions === undefined &&
      body.profile.customPermissions === undefined;
    record(
      'SEC-2',
      'Security',
      'Authenticated GET /api/profile returns own profile without sensitive internal IDs',
      res.status === 200 && body.success === true && body.profile.email === 'mohitvora617@gmail.com' && hasNoSensitiveKeys,
      `HTTP ${res.status}, email=${body.profile?.email}, role=${body.profile?.role}, initials=${body.profile?.avatarInitials}`
    );
  }

  // SEC-3: Authenticated user PATCH own allowed fields (fullName, mobile) -> success + initials update + restore
  {
    const patchRes = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${ownerAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fullName: 'Mohit Shah',
        mobile: '9876543219',
      }),
    });
    const patchBody = await patchRes.json();
    const updatedOk =
      patchRes.status === 200 &&
      patchBody.profile?.fullName === 'Mohit Shah' &&
      patchBody.profile?.avatarInitials === 'MS' &&
      patchBody.profile?.mobile === '9876543219';

    // Restore back to Mohit vora
    const restoreRes = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${ownerAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fullName: 'Mohit vora',
        mobile: '9876543210',
      }),
    });
    const restoreBody = await restoreRes.json();

    record(
      'SEC-3',
      'Security',
      'Authenticated PATCH own allowed fields (fullName, mobile) + initials recalculation (MV -> MS -> MV)',
      updatedOk && restoreRes.status === 200 && restoreBody.profile?.avatarInitials === 'MV',
      `PATCH status=${patchRes.status}, updatedInitials=${patchBody.profile?.avatarInitials}, restoredInitials=${restoreBody.profile?.avatarInitials}`
    );
  }

  // SEC-4: PATCH another user's ID -> denied (403)
  {
    const resQuery = await fetch(`${BASE_URL}/api/profile?userId=${adminAuth.userId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fullName: 'Hacked Name' }),
    });
    const resBodyParam = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: adminAuth.userId, fullName: 'Hacked Name' }),
    });
    record(
      'SEC-4',
      'Security',
      'PATCH another user ID (query or body) -> denied (403)',
      resQuery.status === 403 && resBodyParam.status === 403,
      `queryStatus=${resQuery.status}, bodyStatus=${resBodyParam.status}`
    );
  }

  // SEC-5: Attempt organization_id modification -> denied (403)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ organization_id: APEX_ORG_ID, fullName: 'Manshi sojitra' }),
    });
    record('SEC-5', 'Security', 'Attempt organization_id modification -> denied (403)', res.status === 403, `HTTP ${res.status}`);
  }

  // SEC-6: Attempt role modification -> denied (403)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ role: 'owner', role_id: '11111111-1111-1111-1111-111111111111' }),
    });
    record('SEC-6', 'Security', 'Attempt role modification -> denied (403)', res.status === 403, `HTTP ${res.status}`);
  }

  // SEC-7: Attempt membership modification -> denied (403)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ is_primary_owner: true, org_authority: 'primary_owner' }),
    });
    record('SEC-7', 'Security', 'Attempt membership / org_authority modification -> denied (403)', res.status === 403, `HTTP ${res.status}`);
  }

  // SEC-8: Attempt branch modification -> denied (403)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ default_clinic_id: 'some-clinic-id', branch_scope: ['all'] }),
    });
    record('SEC-8', 'Security', 'Attempt branch / default_clinic_id modification -> denied (403)', res.status === 403, `HTTP ${res.status}`);
  }

  // SEC-9: Attempt RBAC modification -> denied (403)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ permission_mode: 'custom', custom_permissions: ['org.manage', 'staff.manage'] }),
    });
    record('SEC-9', 'Security', 'Attempt RBAC permissions modification -> denied (403)', res.status === 403, `HTTP ${res.status}`);
  }

  // SEC-10: Attempt doctor authorization / NMC modification -> denied (403)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ doctor_reg_no: 'MCI-99999', can_prescribe: true }),
    });
    record('SEC-10', 'Security', 'Attempt doctor_reg_no / can_prescribe modification -> denied (403)', res.status === 403, `HTTP ${res.status}`);
  }

  // SEC-11: Cross-tenant profile access -> denied (403)
  {
    const resOrg = await fetch(`${BASE_URL}/api/profile?organizationId=${APEX_ORG_ID}`, {
      headers: { Authorization: `Bearer ${ownerAuth.token}` },
    });
    const resUser = await fetch(`${BASE_URL}/api/profile?userId=${apexOwnerAuth.userId}`, {
      headers: { Authorization: `Bearer ${ownerAuth.token}` },
    });
    record(
      'SEC-11',
      'Security',
      'Cross-tenant & cross-user GET /api/profile -> denied (403)',
      resOrg.status === 403 && resUser.status === 403,
      `crossOrgStatus=${resOrg.status}, crossUserStatus=${resUser.status}`
    );
  }

  // SEC-12: Email modification attempt -> denied (403)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${ownerAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: 'newemail@example.com' }),
    });
    record('SEC-12', 'Security', 'Email modification attempt -> denied (403)', res.status === 403, `HTTP ${res.status}`);
  }

  // SEC-13: Password flow uses existing Supabase Auth updateUser({ password })
  {
    const anonClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: signIn } = await anonClient.auth.signInWithPassword({
      email: 'qa.trial.723871@healthiva.test',
      password: 'TestPassword@123',
    });
    const { error: pwErr1 } = await anonClient.auth.updateUser({
      password: 'TestPassword@456',
    });
    const { error: pwErr2 } = await anonClient.auth.updateUser({
      password: 'TestPassword@123',
    });
    record(
      'SEC-13',
      'Security',
      'Authenticated password change uses Supabase Auth updateUser({ password }) and restores cleanly',
      Boolean(signIn?.session) && !pwErr1 && !pwErr2,
      `sessionValid=${Boolean(signIn?.session)}, err1=${pwErr1?.message || 'none'}, err2=${pwErr2?.message || 'none'}`
    );
  }

  // ---------------------------------------------------------------------------
  // 3. ROLE TEST MATRIX (Section 40: Owner, Co-Owner/Admin, Doctor, Receptionist, Pharmacist)
  // ---------------------------------------------------------------------------

  // ROLE-1: OWNER (Primary Owner of Helix care)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      headers: { Authorization: `Bearer ${ownerAuth.token}` },
    });
    const body = await res.json();
    record(
      'ROLE-1',
      'Role Matrix',
      'OWNER profile: role="Owner", org="Helix care", branchAccess="All authorized branches", professional=null',
      res.status === 200 &&
        body.profile?.role === 'Owner' &&
        body.profile?.organizationName === 'Helix care' &&
        body.profile?.branchAccess === 'All authorized branches' &&
        body.professional === null,
      `role=${body.profile?.role}, org=${body.profile?.organizationName}, branchAccess=${body.profile?.branchAccess}, professional=${JSON.stringify(body.professional)}`
    );
  }

  // ROLE-2: CO-OWNER / ADMINISTRATOR (Khushi patel in Helix care)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    const body = await res.json();
    record(
      'ROLE-2',
      'Role Matrix',
      'CO-OWNER / ADMINISTRATOR profile: role="Administrator", org="Helix care", branchAccess="All authorized branches", professional=null',
      res.status === 200 &&
        body.profile?.role === 'Administrator' &&
        body.profile?.organizationName === 'Helix care' &&
        body.profile?.branchAccess === 'All authorized branches' &&
        body.professional === null,
      `role=${body.profile?.role}, org=${body.profile?.organizationName}, branchAccess=${body.profile?.branchAccess}, professional=${JSON.stringify(body.professional)}`
    );
  }

  // ROLE-3: DOCTOR
  const { data: khushiMem } = await adminClient
    .from('memberships')
    .select('id, org_authority')
    .eq('organization_id', HELIX_ORG_ID)
    .eq('user_id', adminAuth.userId)
    .single();
  const { data: khushiProf } = await adminClient
    .from('profiles')
    .select('doctor_reg_no')
    .eq('id', adminAuth.userId)
    .single();

  try {
    await adminClient
      .from('memberships')
      .update({ org_authority: 'none' })
      .eq('id', khushiMem!.id);
    await adminClient
      .from('profiles')
      .update({ doctor_reg_no: 'GJ-MC-44210' })
      .eq('id', adminAuth.userId);

    const res = await fetch(`${BASE_URL}/api/profile`, {
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    const body = await res.json();
    record(
      'ROLE-3',
      'Role Matrix',
      'DOCTOR profile: role="Doctor", professional section visible with specialty & doctorRegNo',
      res.status === 200 &&
        body.profile?.role === 'Doctor' &&
        body.professional !== null &&
        Boolean(body.professional?.specialty) &&
        body.professional?.doctorRegNo === 'GJ-MC-44210',
      `role=${body.profile?.role}, professional=${JSON.stringify(body.professional)}`
    );
  } finally {
    await adminClient
      .from('memberships')
      .update({ org_authority: khushiMem?.org_authority || 'administrator' })
      .eq('id', khushiMem!.id);
    await adminClient
      .from('profiles')
      .update({ doctor_reg_no: khushiProf?.doctor_reg_no ?? null })
      .eq('id', adminAuth.userId);
  }

  // ROLE-4: RECEPTIONIST (Manshi sojitra in Helix care)
  {
    const res = await fetch(`${BASE_URL}/api/profile`, {
      headers: { Authorization: `Bearer ${recAuth.token}` },
    });
    const body = await res.json();
    record(
      'ROLE-4',
      'Role Matrix',
      'RECEPTIONIST profile: role="Receptionist", org="Helix care", scoped branchAccess, professional=null',
      res.status === 200 &&
        body.profile?.role === 'Receptionist' &&
        body.profile?.organizationName === 'Helix care' &&
        body.profile?.branchAccess === '2 authorized branches' &&
        body.professional === null,
      `role=${body.profile?.role}, branchAccess=${body.profile?.branchAccess}, professional=${JSON.stringify(body.professional)}`
    );
  }

  // ROLE-5: PHARMACIST
  const { data: manshiMem } = await adminClient
    .from('memberships')
    .select('id')
    .eq('organization_id', HELIX_ORG_ID)
    .eq('user_id', recAuth.userId)
    .single();

  try {
    await adminClient
      .from('membership_roles')
      .update({ role_id: '44444444-4444-4444-4444-444444444444' })
      .eq('membership_id', manshiMem!.id);

    const res = await fetch(`${BASE_URL}/api/profile`, {
      headers: { Authorization: `Bearer ${recAuth.token}` },
    });
    const body = await res.json();
    record(
      'ROLE-5',
      'Role Matrix',
      'PHARMACIST profile: role="Pharmacist", org="Helix care", professional=null',
      res.status === 200 &&
        body.profile?.role === 'Pharmacist' &&
        body.profile?.organizationName === 'Helix care' &&
        body.professional === null,
      `role=${body.profile?.role}, professional=${JSON.stringify(body.professional)}`
    );
  } finally {
    await adminClient
      .from('membership_roles')
      .update({ role_id: '33333333-3333-3333-3333-333333333333' })
      .eq('membership_id', manshiMem!.id);
  }

  // ---------------------------------------------------------------------------
  // 4. REAL CHROME BROWSER UI & TOPBAR REGRESSION TESTS (Sections 42 & 46)
  // ---------------------------------------------------------------------------
  const chrome = new ChromeCDP();
  try {
    await chrome.launch(9231);

    // Log in as Primary Owner (Mohit vora) in real Chrome and open /profile directly
    await chrome.injectSupabaseSession(ownerAuth.session);
    await chrome.goto(`${BASE_URL}/profile`, 3000);

    // Wait for BranchProvider hydration in Topbar
    for (let i = 0; i < 15; i++) {
      const hasMV = await chrome.eval(`Boolean(document.querySelector('header') && document.querySelector('header').innerText.includes('MV'))`);
      if (hasMV) break;
      await new Promise((r) => setTimeout(r, 400));
    }

    // BROWSER-1: Topbar displays 2-letter initials ("MV")
    const topbarState = await chrome.eval(`(() => {
      const header = document.querySelector('header');
      return {
        text: header ? header.innerText : '',
        hasMV: header ? header.innerText.includes('MV') : false
      };
    })()`);
    record(
      'BROWSER-1',
      'Browser UI',
      'Topbar avatar renders shared 2-letter initials ("MV") for Mohit vora',
      Boolean(topbarState?.hasMV),
      `hasMV=${topbarState?.hasMV}`
    );

    // BROWSER-2: Open user dropdown in Topbar, wait for React commit, verify "Profile" link & "Sign Out" exist
    await chrome.eval(`(() => {
      const avatarBtn = Array.from(document.querySelectorAll('header button')).find(b => b.innerText.includes('MV'));
      if (avatarBtn) avatarBtn.click();
    })()`);
    await new Promise((r) => setTimeout(r, 350));

    const dropdownState = await chrome.eval(`(() => {
      const profileLink = document.querySelector('header a[href="/profile"]');
      const signOutBtn = Array.from(document.querySelectorAll('header button')).find(b => b.innerText.includes('Sign Out'));
      // Close dropdown after checking
      const avatarBtn = Array.from(document.querySelectorAll('header button')).find(b => b.innerText.includes('MV'));
      if (avatarBtn) avatarBtn.click();
      return {
        hasProfileLink: Boolean(profileLink),
        profileHref: profileLink ? profileLink.getAttribute('href') : null,
        hasSignOut: Boolean(signOutBtn)
      };
    })()`);
    await new Promise((r) => setTimeout(r, 200));

    record(
      'BROWSER-2',
      'Browser UI',
      'Topbar dropdown includes "Profile" (/profile) and "Sign Out"',
      Boolean(dropdownState?.hasProfileLink && dropdownState?.profileHref === '/profile' && dropdownState?.hasSignOut),
      `hasProfileLink=${dropdownState?.hasProfileLink}, href=${dropdownState?.profileHref}, hasSignOut=${dropdownState?.hasSignOut}`
    );

    // BROWSER-3, 4, 5: Inspect /profile DOM (pure JS inside chrome.eval)
    const profileDom = await chrome.eval(`(() => {
      const headerNameEl = document.querySelector('[data-testid="profile-header-name"]');
      const headerRoleEl = document.querySelector('[data-testid="profile-header-role"]');
      const headerEmailEl = document.querySelector('[data-testid="profile-header-email"]');
      const avatarEl = document.querySelector('[aria-label^="Avatar initials"]');
      const emailInput = document.querySelector('#profile-email');
      const verifiedBadgeEl = document.querySelector('[data-testid="profile-email-verified"]');
      const fileInputs = document.querySelectorAll('input[type="file"]').length;
      const saveBtnVisible = Array.from(document.querySelectorAll('button')).some(b => (b.textContent || '').includes('Save Changes'));
      const profSection = document.querySelector('[data-testid="professional-info-section"]');
      const workRoleEl = document.querySelector('[data-testid="work-role"]');
      const workOrgEl = document.querySelector('[data-testid="work-organization"]');
      const workBranchAccessEl = document.querySelector('[data-testid="work-branch-access"]');

      return {
        headerName: headerNameEl ? headerNameEl.textContent.trim() : null,
        headerRole: headerRoleEl ? headerRoleEl.textContent.trim() : null,
        headerEmail: headerEmailEl ? headerEmailEl.textContent.trim() : null,
        avatarText: avatarEl ? avatarEl.textContent.trim() : null,
        emailReadOnly: emailInput ? Boolean(emailInput.readOnly) : false,
        verifiedBadge: verifiedBadgeEl ? verifiedBadgeEl.textContent.trim() : null,
        fileInputs,
        saveBtnVisible,
        hasProfSection: Boolean(profSection),
        workRole: workRoleEl ? workRoleEl.textContent.trim() : null,
        workOrg: workOrgEl ? workOrgEl.textContent.trim() : null,
        workBranchAccess: workBranchAccessEl ? workBranchAccessEl.textContent.trim() : null,
      };
    })()`);

    record(
      'BROWSER-3',
      'Browser UI',
      'Profile Header renders MV initials, name, Owner badge, email, and ZERO file/image upload inputs',
      profileDom.avatarText === 'MV' &&
        profileDom.headerName === 'Mohit vora' &&
        profileDom.headerRole === 'Owner' &&
        profileDom.headerEmail === 'mohitvora617@gmail.com' &&
        profileDom.fileInputs === 0,
      `avatar=${profileDom.avatarText}, name=${profileDom.headerName}, role=${profileDom.headerRole}, fileInputs=${profileDom.fileInputs}`
    );

    record(
      'BROWSER-4',
      'Browser UI',
      'Personal Info: Email is read-only with Verified badge, Save Changes hidden when form is clean',
      profileDom.emailReadOnly === true &&
        profileDom.verifiedBadge === 'Verified' &&
        profileDom.saveBtnVisible === false,
      `emailReadOnly=${profileDom.emailReadOnly}, verifiedBadge=${profileDom.verifiedBadge}, saveBtnVisible=${profileDom.saveBtnVisible}`
    );

    record(
      'BROWSER-5',
      'Browser UI',
      'Work Info & Role-Aware Sections: Owner shows Role="Owner", Org="Helix care", BranchAccess="All authorized branches", and NO Doctor section',
      profileDom.workRole === 'Owner' &&
        profileDom.workOrg === 'Helix care' &&
        profileDom.workBranchAccess === 'All authorized branches' &&
        profileDom.hasProfSection === false,
      `workRole=${profileDom.workRole}, workOrg=${profileDom.workOrg}, hasProfSection=${profileDom.hasProfSection}`
    );

    // BROWSER-6: Live edit Full Name in browser DOM -> Save Changes appears -> Click Save -> Both Profile Header and Topbar update to "MS" without reload!
    await chrome.setReactInputValue('#profile-full-name', 'Mohit Shah');

    const dirtyCheck = await chrome.eval(`(() => {
      const saveBtn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').includes('Save Changes'));
      if (saveBtn) saveBtn.click();
      return Boolean(saveBtn);
    })()`);

    let afterSaveDom: any = { headerAvatar: null, headerName: null, topbarHasMS: false };
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise((r) => setTimeout(r, 500));
      afterSaveDom = await chrome.eval(`(() => {
        const avatarEl = document.querySelector('[aria-label^="Avatar initials"]');
        const nameEl = document.querySelector('[data-testid="profile-header-name"]');
        const headerEl = document.querySelector('header');
        return {
          headerAvatar: avatarEl ? avatarEl.textContent.trim() : null,
          headerName: nameEl ? nameEl.textContent.trim() : null,
          topbarHasMS: headerEl ? headerEl.innerText.includes('MS') : false
        };
      })()`);
      if (afterSaveDom.headerAvatar === 'MS' && afterSaveDom.topbarHasMS) {
        break;
      }
    }

    // Restore name back to "Mohit vora" via UI
    await chrome.setReactInputValue('#profile-full-name', 'Mohit vora');
    await chrome.eval(`(() => {
      const saveBtn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').includes('Save Changes'));
      if (saveBtn) saveBtn.click();
    })()`);
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise((r) => setTimeout(r, 500));
      const restoredCheck = await chrome.eval(`(() => {
        const avatarEl = document.querySelector('[aria-label^="Avatar initials"]');
        return avatarEl ? avatarEl.textContent.trim() : null;
      })()`);
      if (restoredCheck === 'MV') break;
    }

    record(
      'BROWSER-6',
      'Browser UI',
      'Live Name Edit in UI updates Profile Header & Topbar Avatar Initials (MV -> MS -> MV) via BranchContext synchronization',
      dirtyCheck &&
        afterSaveDom.headerAvatar === 'MS' &&
        afterSaveDom.headerName === 'Mohit Shah' &&
        Boolean(afterSaveDom.topbarHasMS),
      `dirtyBtnShown=${dirtyCheck}, headerAvatar=${afterSaveDom.headerAvatar}, topbarHasMS=${afterSaveDom.topbarHasMS}`
    );

    // BROWSER-7: Security section Change Password toggle in DOM
    await chrome.eval(`(() => {
      const changePwBtn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === 'Change Password');
      if (changePwBtn) changePwBtn.click();
    })()`);
    await new Promise((r) => setTimeout(r, 350));

    const securityCheck = await chrome.eval(`(() => {
      const newPwInput = document.querySelector('#profile-new-password');
      const confirmPwInput = document.querySelector('#profile-confirm-password');
      return {
        hasNewPw: Boolean(newPwInput),
        hasConfirmPw: Boolean(confirmPwInput)
      };
    })()`);
    record(
      'BROWSER-7',
      'Browser UI',
      'Security section toggles Change Password form with New & Confirm Password inputs',
      securityCheck.hasNewPw && securityCheck.hasConfirmPw,
      `hasNewPw=${securityCheck.hasNewPw}, hasConfirmPw=${securityCheck.hasConfirmPw}`
    );

    // BROWSER-8: Responsive layout check (Desktop 1440px and Mobile 375px have zero horizontal overflow)
    await chrome.send('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await new Promise((r) => setTimeout(r, 400));
    const mobileOverflow = await chrome.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    })`);
    record(
      'BROWSER-8',
      'Browser UI',
      'Responsive Mobile Layout (375px width) has zero horizontal scrolling',
      mobileOverflow.scrollWidth <= mobileOverflow.clientWidth,
      `scrollWidth=${mobileOverflow.scrollWidth}, clientWidth=${mobileOverflow.clientWidth}`
    );

    // Reset viewport back to Desktop and test Doctor Persona in Browser (BROWSER-9)
    await chrome.send('Emulation.clearDeviceMetricsOverride');
    try {
      await adminClient
        .from('memberships')
        .update({ org_authority: 'none' })
        .eq('id', khushiMem!.id);
      await adminClient
        .from('profiles')
        .update({ doctor_reg_no: 'GJ-MC-44210' })
        .eq('id', adminAuth.userId);

      await chrome.injectSupabaseSession(adminAuth.session);
      await chrome.goto(`${BASE_URL}/profile`, 3000);

      const doctorBrowserDom = await chrome.eval(`(() => {
        const profSection = document.querySelector('[data-testid="professional-info-section"]');
        const specEl = document.querySelector('[data-testid="professional-specialty"]');
        const regEl = document.querySelector('[data-testid="professional-reg-no"]');
        const roleEl = document.querySelector('[data-testid="profile-header-role"]');
        return {
          hasProfSection: Boolean(profSection),
          specialty: specEl ? specEl.textContent.trim() : null,
          regNo: regEl ? regEl.textContent.trim() : null,
          role: roleEl ? roleEl.textContent.trim() : null
        };
      })()`);

      record(
        'BROWSER-9',
        'Browser UI',
        'Doctor Persona in Browser renders Professional Information section (Specialty & Medical Registration Number) as read-only',
        doctorBrowserDom.hasProfSection === true &&
          doctorBrowserDom.role === 'Doctor' &&
          Boolean(doctorBrowserDom.specialty) &&
          doctorBrowserDom.regNo === 'GJ-MC-44210',
        `role=${doctorBrowserDom.role}, specialty=${doctorBrowserDom.specialty}, regNo=${doctorBrowserDom.regNo}`
      );
    } finally {
      await adminClient
        .from('memberships')
        .update({ org_authority: khushiMem?.org_authority || 'administrator' })
        .eq('id', khushiMem!.id);
      await adminClient
        .from('profiles')
        .update({ doctor_reg_no: khushiProf?.doctor_reg_no ?? null })
        .eq('id', adminAuth.userId);
    }
  } finally {
    await chrome.close();
  }

  // =========================================================================
  // 5. PHASE 1–4 REGRESSION CHECKS (Section 43)
  // =========================================================================
  const { authorizeRequest } = await import('../lib/server-auth');

  // REG-1: Centralized Authorization
  {
    const unauthRes = await fetch(`${BASE_URL}/api/branches`);
    const authRes = await fetch(`${BASE_URL}/api/branches`, {
      headers: { Authorization: `Bearer ${ownerAuth.token}` },
    });
    record(
      'REG-1',
      'Phase 1-4 Regression',
      'Centralized authorization: /api/branches rejects unauthenticated (401) and allows authenticated Owner (200)',
      unauthRes.status === 401 && authRes.status === 200,
      `unauth=${unauthRes.status}, auth=${authRes.status}`
    );
  }

  // REG-2: Tenant Isolation
  {
    const fakeCrossOrgReq = new Request(`${BASE_URL}/api/organization-settings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerAuth.token}` },
    });
    const crossOrgAuth = await authorizeRequest(fakeCrossOrgReq, {
      targetOrganizationId: APEX_ORG_ID,
    });
    const res = await fetch(
      `${BASE_URL}/api/organization-settings?organizationId=${APEX_ORG_ID}`,
      { headers: { Authorization: `Bearer ${ownerAuth.token}` } }
    );
    const body = await res.json();
    record(
      'REG-2',
      'Phase 1-4 Regression',
      'Tenant isolation: Cross-tenant targetOrganizationId is rejected (403) and GET /api/organization-settings remains strictly scoped to caller org',
      !crossOrgAuth.authorized &&
        crossOrgAuth.status === 403 &&
        body.settings?.organizationId === HELIX_ORG_ID,
      `crossOrgStatus=${!crossOrgAuth.authorized ? crossOrgAuth.status : 200}, scopedOrg=${body.settings?.organizationId}`
    );
  }

  // REG-3: RBAC Enforcement
  {
    const res = await fetch(`${BASE_URL}/api/staff`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${recAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fullName: 'Unauth Staff',
        email: 'unauth.staff@example.com',
        role: 'receptionist',
      }),
    });
    record(
      'REG-3',
      'Phase 1-4 Regression',
      'RBAC enforcement: Receptionist cannot create staff via POST /api/staff (403)',
      res.status === 403,
      `HTTP ${res.status}`
    );
  }

  // REG-4: NMC Prescribing Invariant
  {
    const fakeReq = new Request(`${BASE_URL}/api/visits/sign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerAuth.token}` },
    });
    const authResult = await authorizeRequest(fakeReq, {
      requiredPermission: 'visits.sign',
    });
    record(
      'REG-4',
      'Phase 1-4 Regression',
      'NMC invariant: Primary Owner without doctor_reg_no cannot sign visits (403)',
      !authResult.authorized && authResult.status === 403,
      `authorized=${authResult.authorized}, status=${!authResult.authorized ? authResult.status : 200}`
    );
  }

  // REG-5: Branch Scope & MAIN Branch Protection
  {
    const res = await fetch(`${BASE_URL}/api/branches`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${ownerAuth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: 'db426734-d059-4809-8879-16b572fc2497',
        is_active: false,
      }),
    });
    record(
      'REG-5',
      'Phase 1-4 Regression',
      'Branch protection: MAIN branch deactivation via PUT /api/branches is rejected server-side (400)',
      res.status === 400,
      `HTTP ${res.status}`
    );
  }

  // REG-6 & REG-7: Module Entitlement & Subscription Foundation
  {
    const res = await fetch(`${BASE_URL}/api/branches`, {
      headers: { Authorization: `Bearer ${ownerAuth.token}` },
    });
    const body = await res.json();
    record(
      'REG-6',
      'Phase 1-4 Regression',
      'Module entitlement: /api/branches returns effectiveModules, configuredModules, and entitlements',
      Boolean(body.effectiveModules) &&
        Boolean(body.configuredModules) &&
        Boolean(body.entitlements),
      `effectiveModules=${JSON.stringify(body.effectiveModules)}`
    );
    record(
      'REG-7',
      'Phase 1-4 Regression',
      'Subscription foundation: /api/branches returns active trial_pro subscription state',
      body.planCode === 'trial_pro' && body.subscriptionStatus === 'trialing',
      `planCode=${body.planCode}, subscriptionStatus=${body.subscriptionStatus}`
    );
  }

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\n================================================================`);
  console.log(`SUMMARY: ${passedCount}/${results.length} CHECKS PASSED`);
  console.log(`================================================================`);

  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal verification error:', err);
  process.exit(1);
});
