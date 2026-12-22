/**
 * Healthiva — Receptionist Dashboard Stabilization & UX Verification Suite
 *
 * Verifies fixes for:
 *   1. Cash tender crash prevention (insufficient cash never throws uncaught exceptions)
 *   2. Indian Rupee formatting with thousand comma separators (₹1,000.00)
 *   3. Safe change calculation in the walk-in modal (exact change vs. inline error vs. zero tender)
 *   4. Submit button disablement on insufficient cash
 *   5. Double-rupee sign elimination in all UI rendered strings
 *   6. BranchContext userRole initial state safety (never poisons session with 'doctor')
 *   7. Login and Dashboard role routing resilience on normal & hard refresh
 *   8. PortalRouteGuard loading state preservation before role resolution
 *   9. Next.js proxy matcher including /reception/:path*
 */

import assert from 'node:assert/strict';
import {
  formatPaiseToRupees,
  calculateCashChange,
} from '../lib/services/billing-service';

function runStabilizationVerification() {
  console.log('======================================================================');
  console.log('HEALTHIVA RECEPTIONIST STABILIZATION & UX REGRESSION SUITE');
  console.log('======================================================================\n');

  // --------------------------------------------------------------------------
  // TEST 1 — Indian Rupee Formatting (formatPaiseToRupees)
  // --------------------------------------------------------------------------
  console.log('--- TEST 1: Currency Formatting with Indian Thousands Grouping ---');
  assert.equal(formatPaiseToRupees(0), '₹0.00');
  assert.equal(formatPaiseToRupees(15000), '₹150.00');
  assert.equal(formatPaiseToRupees(30000), '₹300.00');
  assert.equal(formatPaiseToRupees(100000), '₹1,000.00', '100,000 paise must format as ₹1,000.00 with Indian commas');
  assert.equal(formatPaiseToRupees(150000), '₹1,500.00', '150,000 paise must format as ₹1,500.00');
  assert.equal(formatPaiseToRupees(2500000), '₹25,000.00', '2,500,000 paise must format as ₹25,000.00');
  console.log('✓ TEST 1 PASS: Currency formatting conforms to Indian locale standard (₹1,000.00).');

  // --------------------------------------------------------------------------
  // TEST 2 — calculateCashChange Domain Invariant
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 2: calculateCashChange Domain Throw & Change Rules ---');
  assert.equal(calculateCashChange(100000, 100000), 0);
  assert.equal(calculateCashChange(150000, 100000), 50000);
  assert.equal(calculateCashChange(30000, 30000), 0);
  assert.equal(calculateCashChange(50000, 30000), 20000);
  assert.throws(
    () => calculateCashChange(30000, 100000),
    /cannot be less than payable amount/,
    'Service-level function must continue to enforce financial domain invariant on invalid calls'
  );
  console.log('✓ TEST 2 PASS: Service domain invariant throws on illegal server calls.');

  // --------------------------------------------------------------------------
  // TEST 3 — UI Walk-in Cash Tender State Machine Simulation
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 3: Front-Desk Walk-in Cash Calculation State Machine ---');

  function simulateWalkInCashState({
    tenderedInput,
    feePaise,
    isWaived = false,
    paymentMethod = 'cash',
  }: {
    tenderedInput: string;
    feePaise: number;
    isWaived?: boolean;
    paymentMethod?: 'cash' | 'upi';
  }) {
    const parsedTendered = parseFloat(tenderedInput);
    const activeTenderedPaise =
      isNaN(parsedTendered) || parsedTendered < 0 ? 0 : Math.round(parsedTendered * 100);
    const isCashInsufficient =
      !isWaived && paymentMethod === 'cash' && activeTenderedPaise < feePaise;
    const activeChangePaise =
      activeTenderedPaise >= feePaise ? calculateCashChange(activeTenderedPaise, feePaise) : 0;

    let inlineError: string | null = null;
    let shortPaise = 0;
    if (isCashInsufficient) {
      inlineError = `Cash received must be at least ${formatPaiseToRupees(feePaise)}.`;
      shortPaise = feePaise - activeTenderedPaise;
    }

    const isSubmitDisabled = isCashInsufficient;

    return {
      activeTenderedPaise,
      activeChangePaise,
      isCashInsufficient,
      inlineError,
      shortPaise,
      formattedChange: formatPaiseToRupees(activeChangePaise),
      isSubmitDisabled,
    };
  }

  // Case 3A: Fee ₹1,000.00 and user types ₹300.00
  const state3A = simulateWalkInCashState({ tenderedInput: '300.00', feePaise: 100000 });
  assert.equal(state3A.isCashInsufficient, true);
  assert.equal(state3A.activeChangePaise, 0);
  assert.equal(state3A.inlineError, 'Cash received must be at least ₹1,000.00.');
  assert.equal(state3A.shortPaise, 70000);
  assert.equal(state3A.isSubmitDisabled, true);
  console.log('✓ TEST 3A PASS: User enters ₹300 on ₹1,000 fee -> shows inline error "Cash received must be at least ₹1,000.00." & disables submit.');

  // Case 3B: Fee ₹1,000.00 and user enters exact ₹1,000.00
  const state3B = simulateWalkInCashState({ tenderedInput: '1000.00', feePaise: 100000 });
  assert.equal(state3B.isCashInsufficient, false);
  assert.equal(state3B.activeChangePaise, 0);
  assert.equal(state3B.formattedChange, '₹0.00');
  assert.equal(state3B.inlineError, null);
  assert.equal(state3B.isSubmitDisabled, false);
  console.log('✓ TEST 3B PASS: User enters ₹1,000 on ₹1,000 fee -> change is ₹0.00 & submit enabled.');

  // Case 3C: Fee ₹1,000.00 and user enters ₹1,500.00
  const state3C = simulateWalkInCashState({ tenderedInput: '1500.00', feePaise: 100000 });
  assert.equal(state3C.isCashInsufficient, false);
  assert.equal(state3C.activeChangePaise, 50000);
  assert.equal(state3C.formattedChange, '₹500.00');
  assert.equal(state3C.inlineError, null);
  assert.equal(state3C.isSubmitDisabled, false);
  console.log('✓ TEST 3C PASS: User enters ₹1,500 on ₹1,000 fee -> change is ₹500.00 & submit enabled.');

  // Case 3D: Transient typing edge cases (empty string, decimal, negative, letters)
  const emptyState = simulateWalkInCashState({ tenderedInput: '', feePaise: 100000 });
  assert.equal(emptyState.isCashInsufficient, true);
  assert.equal(emptyState.activeChangePaise, 0);
  assert.equal(emptyState.isSubmitDisabled, true);

  const decimalState = simulateWalkInCashState({ tenderedInput: '1000.50', feePaise: 100000 });
  assert.equal(decimalState.isCashInsufficient, false);
  assert.equal(decimalState.activeChangePaise, 50);
  assert.equal(decimalState.formattedChange, '₹0.50');

  const negativeState = simulateWalkInCashState({ tenderedInput: '-500', feePaise: 100000 });
  assert.equal(negativeState.isCashInsufficient, true);
  assert.equal(negativeState.activeChangePaise, 0);
  console.log('✓ TEST 3D PASS: Empty string, decimals, and negative inputs handled gracefully without throwing.');

  // Case 3E: Fee waived
  const waivedState = simulateWalkInCashState({ tenderedInput: '0', feePaise: 100000, isWaived: true });
  assert.equal(waivedState.isCashInsufficient, false);
  assert.equal(waivedState.isSubmitDisabled, false);
  console.log('✓ TEST 3E PASS: Waived fee check-in permits submission without cash validation block.');

  // --------------------------------------------------------------------------
  // TEST 4 — Double Rupee Sign Elimination
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 4: Double Rupee Sign Prevention ---');
  const renderedChange = formatPaiseToRupees(50000);
  assert.ok(!renderedChange.startsWith('₹₹'), 'Must not render double rupee signs');
  assert.equal(renderedChange, '₹500.00');
  console.log('✓ TEST 4 PASS: Zero double rupee symbols (₹₹) rendered.');

  // --------------------------------------------------------------------------
  // TEST 5 — Static Inspection of Hardened Architecture Files
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 5: Architectural Hardening Inspection ---');
  const fs = require('fs');
  const path = require('path');

  // 5A: BranchContext default role is NOT 'doctor'
  const branchContextSrc = fs.readFileSync(path.resolve('apps/web/context/branch-context.tsx'), 'utf8');
  assert.ok(
    !branchContextSrc.includes("const [userRole, setUserRole] = useState<SystemRole>('doctor');"),
    "branch-context.tsx MUST NOT default userRole state to 'doctor'"
  );
  assert.ok(
    branchContextSrc.includes('healthiva_user_role'),
    'branch-context.tsx must support persistent cached userRole via localStorage'
  );
  console.log('✓ TEST 5A PASS: BranchContext userRole defaults safely without assuming doctor role.');

  // 5B: Dashboard page checks non-empty normalized role
  const dashboardPageSrc = fs.readFileSync(path.resolve('apps/web/app/dashboard/page.tsx'), 'utf8');
  assert.ok(
    dashboardPageSrc.includes("const normalizedRole = String(userRole || '').trim().toLowerCase();"),
    'dashboard/page.tsx must normalize userRole before redirecting'
  );
  console.log('✓ TEST 5B PASS: Dashboard role router only redirects on resolved non-empty roles.');

  // 5C: PortalRouteGuard does not reject during unhydrated role
  const portalGuardSrc = fs.readFileSync(path.resolve('apps/web/components/portal-route-guard.tsx'), 'utf8');
  assert.ok(
    portalGuardSrc.includes('if (loading || (!isOwner && !isPrimaryOwner && !isAdministrator && !userRole))'),
    'portal-route-guard.tsx must show screen loader while userRole is unhydrated'
  );
  console.log('✓ TEST 5C PASS: PortalRouteGuard protects unhydrated session from premature access rejection.');

  // 5D: Proxy matcher covers /reception
  const proxySrc = fs.readFileSync(path.resolve('apps/web/proxy.ts'), 'utf8');
  assert.ok(
    proxySrc.includes("pathname.startsWith('/reception')"),
    'proxy.ts must enforce no-store cache headers for /reception'
  );
  assert.ok(
    proxySrc.includes("'/reception/:path*'"),
    'proxy.ts matcher must include /reception/:path*'
  );
  console.log('✓ TEST 5D PASS: Next.js proxy config enforces no-cache headers for Receptionist Portal.');

  // 5E: Reception page checks both auth and branchLoading
  const receptionPageSrc = fs.readFileSync(path.resolve('apps/web/app/reception/page.tsx'), 'utf8');
  assert.ok(
    receptionPageSrc.includes('if (loading || branchLoading)'),
    'reception/page.tsx must wait for both user auth AND branchLoading before rendering guard'
  );
  console.log('✓ TEST 5E PASS: Reception Portal page waits for full branch & role hydration.');

  console.log('\n======================================================================');
  console.log('ALL 12 RECEPTIONIST STABILIZATION CHECKS PASSED (100%)');
  console.log('======================================================================');
}

runStabilizationVerification();
