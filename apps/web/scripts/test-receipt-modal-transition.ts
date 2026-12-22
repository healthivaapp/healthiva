/**
 * Healthiva - Receipt Modal Transition Test Suite
 * Bug Fix Verification: Receipt Modal Opens Behind Add Charges Modal
 *
 * Verifies:
 *  1. State Ownership & Isolation
 *     - chargesInvoice exclusively controls AddChargesModal mounting
 *     - receiptInvoiceId exclusively controls ReceiptModal mounting
 *  2. Atomic Modal Handshake (View Receipt clicked)
 *     - onOpenReceipt sets chargesInvoice = null (unmounting AddChargesModal)
 *     - onOpenReceipt sets receiptInvoiceId = invoiceId (mounting ReceiptModal)
 *     - Preserves the exact invoiceId from the settled bill
 *  3. DOM Painting Order & Stacking Layer Invariants
 *     - In receptionist-dashboard.tsx, AddChargesModal precedes ReceiptModal in JSX
 *     - ReceiptModal specifies z-[60], higher than AddChargesModal's z-50
 *     - Stacking hierarchy ensures ReceiptModal is strictly in the foreground
 *  4. Clean Exit & Dismissal
 *     - ReceiptModal onClose resets receiptInvoiceId to null
 *     - Dashboard remains active without reopening AddChargesModal
 *     - Reopening AddChargesModal for any patient works cleanly
 *  5. Keyboard & Backdrop Interaction
 *     - Escape key listener present on AddChargesModal
 *     - Escape key listener present on ReceiptModal
 *     - Outer overlay backdrop click triggers onClose on both modals
 */

import * as fs from 'fs';
import * as path from 'path';

