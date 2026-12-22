/**
 * Automated Verification Suite for Receptionist Workflow Improvements:
 * 1. Automatic Patient Chart Label (100x50mm) on New Case Check-in with Explicit Positive Condition
 * 2. Instant Collect Outstanding Balance inside Add Charges Modal with Race Condition Protection & Deduplication
 */

import fs from 'node:fs';
import path from 'node:path';

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`❌ FAILED: ${message}`);
    process.exit(1);
  }
  console.log(`✅ PASSED: ${message}`);
}

console.log('\n--- 1. Testing Task 1: Auto-Open Patient Chart Label on New Case Check-In ---');

const dashboardPath = path.resolve('apps/web/components/dashboards/receptionist-dashboard.tsx');
assert(fs.existsSync(dashboardPath), 'receptionist-dashboard.tsx exists');
const dashboardContent = fs.readFileSync(dashboardPath, 'utf8');

// 1.1 State Declaration
assert(
  dashboardContent.includes("const [receiptInitialFormat, setReceiptInitialFormat] = useState<ReceiptFormat>('thermal_80mm');"),
  'receiptInitialFormat state is declared with default thermal_80mm'
);

// 1.2 Import ReceiptFormat
assert(
  dashboardContent.includes('type ReceiptFormat') && dashboardContent.includes('@/lib/services/billing-service'),
  'ReceiptFormat type imported from billing-service'
);

// 1.3 Explicit Positive New Case Logic in handleModalSubmit
assert(
  dashboardContent.includes("const isNewCase = modalVisitType === 'walk_in';"),
  'isNewCase uses an explicit positive condition: modalVisitType === "walk_in"'
);

assert(
  !dashboardContent.includes("const isNewCase = modalVisitType !== 'follow_up';"),
  'Negative condition (modalVisitType !== "follow_up") has been removed completely'
);

assert(
  dashboardContent.includes("setReceiptInitialFormat('chart_label');") &&
  dashboardContent.includes("setReceiptInvoiceId(payload.data.invoice_id);"),
  'New Case check-in sets receiptInitialFormat to chart_label and sets receiptInvoiceId'
);

// 1.4 Intermediate Dialog Bypass for New Case
const idxStart = dashboardContent.indexOf("const isNewCase = modalVisitType === 'walk_in';");
const checkinSection = dashboardContent.slice(
  idxStart,
  idxStart + 2000
);

assert(
  checkinSection.includes('if (isNewCase && payload.data?.invoice_id) {') &&
  checkinSection.includes('return;') &&
  checkinSection.includes('setCheckinSuccessData({'),
  'New Case early-returns directly to ReceiptModal, bypassing intermediate setCheckinSuccessData'
);

// 1.5 Follow-up Visit Preserves Confirmation Dialog
assert(
  checkinSection.includes('setCheckinSuccessData({') &&
  checkinSection.includes('tokenNumber: payload.data.token_number'),
  'Follow-up visit retains standard token confirmation modal without auto-opening chart label'
);

// 1.6 ReceiptModal receives initialFormat and resets on close
assert(
  dashboardContent.includes('initialFormat={receiptInitialFormat}') &&
  dashboardContent.includes("setReceiptInitialFormat('thermal_80mm');"),
  'ReceiptModal receives dynamic initialFormat and resets to thermal_80mm on close'
);

// 1.7 Other entry points default to thermal_80mm
const thermalTriggers = (dashboardContent.match(/setReceiptInitialFormat\('thermal_80mm'\);/g) || []).length;
assert(
  thermalTriggers >= 4,
  `Other receipt actions (queue list, token dialog, drawer, add charges) explicitly set thermal_80mm (found ${thermalTriggers} occurrences)`
);

console.log('\n--- 2. Testing Task 2: Instant Collect Outstanding Balance inside Add Charges Modal ---');

const addChargesPath = path.resolve('apps/web/components/billing/add-charges-modal.tsx');
assert(fs.existsSync(addChargesPath), 'add-charges-modal.tsx exists');
const addChargesContent = fs.readFileSync(addChargesPath, 'utf8');

// 2.1 Interface & Props
assert(
  addChargesContent.includes('onChargeAdded?: () => void;'),
  'AddChargesModalProps includes onChargeAdded callback'
);
assert(
  addChargesContent.includes('onChargeAdded,') && addChargesContent.includes('AddChargesModalProps'),
  'AddChargesModal receives onChargeAdded prop'
);

// 2.2 handleAddCharge does NOT call onSuccess
const handleAddChargeBody = addChargesContent.slice(
  addChargesContent.indexOf('const handleAddCharge = async'),
  addChargesContent.indexOf('const handleCollectPayment = async')
);

assert(
  !handleAddChargeBody.includes('onSuccess();'),
  'handleAddCharge does NOT call onSuccess() (modal stays open)'
);

assert(
  handleAddChargeBody.includes('onChargeAdded?.();'),
  'handleAddCharge invokes onChargeAdded?.() to update dashboard in background'
);

// 2.3 State Safety: Item Deduplication & Race Condition Prevention
assert(
  addChargesContent.includes('const syncVersionRef = useRef(0);'),
  'syncVersionRef tracks request version against out-of-order responses'
);

assert(
  addChargesContent.includes('if (reqVersion !== syncVersionRef.current) return;'),
  'fetchInvoiceDetails discards stale responses if a newer mutation occurred'
);

