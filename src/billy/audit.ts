import { createHash, createHmac, randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { BillyHttpError, formatUnknownError, redactDeep, redactSecrets, type SecretRedactor } from '../errors.js';
import { STDERR_WITHHELD, withheldAuditRecord } from '../fallbacks.js';
import { leaksSecret } from '../key-admission.js';
import { ConfigError, readEnvString } from '../config-env.js';
import { currentInstancePolicy, currentRedactor } from './policy.js';

export interface AuditEvent {
  /** Shared by all events of one tool call (start/finish/error). */
  requestId: string;
  tool: string;
  /** Caller identity supplied by an embedding host, when available. */
  caller?: string;
  action: 'start' | 'finish' | 'error' | 'policy_denied' | 'rejected';
  target?: Record<string, unknown>;
  status?: string;
  reason?: string;
  error?: unknown;
  durationMs?: number;
}

const MAX_AUDIT_MESSAGE_LENGTH = 200;

/**
 * Error summary for the audit log: the HTTP status, or this server's own
 * message, redacted before it is shortened. Nothing the upstream controls
 * (body, error code, message) is logged: it can quote input or part of the key.
 */
export function auditErrorSummary(
  error: unknown,
  redactor?: SecretRedactor,
): { httpStatus?: number; message: string } {
  if (error instanceof BillyHttpError) {
    return {
      httpStatus: error.status,
      message: `Billy API request failed with HTTP ${error.status}`,
    };
  }
  const message = formatUnknownError(error, redactor);
  return {
    message: message.length > MAX_AUDIT_MESSAGE_LENGTH ? `${message.slice(0, MAX_AUDIT_MESSAGE_LENGTH)}…` : message,
  };
}

export function newRequestId(): string {
  return randomUUID();
}

/**
 * Startup check: when BILLY_AUDIT_LOG is set, its directory must exist and
 * be writable (and the file, if it exists, writable), so a typo fails at
 * startup rather than refusing every write tool call later.
 */
export function assertAuditLogWritable(): void {
  const auditPath = readEnvString('BILLY_AUDIT_LOG');
  if (!auditPath) {
    return;
  }
  try {
    const existing = statSync(auditPath, { throwIfNoEntry: false });
    accessSync(existing ? auditPath : dirname(auditPath), constants.W_OK);
  } catch {
    throw new ConfigError('BILLY_AUDIT_LOG is not writable.');
  }
}

/**
 * Append one JSON line to BILLY_AUDIT_LOG (no-op when unset). Under a
 * host's InstancePolicy the record goes to the policy's `audit` sink instead
 * (no-op without one), and BILLY_AUDIT_LOG is not read.
 *
 * By default a failing audit sink is reported on stderr and does not change
 * the tool result: after a call has run, surfacing an error would invite a
 * retry and a duplicate write. With `required: true` (used for the event
 * written before a write tool runs) the failure is thrown instead, so no
 * write happens without an audit record. `redactor` is the redactor of the
 * instance that ran the call.
 */
export async function writeAuditEvent(
  event: AuditEvent,
  options: { required?: boolean; redactor?: SecretRedactor } = {},
): Promise<void> {
  const hosted = currentInstancePolicy();
  const sink = hosted?.audit;
  const auditPath = hosted ? undefined : readEnvString('BILLY_AUDIT_LOG');
  if (!sink && !auditPath) {
    return;
  }
  // One redactor for the record and for every failure message: the caller's, else the call scope's.
  const redactor = options.redactor ?? currentRedactor();
  // The sink check (src/key-admission.ts), on each record and line in its final form.
  const leaks = (value: unknown) => redactor !== undefined && leaksSecret(value, redactor);
  const stderrLine = (line: string) => process.stderr.write(`${leaks(line) ? STDERR_WITHHELD : line}\n`);

  try {
    const record = {
      timestamp: new Date().toISOString(),
      requestId: event.requestId,
      tool: event.tool,
      caller: event.caller,
      action: event.action,
      target: event.target,
      status: event.status,
      durationMs: event.durationMs,
      reason: event.reason,
      ...(event.error === undefined ? {} : errorFields(auditErrorSummary(event.error, redactor))),
    };

    // Every value in the record, keys and numbers included, with the instance's secrets redacted (the shared
    // redactDeep): a key can reach the record through a tool name, an input field, the caller or a reason.
    const safe = redactDeep(record, redactor) as Record<string, unknown>;
    if (sink) {
      // A copy through JSON: the sink gets plain data, not an object the server keeps.
      const copy = JSON.parse(JSON.stringify(safe)) as Record<string, unknown>;
      await sink(leaks(copy) ? withheldAuditRecord() : copy);
    } else if (auditPath) {
      const line = JSON.stringify(safe);
      await appendFile(auditPath, `${leaks(line) ? JSON.stringify(withheldAuditRecord()) : line}\n`, 'utf8');
    }
  } catch (error) {
    if (options.required) {
      // Details (path, OS error) go to stderr only, not to the caller.
      const tool = formatUnknownError(event.tool, redactor);
      // The whole line, prefix included, through the redactor and then the sink check.
      stderrLine(redactSecrets(`[billy-mcp] audit log write failed, refusing ${tool}: ${formatUnknownError(error, redactor)}`, redactor));
      throw new Error(`Audit log is not writable on this instance; ${tool} was not run.`);
    }
    stderrLine(redactSecrets(`[billy-mcp] audit log write failed: ${formatUnknownError(error, redactor)}`, redactor));
  }
}

function errorFields(summary: ReturnType<typeof auditErrorSummary>) {
  return { httpStatus: summary.httpStatus, error: summary.message };
}

/**
 * Record ids. Billy's ids are opaque texts, but the input only checks their
 * characters, so a name can be given as one: they are logged as pseudonyms
 * (HMAC-SHA-256 with the host's policy.pseudonymKey, else SHA-256), which
 * still tie the lines about one record together.
 */
const RECORD_ID_FIELDS = ['contactId', 'contactPersonId', 'productId', 'invoiceId', 'billId', 'accountId', 'cashAccountId', 'transactionId', 'daybookId', 'daybookTransactionId', 'attachmentId'] as const;

/** Fields logged in clear text: values from fixed lists, dates, amounts, currency codes and paging. Extend per tool. */
const ID_FIELDS = [
  'state',
  'kind',
  'entryDate',
  'minEntryDate',
  'maxEntryDate',
  'amount',
  'currencyId',
  'page',
  'unhandled',
  'scan',
] as const;

/** Free-text fields are hashed so user-written text does not land in the log. A file, its name and type never do. */
const FREE_TEXT_FIELDS = [
  'name',
  'query',
  'q',
  'invoiceNo',
  'suppliersInvoiceNo',
  'contactNo',
  'productNo',
  'voucherNo',
  'registrationNo',
  'description',
  'contactMessage',
  'emailSubject',
] as const;

/** Lists in a write (lines, contact persons, prices): only how many entries are logged. */
const LIST_FIELDS = ['lines', 'contactPersons', 'prices'] as const;

/** Build the audit `target` for a tool input. Values not listed above are not logged. */
export function auditTarget(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }

  const value = input as Record<string, unknown>;
  const target: Record<string, unknown> = {};

  for (const field of RECORD_ID_FIELDS) {
    if (typeof value[field] === 'string' && value[field] !== '') {
      target[field] = recordPseudonym(value[field] as string);
    }
  }

  for (const field of ID_FIELDS) {
    if (value[field] !== undefined) {
      target[field] = value[field];
    }
  }

  for (const field of FREE_TEXT_FIELDS) {
    if (typeof value[field] === 'string' && value[field] !== '') {
      target[`${field}Sha256`] = hashValue(value[field] as string);
    }
  }

  for (const field of LIST_FIELDS) {
    if (Array.isArray(value[field])) {
      target[`${field}Count`] = (value[field] as unknown[]).length;
    }
  }

  return target;
}

/** A record id as the audit keeps it: 16 hex characters of HMAC-SHA-256 with the host's key, else of SHA-256. */
function recordPseudonym(value: string): string {
  const key = currentInstancePolicy()?.pseudonymKey;
  if (key !== undefined && key.length > 0) return `hmac:${createHmac('sha256', key).update(value).digest('hex').slice(0, 16)}`;
  return `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