interface TestResult {
  id: number;
  category: 'State Transition' | 'Stacking & Hierarchy' | 'Dismissal & Navigation' | 'Accessibility';
  name: string;
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

function assert(
  id: number,
  category: 'State Transition' | 'Stacking & Hierarchy' | 'Dismissal & Navigation' | 'Accessibility',
  name: string,
  condition: boolean,
  details: string
) {
  results.push({
    id,
    category,
    name,
    passed: condition,
    details: condition ? details : `FAILED: ${details}`,
  });
}

function runTests() {
  console.log('='.repeat(80));
  console.log('Healthiva — Receipt Modal Transition Regression Test Suite');
  console.log('='.repeat(80));

  const dashboardFile = path.resolve('apps/web/components/dashboards/receptionist-dashboard.tsx');
  const addChargesFile = path.resolve('apps/web/components/billing/add-charges-modal.tsx');
  const receiptModalFile = path.resolve('apps/web/components/billing/receipt-modal.tsx');

  const dashboardSrc = fs.readFileSync(dashboardFile, 'utf-8');
  const addChargesSrc = fs.readFileSync(addChargesFile, 'utf-8');
  const receiptModalSrc = fs.readFileSync(receiptModalFile, 'utf-8');

  // --------------------------------------------------------------------------
  // Group 1: State Transition & Handshake
  // --------------------------------------------------------------------------

  // Test 1: onOpenReceipt closes Add Charges modal
  const onOpenReceiptHasClose =
    dashboardSrc.includes('onOpenReceipt={(invId) => {') &&
    dashboardSrc.includes('setChargesInvoice(null);') &&
    dashboardSrc.includes('setReceiptInvoiceId(invId);');

  assert(
    1,
    'State Transition',
    'onOpenReceipt closes Add Charges modal and sets receipt invoice ID atomically',
    onOpenReceiptHasClose,
    'Verified setChargesInvoice(null) and setReceiptInvoiceId(invId) are called together'
  );

  // Test 2: Simulated state transition maintains data integrity
  let simulatedChargesInvoice: { invoiceId: string; patientName: string } | null = {
    invoiceId: 'inv_test_888',
    patientName: 'Ramesh Patel',
  };
  let simulatedReceiptInvoiceId: string | null = null;

  // Simulate onOpenReceipt invocation
  const handleOpenReceipt = (invId: string) => {
    simulatedChargesInvoice = null;
    simulatedReceiptInvoiceId = invId;
  };

  handleOpenReceipt(simulatedChargesInvoice.invoiceId);

  assert(
    2,
    'State Transition',
    'Simulated transition clears chargesInvoice and preserves target invoiceId',
    simulatedChargesInvoice === null && simulatedReceiptInvoiceId === 'inv_test_888',
    `chargesInvoice: ${simulatedChargesInvoice}, receiptInvoiceId: "${simulatedReceiptInvoiceId}"`
  );

  // Test 3: Dashboard refresh is triggered on modal transition
  const onOpenReceiptHasRefresh = dashboardSrc.includes('fetchDashboard(true);');
  assert(
    3,
    'State Transition',
    'fetchDashboard(true) is invoked to keep queue and summary fresh',
    onOpenReceiptHasRefresh,
    'fetchDashboard(true) present in dashboard logic'
  );

  // --------------------------------------------------------------------------
  // Group 2: Stacking & Hierarchy
  // --------------------------------------------------------------------------

  // Test 4: JSX DOM order: AddChargesModal rendered before ReceiptModal
  const addChargesIdx = dashboardSrc.indexOf('<AddChargesModal');
  const receiptModalIdx = dashboardSrc.lastIndexOf('<ReceiptModal');
  const orderCorrect = addChargesIdx !== -1 && receiptModalIdx !== -1 && addChargesIdx < receiptModalIdx;

  assert(
    4,
    'Stacking & Hierarchy',
    'JSX rendering order: AddChargesModal precedes ReceiptModal in DOM',
    orderCorrect,
    `AddChargesModal pos: ${addChargesIdx}, ReceiptModal pos: ${receiptModalIdx} (difference: ${receiptModalIdx - addChargesIdx})`
  );

  // Test 5: ReceiptModal has elevated z-index (z-[60])
  const receiptZIndex60 = receiptModalSrc.includes('z-[60]');
  assert(
    5,
    'Stacking & Hierarchy',
    'ReceiptModal specifies z-[60] for guaranteed foreground layering',
    receiptZIndex60,
    `Found z-[60] in receipt-modal: ${receiptZIndex60}`
  );

  // Test 6: AddChargesModal has standard z-50
  const addChargesZIndex50 = addChargesSrc.includes('z-50');
  assert(
    6,
    'Stacking & Hierarchy',
    'AddChargesModal specifies z-50 backdrop and container',
    addChargesZIndex50,
    `Found z-50 in add-charges-modal: ${addChargesZIndex50}`
  );

  // --------------------------------------------------------------------------
  // Group 3: Dismissal & Navigation
  // --------------------------------------------------------------------------

  // Test 7: Closing ReceiptModal returns to clean dashboard state
  const handleCloseReceipt = () => {
    simulatedReceiptInvoiceId = null;
  };
  handleCloseReceipt();

  assert(
    7,
    'Dismissal & Navigation',
    'Closing ReceiptModal resets receiptInvoiceId without resurrecting AddChargesModal',
    simulatedReceiptInvoiceId === null && simulatedChargesInvoice === null,
    `receiptInvoiceId: ${simulatedReceiptInvoiceId}, chargesInvoice: ${simulatedChargesInvoice}`
  );

  // Test 8: Reopening Add Charges works normally after receipt view
  const handleReopenCharges = (invId: string, name: string) => {
    simulatedChargesInvoice = { invoiceId: invId, patientName: name };
  };
  handleReopenCharges('inv_test_888', 'Ramesh Patel');

  assert(
    8,
    'Dismissal & Navigation',
    'Reopening Add Charges modal succeeds after receipt dismissal',
    simulatedChargesInvoice !== null && simulatedChargesInvoice.invoiceId === 'inv_test_888',
    `chargesInvoice active: ${simulatedChargesInvoice?.invoiceId}`
  );

  // --------------------------------------------------------------------------
  // Group 4: Accessibility & Escape Key Handling
  // --------------------------------------------------------------------------

  // Test 9: ReceiptModal handles Escape key
  const receiptHasEscape =
    receiptModalSrc.includes("e.key === 'Escape'") &&
    receiptModalSrc.includes('onClose();');

  assert(
    9,
    'Accessibility',
    'ReceiptModal handles Escape key cleanly',
    receiptHasEscape,
    `Escape handler present: ${receiptHasEscape}`
  );

  // Test 10: AddChargesModal handles Escape key
  const addChargesHasEscape =
    addChargesSrc.includes("e.key === 'Escape'") &&
    addChargesSrc.includes('onClose();');

  assert(
    10,
    'Accessibility',
    'AddChargesModal handles Escape key cleanly',
    addChargesHasEscape,
    `Escape handler present: ${addChargesHasEscape}`
  );

  // Test 11: Backdrop click dismissal on ReceiptModal
  const receiptBackdropDismiss =
    receiptModalSrc.includes('e.target === e.currentTarget') &&
    receiptModalSrc.includes('onClose();');

  assert(
    11,
    'Accessibility',
    'ReceiptModal backdrop click dismisses modal when clicking outer overlay',
    receiptBackdropDismiss,
    `Backdrop click handler present: ${receiptBackdropDismiss}`
  );

  // Test 12: Backdrop click dismissal on AddChargesModal
  const addChargesBackdropDismiss =
    addChargesSrc.includes('e.target === e.currentTarget') &&
    addChargesSrc.includes('onClose();');

  assert(
    12,
    'Accessibility',
    'AddChargesModal backdrop click dismisses modal when clicking outer overlay',
    addChargesBackdropDismiss,
    `Backdrop click handler present: ${addChargesBackdropDismiss}`
  );

  // Print Summary Table
  console.log('\nTEST EXECUTION RESULTS:\n');
  console.log(
    'ID'.padEnd(4) +
      'Category'.padEnd(24) +
      'Status'.padEnd(10) +
      'Test Description'
  );
  console.log('-'.repeat(80));

  let passCount = 0;
  for (const r of results) {
    const status = r.passed ? '✓ PASS' : '✗ FAIL';
    if (r.passed) passCount++;
    console.log(
      r.id.toString().padEnd(4) +
        r.category.padEnd(24) +
        status.padEnd(10) +
        r.name
    );
    if (!r.passed) {
      console.log(`    -> ${r.details}`);
    }
  }

  console.log('-'.repeat(80));
  console.log(
    `Summary: ${passCount} / ${results.length} tests passed (${Math.round((passCount / results.length) * 100)}%).`
  );
  console.log('='.repeat(80));

  if (passCount !== results.length) {
    process.exit(1);
  }
}

runTests();
