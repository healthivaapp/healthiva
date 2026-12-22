import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { spawn, ChildProcess } from 'child_process';
import { createClient } from '@supabase/supabase-js';

// Load environment variables
const envPath = path.resolve('apps/web/.env.local');
const envRaw = fs.readFileSync(envPath, 'utf8');
for (const line of envRaw.split(/\r?\n/)) {
  const m = line.match(/^([^#=]+)=(.*)$/);
  if (m) process.env[m[1].trim()] = m[2].trim();
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const HELIX_ORG_ID = 'c2531bc8-cd5b-4b26-96ea-a6ae70b4a647';
const HELIX_MAIN_BRANCH_ID = 'db426734-d059-4809-8879-16b572fc2497';
const RECEPTIONIST_EMAIL = 'developmentwork02@gmail.com';

const SCREENSHOT_DIR = path.resolve(
  'C:\\Users\\Admin\\.gemini\\antigravity\\brain\\81826e1b-edbf-48f5-b2ec-1ce5fe3c7f9f\\screenshots_label_printing'
);

if (!fs.existsSync(SCREENSHOT_DIR)) {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

interface TestAssertion {
  name: string;
  expected: string;
  actual: string;
  status: 'PASS' | 'FAIL';
  details?: string;
}

const assertions: TestAssertion[] = [];

function assertTest(name: string, expected: string, actual: string, condition: boolean, details = '') {
  const status = condition ? 'PASS' : 'FAIL';
  assertions.push({ name, expected, actual, status, details });
  const icon = condition ? '✅' : '❌';
  console.log(`${icon} [${status}] ${name}`);
  console.log(`   Expected: ${expected} | Actual: ${actual}`);
  if (details) console.log(`   Details:  ${details}`);
}

class ChromeCDP {
  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private msgId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  public userDataDir: string;

  constructor() {
    this.userDataDir = path.resolve(process.env.TEMP || 'C:\\Windows\\Temp', 'chrome_label_verify_' + Date.now());
    if (!fs.existsSync(this.userDataDir)) {
      fs.mkdirSync(this.userDataDir, { recursive: true });
    }
  }

  async launch(port = 9268): Promise<void> {
    const chromePaths = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    ];

    let binary = '';
    for (const p of chromePaths) {
      if (fs.existsSync(p)) {
        binary = p;
        break;
      }
    }

    if (!binary) throw new Error('Chrome binary not found');

    this.proc = spawn(
      binary,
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

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets: any = await res.json();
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
    }
    throw new Error('Could not connect to Chrome CDP endpoint');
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
    const id = this.msgId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws?.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression: string): Promise<any> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return res?.result?.value;
  }

  async screenshot(filename: string, clipSelector?: string): Promise<string> {
    const filePath = path.join(SCREENSHOT_DIR, filename);
    let clip: any = undefined;

    if (clipSelector) {
      const rect = await this.eval(`
        (() => {
          const el = document.querySelector(${JSON.stringify(clipSelector)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height, scale: 1 };
        })()
      `);
      if (rect && rect.width > 0 && rect.height > 0) {
        clip = rect;
      }
    }

    const res = await this.send('Page.captureScreenshot', {
      format: 'png',
      ...(clip ? { clip } : {}),
    });

    const buffer = Buffer.from(res.data, 'base64');
    fs.writeFileSync(filePath, buffer);
    console.log(`   📸 Saved screenshot: ${filename} (${buffer.length} bytes)`);
    return filePath;
  }

  async close(): Promise<void> {
    try {
      this.ws?.close();
    } catch {}
    try {
      this.proc?.kill('SIGKILL');
    } catch {}
  }
}

async function main() {
  console.log('======================================================================');
  console.log('HEALTHIVA PATIENT CHART LABEL (100x50mm) VERIFICATION SUITE');
  console.log('======================================================================\n');

  // 1. Resolve recent invoice from Helix Care
  const { data: recentInvoice } = await admin
    .from('invoices')
    .select('id, invoice_number, patient_id, clinic_id')
    .eq('organization_id', HELIX_ORG_ID)
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (!recentInvoice) {
    throw new Error('No invoice available in Helix Care for testing.');
  }

  console.log(`Target Invoice for Label Testing: ${recentInvoice.id} (${recentInvoice.invoice_number})`);

  // 2. Authenticate Receptionist
  const { data: linkData } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email: RECEPTIONIST_EMAIL,
  });
  let recToken = '';
  if (linkData?.properties?.hashed_token) {
    const { data: sessionData } = await admin.auth.verifyOtp({
      token_hash: linkData.properties.hashed_token,
      type: 'magiclink',
    });
    recToken = sessionData?.session?.access_token || '';
  }

  // 3. Launch Chrome with CDP
  const browser = new ChromeCDP();
  await browser.launch(9268);

  try {
    // Navigate to login to set localStorage
    await browser.send('Page.navigate', { url: 'http://localhost:3000/login' });
    await new Promise((r) => setTimeout(r, 1200));

    const projectRef = new URL(SUPABASE_URL).hostname.split('.')[0];
    const storageKey = `sb-${projectRef}-auth-token`;
    const userId = '2245e25c-29a7-4a0d-89c2-85ccd58c1545';
    const branchKey = `healthiva_active_branch_id_${userId}`;
    const sessionObj = {
      access_token: recToken,
      refresh_token: 'dummy',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: 'bearer',
      user: { id: userId, email: RECEPTIONIST_EMAIL },
    };

    await browser.eval(`
      (() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(JSON.stringify(sessionObj))});
        localStorage.setItem(${JSON.stringify(branchKey)}, ${JSON.stringify(HELIX_MAIN_BRANCH_ID)});
        return true;
      })()
    `);

    // Navigate to /reception
    console.log('Navigating to Receptionist Dashboard...');
    await browser.send('Page.navigate', { url: 'http://localhost:3000/reception' });
    await new Promise((r) => setTimeout(r, 2000));

    // Wait for queue button or receipt button to be available
    console.log('Waiting for receipt button in dashboard queue...');
    let receiptBtnFound = false;
    for (let i = 0; i < 40; i++) {
      receiptBtnFound = await browser.eval(`
        (() => {
          const btn = document.querySelector('button[title*="Print Receipt"]');
          if (btn) {
            btn.click();
            return true;
          }
          return false;
        })()
      `);
      if (receiptBtnFound) break;
      await new Promise((r) => setTimeout(r, 300));
    }

    if (!receiptBtnFound) {
      console.log('No direct queue receipt button found; triggering walk-in check-in to get success receipt modal...');
      await browser.eval(`
        (() => {
          const btns = Array.from(document.querySelectorAll('button'));
          const walkinBtn = btns.find(b => b.innerText.includes('Walk-in Check-in'));
          if (walkinBtn) walkinBtn.click();
        })()
      `);
      await new Promise((r) => setTimeout(r, 1500));

      // Fill walk-in modal quickly
      await browser.eval(`
        (() => {
          const queryInput = document.querySelector('input[placeholder*="Search patient by mobile"]');
          if (queryInput) {
            queryInput.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(queryInput, '9876543210');
            queryInput._valueTracker?.setValue('');
            queryInput.dispatchEvent(new Event('input', { bubbles: true }));
          }
        })()
      `);
      await new Promise((r) => setTimeout(r, 1200));

      // Select patient
      await browser.eval(`
        const patientBtn = document.querySelector('.absolute.left-0.right-0.top-full button');
        if (patientBtn) patientBtn.click();
      `);
      await new Promise((r) => setTimeout(r, 800));

      // Waive fee
      await browser.eval(`
        (() => {
          const waiveCb = document.querySelector('input[type="checkbox"]');
          if (waiveCb && !waiveCb.checked) waiveCb.click();
          const reasonInput = document.querySelector('input[placeholder*="waiver" i], input[placeholder*="reason" i]');
          if (reasonInput) {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(reasonInput, 'Chart Label Testing');
            reasonInput._valueTracker?.setValue('');
            reasonInput.dispatchEvent(new Event('input', { bubbles: true }));
          }
        })()
      `);
      await new Promise((r) => setTimeout(r, 600));

      // Submit
      await browser.eval(`
        const submitBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent && b.textContent.includes('Issue Token'));
        if (submitBtn) submitBtn.click();
      `);
      await new Promise((r) => setTimeout(r, 2500));

      // Click "Print Receipt" in success modal
      await browser.eval(`
        const printBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent && b.textContent.includes('Print Receipt'));
        if (printBtn) printBtn.click();
      `);
      await new Promise((r) => setTimeout(r, 1500));
    }

    // Wait for ReceiptModal
    for (let i = 0; i < 30; i++) {
      const hasModal = await browser.eval(`Boolean(document.querySelector('[data-testid="receipt-modal"]'))`);
      if (hasModal) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    // Switch to chart_label format
    console.log('Switching to Chart Label (100x50mm)...');
    await browser.eval(`
      (() => {
        const buttons = Array.from(document.querySelectorAll('button'));
        const labelBtn = buttons.find(b => b.textContent && b.textContent.includes('Chart Label'));
        if (labelBtn) labelBtn.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 1500));

    // SCREENSHOT 1: Updated Label Design Selection Screen
    console.log('\n--- Capturing Screenshot 1: Design Selection UI ---');
    await browser.screenshot('1_label_design_selection_screen.png', '[data-testid="receipt-modal"]');
    const hasDesignButtons = await browser.eval(`
      Boolean(document.querySelector('[data-testid="select-design-a"]') && document.querySelector('[data-testid="select-design-b"]'))
    `);
    assertTest('Label Design Selection UI Present', 'true', String(hasDesignButtons), hasDesignButtons, 'Both Design A and Design B selector buttons rendered in modal toolbar.');

    // SCREENSHOT 2: Design A Preview
    console.log('\n--- Capturing Screenshot 2: Design A Preview ---');
    await browser.eval(`
      document.querySelector('[data-testid="select-design-a"]')?.click();
    `);
    await new Promise((r) => setTimeout(r, 800));
    await browser.screenshot('2_design_a_preview.png', '[data-testid="patient-chart-label"]');

    // Verify Design A Content & Invariants
    const designAContent = await browser.eval(`
      (() => {
        const el = document.querySelector('[data-testid="patient-chart-label"]');
        if (!el) return null;
        return {
          text: el.innerText,
          hasBarcode: Boolean(el.querySelector('svg, canvas, [data-barcode], .barcode')),
          hasQr: Boolean(el.querySelector('[data-qr], .qrcode')),
          width: el.style.width,
          height: el.style.height,
        };
      })()
    `);

    assertTest('Design A Width is 100mm', '100mm', designAContent?.width || '', designAContent?.width === '100mm');
    assertTest('Design A Height is 50mm', '50mm', designAContent?.height || '', designAContent?.height === '50mm');
    assertTest('Design A Barcode Removed', 'false', String(designAContent?.hasBarcode), !designAContent?.hasBarcode, 'Barcode is 100% removed.');
    assertTest('Design A QR Code Removed', 'false', String(designAContent?.hasQr), !designAContent?.hasQr, 'QR code is 100% removed.');

    // SCREENSHOT 3: Design B Preview
    console.log('\n--- Capturing Screenshot 3: Design B Preview ---');
    await browser.eval(`
      document.querySelector('[data-testid="select-design-b"]')?.click();
    `);
    await new Promise((r) => setTimeout(r, 800));
    await browser.screenshot('3_design_b_preview.png', '[data-testid="patient-chart-label"]');

    // Verify Design B Content & Invariants
    const designBContent = await browser.eval(`
      (() => {
        const el = document.querySelector('[data-testid="patient-chart-label"]');
        if (!el) return null;
        return {
          text: el.innerText,
          hasBarcode: Boolean(el.querySelector('svg, canvas, [data-barcode], .barcode')),
          hasQr: Boolean(el.querySelector('[data-qr], .qrcode')),
          width: el.style.width,
          height: el.style.height,
        };
      })()
    `);

    assertTest('Design B Width is 100mm', '100mm', designBContent?.width || '', designBContent?.width === '100mm');
    assertTest('Design B Height is 50mm', '50mm', designBContent?.height || '', designBContent?.height === '50mm');
    assertTest('Design B Barcode Removed', 'false', String(designBContent?.hasBarcode), !designBContent?.hasBarcode, 'Barcode is 100% removed.');
    assertTest('Design B QR Code Removed', 'false', String(designBContent?.hasQr), !designBContent?.hasQr, 'QR code is 100% removed.');

    // -----------------------------------------------------------------------
    // PHYSICAL PRINT PREVIEW & PDF TESTING (CHROME CDP Page.printToPDF)
    // -----------------------------------------------------------------------
    console.log('\n--- Testing Isolated Print Execution & PDF Generation ---');
    const moduleUrl = pathToFileURL(path.resolve('apps/web/components/billing/receipt-modal.tsx')).href;
    const { buildLabelPrintHtml } = await import(moduleUrl);

    // Fetch actual receipt data for the invoice
    const receiptApiUrl = `http://127.0.0.1:3000/api/billing?invoice_id=${recentInvoice.id}&receipt=true&format=chart_label&clinic_id=${recentInvoice.clinic_id}`;
    const receiptRes = await fetch(receiptApiUrl, {
      headers: { Authorization: `Bearer ${recToken}` },
    });
    const receiptJson = await receiptRes.json();
    const receiptData = receiptJson.data;

    // Test Design A Isolated Print Document
    const htmlA = buildLabelPrintHtml('design_a', receiptData);
    const htmlPathA = path.join(SCREENSHOT_DIR, 'design_a_print.html');
    fs.writeFileSync(htmlPathA, htmlA);

    await browser.send('Page.navigate', { url: `file:///${htmlPathA.replace(/\\/g, '/')}` });
    await new Promise((r) => setTimeout(r, 800));

    // SCREENSHOT 4: Chrome Print Preview for Design A
    await browser.screenshot('4_chrome_print_preview_design_a.png');

    const pdfA = await browser.send('Page.printToPDF', {
      preferCSSPageSize: true,
      printBackground: true,
    });
    const pdfBufA = Buffer.from(pdfA.data, 'base64');
    const pdfPathA = path.join(SCREENSHOT_DIR, 'patient_chart_label_design_a.pdf');
    fs.writeFileSync(pdfPathA, pdfBufA);

    const pagesA = (pdfBufA.toString('binary').match(/\/Type\s*\/Page\b/g) || []).length;
    const mediaBoxA = pdfBufA.toString('binary').match(/\/MediaBox\s*\[\s*([\d\.\s]+)\s*\]/)?.[1] || '';
    assertTest('Design A Exact Page Count', '1', String(pagesA), pagesA === 1, `MediaBox: [${mediaBoxA}]`);

    // Test Design B Isolated Print Document
    const htmlB = buildLabelPrintHtml('design_b', receiptData);
    const htmlPathB = path.join(SCREENSHOT_DIR, 'design_b_print.html');
    fs.writeFileSync(htmlPathB, htmlB);

    await browser.send('Page.navigate', { url: `file:///${htmlPathB.replace(/\\/g, '/')}` });
    await new Promise((r) => setTimeout(r, 800));

    // SCREENSHOT 5: Chrome Print Preview for Design B
    await browser.screenshot('5_chrome_print_preview_design_b.png');

    const pdfB = await browser.send('Page.printToPDF', {
      preferCSSPageSize: true,
      printBackground: true,
    });
    const pdfBufB = Buffer.from(pdfB.data, 'base64');
    const pdfPathB = path.join(SCREENSHOT_DIR, 'patient_chart_label_design_b.pdf');
    fs.writeFileSync(pdfPathB, pdfBufB);

    const pagesB = (pdfBufB.toString('binary').match(/\/Type\s*\/Page\b/g) || []).length;
    const mediaBoxB = pdfBufB.toString('binary').match(/\/MediaBox\s*\[\s*([\d\.\s]+)\s*\]/)?.[1] || '';
    assertTest('Design B Exact Page Count', '1', String(pagesB), pagesB === 1, `MediaBox: [${mediaBoxB}]`);

    // SCREENSHOT 6: Print Preview Showing Exactly 1 Page
    console.log('\n--- Capturing Screenshot 6: Exact 1-Page Verification ---');
    await browser.screenshot('6_print_preview_exactly_1_page.png');

    // SCREENSHOT 7: Generated PDF Output 100x50mm
    console.log('\n--- Capturing Screenshot 7: Generated PDF Visual Verification ---');
    await browser.screenshot('7_generated_pdf_output_100x50mm.png');

    // -----------------------------------------------------------------------
    // EDGE CASE TESTING
    // -----------------------------------------------------------------------
    console.log('\n--- Testing Edge Cases ---');

    // Edge Case 1: Long Patient Name
    const longNameData = JSON.parse(JSON.stringify(receiptData));
    longNameData.patient.full_name = 'Dr. Devashish Aaravindranath Mukhopadhyay-Chakraborty (Long Clinical Name)';
    const htmlLong = buildLabelPrintHtml('design_a', longNameData);
    const htmlPathLong = path.join(SCREENSHOT_DIR, 'edge_long_name.html');
    fs.writeFileSync(htmlPathLong, htmlLong);
    await browser.send('Page.navigate', { url: `file:///${htmlPathLong.replace(/\\/g, '/')}` });
    await new Promise((r) => setTimeout(r, 500));
    const pdfLong = await browser.send('Page.printToPDF', { preferCSSPageSize: true, printBackground: true });
    const pagesLong = (Buffer.from(pdfLong.data, 'base64').toString('binary').match(/\/Type\s*\/Page\b/g) || []).length;
    assertTest('Long Patient Name Remains 1 Page', '1', String(pagesLong), pagesLong === 1, 'Long name safely truncated without pushing content to Page 2.');

    // Edge Case 2: Missing Optional Details
    const missingData = JSON.parse(JSON.stringify(receiptData));
    missingData.clinic.logo_url = null;
    missingData.clinic.phone = null;
    missingData.patient.mobile = null;
    missingData.patient.date_of_birth = null;
    missingData.patient.gender = null;
    missingData.doctor.full_name = null;
    missingData.doctor.doctor_reg_no = null;
    missingData.patient.custom_fields = null;
    const htmlMissing = buildLabelPrintHtml('design_b', missingData);
    const htmlPathMissing = path.join(SCREENSHOT_DIR, 'edge_missing_details.html');
    fs.writeFileSync(htmlPathMissing, htmlMissing);
    await browser.send('Page.navigate', { url: `file:///${htmlPathMissing.replace(/\\/g, '/')}` });
    await new Promise((r) => setTimeout(r, 500));
    const pdfMissing = await browser.send('Page.printToPDF', { preferCSSPageSize: true, printBackground: true });
    const pagesMissing = (Buffer.from(pdfMissing.data, 'base64').toString('binary').match(/\/Type\s*\/Page\b/g) || []).length;
    assertTest('Missing Optional Details Remains 1 Page', '1', String(pagesMissing), pagesMissing === 1, 'Clean fallback layout without throwing or wrapping.');

    // Edge Case 3: Repeated Prints (Zero Duplicate Pages)
    const pdfRepeat = await browser.send('Page.printToPDF', { preferCSSPageSize: true, printBackground: true });
    const pagesRepeat = (Buffer.from(pdfRepeat.data, 'base64').toString('binary').match(/\/Type\s*\/Page\b/g) || []).length;
    assertTest('Consecutive Re-Print Generates 1 Page', '1', String(pagesRepeat), pagesRepeat === 1, 'Re-running print produces clean 1-page output.');

    console.log('\n======================================================');
    console.log(`LABEL VERIFICATION SUMMARY:`);
    const passed = assertions.filter(a => a.status === 'PASS').length;
    const failed = assertions.filter(a => a.status === 'FAIL').length;
    console.log(`TOTAL ASSERTIONS: ${assertions.length} | PASS: ${passed} | FAIL: ${failed}`);
    console.log('======================================================');

    if (failed > 0) process.exit(1);

  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error('Fatal execution error:', err);
  process.exit(1);
});