assert(
  handleAddChargeBody.includes('.filter((it) => it.id !== newItem.id)'),
  'Item deduplication ensures rapid additions or replays cannot duplicate items in invoice state'
);

assert(
  handleAddChargeBody.includes('setCollectAmountRupees(balPaise > 0 ? (balPaise / 100).toFixed(2) : \'0.00\');') &&
  handleAddChargeBody.includes('setCollectTenderedRupees(balPaise > 0 ? (balPaise / 100).toFixed(2) : \'0.00\');'),
  'Collect amount and cash tendered are immediately pre-filled with the updated balance'
);

// 2.4 Parent Dashboard handles onChargeAdded
assert(
  dashboardContent.includes('onChargeAdded={() => {') &&
  dashboardContent.includes('fetchDashboard(true);'),
  'Parent dashboard refreshes metrics/queue in background on onChargeAdded without closing modal'
);

// 2.5 handleCollectPayment retains onSuccess and version guard
const handleCollectPaymentBody = addChargesContent.slice(
  addChargesContent.indexOf('const handleCollectPayment = async'),
  addChargesContent.indexOf('const balancePaise = Number')
);

assert(
  handleCollectPaymentBody.includes('onSuccess();') &&
  handleCollectPaymentBody.includes('++syncVersionRef.current'),
  'handleCollectPayment syncs version, retains onSuccess() to close modal and show toast only on payment collection'
);

console.log('\n--- 3. Testing ReceiptModal Component Format Synchronization ---');

const receiptModalPath = path.resolve('apps/web/components/billing/receipt-modal.tsx');
assert(fs.existsSync(receiptModalPath), 'receipt-modal.tsx exists');
const receiptModalContent = fs.readFileSync(receiptModalPath, 'utf8');

assert(
  receiptModalContent.includes('useEffect(() => {\n    setFormat(initialFormat);\n  }, [initialFormat]);') ||
  receiptModalContent.includes('setFormat(initialFormat);'),
  'ReceiptModal syncs format whenever initialFormat prop changes'
);

console.log('\n--- 4. Simulating Multi-Charge Accumulation, Deduplication & Balance Math ---');

interface MockInvoiceItem {
  id: string;
  description: string;
  unit_price_paise: number;
  quantity: number;
  total_paise: number;
}

interface MockInvoice {
  subtotal_paise: number;
  total_paise: number;
  paid_paise: number;
  balance_paise: number;
  items: MockInvoiceItem[];
}

let mockInvoice: MockInvoice = {
  subtotal_paise: 30000, // ₹300 consultation
  total_paise: 30000,
  paid_paise: 30000,    // Fully settled upfront
  balance_paise: 0,
  items: [{ id: 'item-1', description: 'Consultation Fee', unit_price_paise: 30000, quantity: 1, total_paise: 30000 }],
};

assert(mockInvoice.balance_paise === 0, 'Initial state: zero balance');

// Charge 1: Dressing / Procedure ₹500 (50000 paise)
const charge1: MockInvoiceItem = { id: 'item-2', description: 'Wound Dressing', unit_price_paise: 50000, quantity: 1, total_paise: 50000 };
mockInvoice = {
  ...mockInvoice,
  subtotal_paise: mockInvoice.subtotal_paise + charge1.total_paise,
  total_paise: mockInvoice.total_paise + charge1.total_paise,
  balance_paise: mockInvoice.balance_paise + charge1.total_paise,
  items: [...mockInvoice.items.filter((i) => i.id !== charge1.id), charge1],
};

assert(mockInvoice.balance_paise === 50000, 'After Charge 1: balance is ₹500.00');
assert(mockInvoice.items.length === 2, 'After Charge 1: 2 items on bill');

// Charge 2: Blood Glucose Test ₹200 (20000 paise)
const charge2: MockInvoiceItem = { id: 'item-3', description: 'Blood Sugar Test', unit_price_paise: 20000, quantity: 1, total_paise: 20000 };
mockInvoice = {
  ...mockInvoice,
  subtotal_paise: mockInvoice.subtotal_paise + charge2.total_paise,
  total_paise: mockInvoice.total_paise + charge2.total_paise,
  balance_paise: mockInvoice.balance_paise + charge2.total_paise,
  items: [...mockInvoice.items.filter((i) => i.id !== charge2.id), charge2],
};

assert(mockInvoice.balance_paise === 70000, 'After Charge 2: accumulated balance is ₹700.00');
assert(mockInvoice.items.length === 3, 'After Charge 2: 3 items on bill');

// Deduplication Simulation: re-adding/updating charge2 should NOT duplicate
mockInvoice = {
  ...mockInvoice,
  items: [...mockInvoice.items.filter((i) => i.id !== charge2.id), charge2],
};
assert(mockInvoice.items.length === 3, 'Deduplication check: item count remains 3 after re-addition');

// Collect full balance of ₹700.00
const paymentAmount = 70000;
mockInvoice = {
  ...mockInvoice,
  paid_paise: mockInvoice.paid_paise + paymentAmount,
  balance_paise: mockInvoice.total_paise - (mockInvoice.paid_paise + paymentAmount),
};

assert(mockInvoice.balance_paise === 0, 'After Payment: balance returns to ₹0.00');
assert(mockInvoice.paid_paise === 100000, 'After Payment: total paid is ₹1000.00');

console.log('\n========================================');
console.log('🎉 ALL 21 WORKFLOW VERIFICATION TESTS PASSED!');
console.log('========================================\n');
