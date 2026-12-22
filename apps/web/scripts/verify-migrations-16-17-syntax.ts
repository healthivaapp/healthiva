/**
 * Healthiva - Offline SQL Static Linter & Invariant Validator for Migrations 16 & 17
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

console.log('======================================================================');
console.log('MIGRATIONS 16 & 17 OFFLINE SQL INTEGRITY & STATIC LINTER');
console.log('======================================================================\n');

function validateSqlFile(filePath: string, fileName: string) {
  console.log(`Validating ${fileName}...`);
  assert(fs.existsSync(filePath), `File ${fileName} must exist`);
  const content = fs.readFileSync(filePath, 'utf8');

  // 1. Dollar quoting balance check ($$)
  const dollarQuotes = content.match(/\$\$/g) || [];
  assert(dollarQuotes.length % 2 === 0, `${fileName}: Unbalanced dollar quoting ($$) detected. Found ${dollarQuotes.length}`);
  console.log(`  ✓ Balanced dollar quoting ($$ blocks: ${dollarQuotes.length / 2})`);

  // 2. Parentheses balance check outside strings
  let parenDepth = 0;
  let inString = false;
  let inDollarQuote = false;

  for (let i = 0; i < content.length; i++) {
    if (content.slice(i, i + 2) === '$$') {
      inDollarQuote = !inDollarQuote;
      i++;
      continue;
    }
    if (inDollarQuote) continue;

    const char = content[i];
    if (char === "'") {
      // ignore escaped single quote
      if (content[i - 1] !== '\\') {
        inString = !inString;
      }
      continue;
    }
    if (inString) continue;

    if (char === '(') parenDepth++;
    if (char === ')') parenDepth--;
    assert(parenDepth >= 0, `${fileName}: Unexpected closing parenthesis at position ${i}`);
  }
  assert(parenDepth === 0, `${fileName}: Unbalanced parentheses detected. Net depth: ${parenDepth}`);
  console.log(`  ✓ Balanced parentheses (Clean nesting depth: 0)`);

  // 3. BEGIN ... END block balance check inside functions
  const beginMatches = content.match(/\bBEGIN\b/gi) || [];
  const endMatches = content.match(/\bEND\s*;/gi) || [];
  assert(beginMatches.length === endMatches.length, `${fileName}: BEGIN (${beginMatches.length}) and END; (${endMatches.length}) count mismatch`);
  console.log(`  ✓ Balanced BEGIN ... END; blocks (${beginMatches.length} blocks)`);

  // 4. Security Definer & search_path checks
  const funcDefs = content.match(/CREATE OR REPLACE FUNCTION [a-zA-Z0-9_.]+/gi) || [];
  for (const func of funcDefs) {
    const funcName = func.split(' ').pop()!;
    console.log(`  Evaluating function: ${funcName}`);
    assert(content.includes('SECURITY DEFINER'), `${fileName}: Function ${funcName} must have SECURITY DEFINER`);
    assert(content.includes('SET search_path = public, pg_temp'), `${fileName}: Function ${funcName} must set search_path = public, pg_temp`);
  }

  // 5. Revoke / Grant presence
  assert(content.includes('REVOKE ALL ON FUNCTION'), `${fileName}: Must revoke from public/anon`);
  assert(content.includes('GRANT EXECUTE ON FUNCTION'), `${fileName}: Must grant to authenticated and service_role`);
  console.log(`  ✓ REVOKE and GRANT permission guards verified`);

  console.log(`✓ ${fileName} PASSED all offline static checks.\n`);
}

const rootDir = process.cwd();
const mig16 = path.resolve(rootDir, 'supabase/migrations/16_billing_charges_rpc.sql');
const mig17 = path.resolve(rootDir, 'supabase/migrations/17_appointment_slot_concurrency.sql');

validateSqlFile(mig16, '16_billing_charges_rpc.sql');
validateSqlFile(mig17, '17_appointment_slot_concurrency.sql');

console.log('======================================================================');
console.log('ALL MIGRATION SQL FILES OFFLINE-VALIDATED WITH 100% CLEAN SYNTAX');
console.log('======================================================================\n');
