import crypto from 'node:crypto';

if (typeof window !== 'undefined') {
  throw new Error('worker-ticket-crypto is strictly server-only.');
}

export const WORKER_TICKET_AUDIENCE = 'healthiva:patient_import' as const;
const MIN_SECRET_LENGTH = 32;
const MAX_CLOCK_SKEW_SECONDS = 5;

export interface WorkerTicketPayload {
  ticketId: string;
  organizationId: string;
  clinicId: string;
  jobId: string;
  actorUserId: string;
  workerId: string;
  leaseToken: string;
  fencingVersion: number;
  issuedAt: number; // Unix epoch seconds
  expiresAt: number; // Unix epoch seconds
  audience: typeof WORKER_TICKET_AUDIENCE;
}

export interface VerifyWorkerTicketExpected {
  organizationId: string;
  clinicId: string;
  jobId: string;
  actorUserId: string;
  workerId?: string;
  leaseToken?: string;
  fencingVersion?: number;
  nowSeconds?: number;
}

export type WorkerTicketVerifyResult =
  | { valid: true; payload: WorkerTicketPayload }
  | { valid: false; code: string; error: string };

function getSigningSecret(): string {
  const secret = process.env.PATIENT_IMPORT_WORKER_TICKET_SECRET;
  if (!secret || secret.trim().length < MIN_SECRET_LENGTH) {
    throw new Error(
      'PATIENT_IMPORT_WORKER_TICKET_SECRET must be configured on the server with at least 32 characters.'
    );
  }
  return secret;
}

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function fromBase64Url(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Signs a worker ticket payload with HMAC-SHA256 using the server-only secret.
 * Format: `<base64url(json)>.<base64url(hmac)>`
 */
export function signWorkerTicket(
  payload: Omit<WorkerTicketPayload, 'audience'> & { audience?: typeof WORKER_TICKET_AUDIENCE }
): string {
  const secret = getSigningSecret();

  const normalized: WorkerTicketPayload = {
    ticketId: payload.ticketId,
    organizationId: payload.organizationId,
    clinicId: payload.clinicId,
    jobId: payload.jobId,
    actorUserId: payload.actorUserId,
    workerId: payload.workerId,
    leaseToken: payload.leaseToken,
    fencingVersion: payload.fencingVersion,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    audience: WORKER_TICKET_AUDIENCE,
  };

  if (
    !isNonEmptyString(normalized.ticketId) ||
    !isNonEmptyString(normalized.organizationId) ||
    !isNonEmptyString(normalized.clinicId) ||
    !isNonEmptyString(normalized.jobId) ||
    !isNonEmptyString(normalized.actorUserId) ||
    !isNonEmptyString(normalized.workerId) ||
    !isNonEmptyString(normalized.leaseToken) ||
    !Number.isInteger(normalized.fencingVersion) ||
    normalized.fencingVersion < 1 ||
    !Number.isFinite(normalized.issuedAt) ||
    !Number.isFinite(normalized.expiresAt) ||
    normalized.expiresAt <= normalized.issuedAt
  ) {
    throw new Error('Invalid worker ticket payload fields.');
  }

  const encodedPayload = toBase64Url(JSON.stringify(normalized));
  const signature = crypto
    .createHmac('sha256', secret)
    .update(encodedPayload)
    .digest();

  return `${encodedPayload}.${toBase64Url(signature)}`;
}

/**
 * Verifies a signed worker ticket using constant-time HMAC-SHA256 comparison
 * and validates audience, timestamps, and all tenant/job/actor/lease bindings.
 */
export function verifyWorkerTicket(
  token: string,
  expected: VerifyWorkerTicketExpected
): WorkerTicketVerifyResult {
  let secret: string;
  try {
    secret = getSigningSecret();
  } catch {
    return {
      valid: false,
      code: 'TICKET_SECRET_MISSING',
      error: 'Worker ticket signing secret is not configured.',
    };
  }

  if (!isNonEmptyString(token)) {
    return { valid: false, code: 'MALFORMED_TICKET', error: 'Worker ticket is missing.' };
  }

  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, code: 'MALFORMED_TICKET', error: 'Worker ticket format is invalid.' };
  }

  const [encodedPayload, encodedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encodedPayload)
    .digest();

  let providedSig: Buffer;
  try {
    providedSig = fromBase64Url(encodedSig);
  } catch {
    return { valid: false, code: 'MALFORMED_TICKET', error: 'Worker ticket signature encoding is invalid.' };
  }

  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    return { valid: false, code: 'INVALID_SIGNATURE', error: 'Worker ticket signature verification failed.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64Url(encodedPayload).toString('utf8'));
  } catch {
    return { valid: false, code: 'MALFORMED_TICKET', error: 'Worker ticket payload is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, code: 'MALFORMED_TICKET', error: 'Worker ticket payload is malformed.' };
  }

  const payload = parsed as Partial<WorkerTicketPayload>;

  if (payload.audience !== WORKER_TICKET_AUDIENCE) {
    return { valid: false, code: 'INVALID_AUDIENCE', error: 'Worker ticket audience is invalid.' };
  }

  if (
    !isNonEmptyString(payload.ticketId) ||
    !isNonEmptyString(payload.organizationId) ||
    !isNonEmptyString(payload.clinicId) ||
    !isNonEmptyString(payload.jobId) ||
    !isNonEmptyString(payload.actorUserId) ||
    !isNonEmptyString(payload.workerId) ||
    !isNonEmptyString(payload.leaseToken) ||
    typeof payload.fencingVersion !== 'number' ||
    !Number.isInteger(payload.fencingVersion) ||
    typeof payload.issuedAt !== 'number' ||
    typeof payload.expiresAt !== 'number'
  ) {
    return { valid: false, code: 'MALFORMED_TICKET', error: 'Worker ticket is missing required bindings.' };
  }

  const now = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (payload.issuedAt > now + MAX_CLOCK_SKEW_SECONDS) {
    return { valid: false, code: 'TICKET_NOT_YET_VALID', error: 'Worker ticket issuedAt is in the future.' };
  }
  if (payload.expiresAt <= now) {
    return { valid: false, code: 'TICKET_EXPIRED', error: 'Worker ticket has expired.' };
  }

  if (
    payload.organizationId !== expected.organizationId ||
    payload.clinicId !== expected.clinicId ||
    payload.jobId !== expected.jobId ||
    payload.actorUserId !== expected.actorUserId
  ) {
    return {
      valid: false,
      code: 'TICKET_BINDING_MISMATCH',
      error: 'Worker ticket tenant, branch, job, or actor binding mismatch.',
    };
  }

  if (expected.workerId && payload.workerId !== expected.workerId) {
    return { valid: false, code: 'TICKET_WORKER_MISMATCH', error: 'Worker ticket workerId mismatch.' };
  }
  if (expected.leaseToken && payload.leaseToken !== expected.leaseToken) {
    return { valid: false, code: 'TICKET_LEASE_MISMATCH', error: 'Worker ticket leaseToken mismatch.' };
  }
  if (
    typeof expected.fencingVersion === 'number' &&
    payload.fencingVersion !== expected.fencingVersion
  ) {
    return { valid: false, code: 'TICKET_FENCING_MISMATCH', error: 'Worker ticket fencingVersion mismatch.' };
  }

  return { valid: true, payload: payload as WorkerTicketPayload };
}
