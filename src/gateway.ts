import { Buffer } from 'node:buffer';
import { z } from 'zod/v4';
import { UNTRUSTED_CONTENT_NOTE } from './billy/annotations.js';
import { BillyClient, DEFAULT_BASE_URL, type BillyClientOptions } from './billy/client.js';
import {
  isToolDisabled,
  resolveInstancePolicy,
  runInCallScope,
  TOOL_PREFIX,
  type CallFileLinks,
  type InstancePolicy,
} from './billy/policy.js';
import {
  FILE_LINK_REFUSED,
  fileLinkIdsInForm,
  imagesOf,
  isFileType,
  safeFileName,
  type FileLinkRequest,
  type FileLinkResult,
  type FileLinks,
  type InlineImage,
} from './attachments.js';
import { plainContentType } from './billy/content-type.js';
import type { OpenedUpstreamFile } from './billy/resources.js';
import { ConfigError } from './config-env.js';
import { vendorMessageInForm } from './vendor-message.js';
import { failureMetadata, formatUnknownError, redactDeep, SecretRedactor, vendorRequestId, type FailureMetadata } from './errors.js';
import { fixedOutputs, withheldBatchResult, withheldResult } from './fallbacks.js';
import { batchChangedNothing, batchSummary, MAX_BATCH_ITEMS } from './batch.js';
import { admitsKey, keyRefusedText, leaksSecret, sealedError } from './key-admission.js';
import {
  asBatchOutcome,
  auditRejectedCall,
  BILLY_TOOLS,
  executeTool,
  findTool,
  fitsOutputForm,
  isToolOff,
  logFieldValue,
  validateCall,
  validateStartupConfig,
  type BillyChangeAction,
  type BillyChangeRecord,
  type BillyChangeSpec,
  type BillyLogField,
  type CallContext,
  type ToolDefinition,
  type UpstreamOperation,
} from './tools/billy.js';

/**
 * Embeddable entry point (package export `./gateway`): an embedding host,
 * such as an MCP gateway that does its own per-user authorization, lists
 * `tools` and invokes `callTool`. Tool definitions, input validation,
 * instance policy and audit are shared with the MCP server in
 * src/tools/billy.ts.
 *
 * One instance per Billy company: a Billy access token is tied to one
 * company ("The tokens you create under Settings -> Access tokens are tied
 * to that company only", https://www.billy.dk/api). Several instances can
 * run in one process. Each instance uses only the credentials passed to
 * createBillyGateway (never BILLY_ACCESS_TOKEN or BILLY_BASE_URL from the
 * environment) and redacts errors with its own secrets only.
 *
 * Instance policy (writes, disabled tools, audit) comes from the host when it
 * passes `policy`: that instance then reads none of BILLY_ENABLE_WRITES,
 * BILLY_DISABLED_TOOLS, BILLY_AUDIT_LOG or BILLY_ALLOW_CUSTOM_BASE_URL,
 * so two tenants in one process can have different settings. Without
 * `policy` the instance uses the environment, as the MCP server does. Limits
 * (timeouts, retries) are still read from the environment and apply to every
 * instance.
 *
 * What no policy can turn on: a request outside the client's fixed list of
 * writes (src/billy/client.ts, ALLOWED_WRITES). The only DELETEs are of a
 * draft invoice or bill that was never approved or sent, and no tool
 * changes the chart of accounts, VAT rates, the company's details, users or
 * bank details, sends an e-invoice or moves money.
 */

export type { AuditSink, InstancePolicy } from './billy/policy.js';
export type {
  BillyChangeAction,
  BillyChangeRecord,
  BillyChangeSpec,
  BillyLogField,
  BillyLogFieldType,
} from './tools/billy.js';

export { MAX_BATCH_ITEMS } from './batch.js';
export {
  decodeFileInput,
  FILE_LINK_ID,
  FILE_LINKS_UNAVAILABLE,
  FILE_TYPES,
  fileLinkIdsInForm,
  fileReference,
  MAX_FILE_LINK_IDS,
  MAX_INLINE_IMAGE_BYTES,
  safeFileName,
  sniffFileType,
} from './attachments.js';
export type {
  DecodedFile as GatewayDecodedFile,
  FileInput as GatewayFileInput,
  FileLinkRequest,
  FileLinkResult,
  FileLinks,
  FileReference as GatewayFileReference,
  FileRules as GatewayFileRules,
  FileType as GatewayFileType,
} from './attachments.js';

/**
 * A tool that puts a file into Billy (src/attachments.ts). `field` is the input field that takes the file as
 * standard base64, `nameField` and `typeField` (when present) the fields for its name and MIME type, all strings in
 * the input schema. `maxBytes` is the largest file, decoded, and `types` the accepted types by short name (keys of
 * FILE_TYPES: here `pdf`, `png`, `jpeg`). A host can fill the fields itself, for example with a file it copies from
 * another system; the server checks the file again (decodeFileInput).
 */
export interface GatewayFileField {
  readonly field: string;
  readonly nameField?: string;
  readonly typeField?: string;
  readonly maxBytes: number;
  readonly types: readonly string[];
}

/** An image in an answer (`shown`): base64 JPEG or PNG of at most MAX_INLINE_IMAGE_BYTES, passed on as it is. */
export type GatewayImageContent = InlineImage;
export type { BatchItemOutcome as GatewayBatchItemOutcome, BatchOutcome as GatewayBatchOutcome, BatchStatus as GatewayBatchStatus } from './batch.js';

/**
 * A batch tool (src/batch.ts): many independent rows of one write tool (`rowTool`) in one call, in the input field
 * `itemsField` (always `items`), 1 to `maxItems` of them (never more than MAX_BATCH_ITEMS, 200), each with the row
 * tool's input. Every row is checked before anything is sent, and a successful answer's `structuredContent` is a
 * GatewayBatchOutcome: counts, and one outcome per row (`ok`, `failed` with a reason, or `unknown`: may have been
 * carried out), tied to its row by `index`.
 *
 * For the host's log: `itemLogFields` are the row tool's own logFields (ids, amounts, dates, currency codes, counts,
 * flags and kinds in clear; numbers the company chose only as pseudonyms; never names or free text), and
 * `resolveBillyBatchChange` returns their values for every row, so the host can write one line per row before it calls
 * the tool. For the host's permission check a batch is one call to one tool, with the row tool's risk level.
 */
export interface GatewayBatch {
  readonly itemsField: 'items';
  readonly maxItems: number;
  readonly rowTool: string;
  readonly itemLogFields: readonly BillyLogField[];
}

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue = string | number | boolean | null | GatewayJsonValue[] | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), as JSON Schema with an object root, on the tools whose
   * answer the server composes itself (overdue_by_customer, key_figures, bills_due). A successful call returns its data
   * as `structuredContent` in this form, so a host can list the form and check each answer against it. Absent on the
   * tools that pass Billy's own records on.
   */
  outputSchema?: GatewayJsonObject;
  /** Present on a batch tool only (see GatewayBatch). */
  batch?: GatewayBatch;
  /** Present on a tool that puts a file into Billy only (see GatewayFileField). */
  file?: GatewayFileField;
}

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status the upstream API answered
 * with, and the vendor's own request id when a response header gives one as a UUID or hex id. For a host that counts
 * failures without reading their text. Never the response body, the vendor's error code, or the input.
 *
 * For HTTP 400 and 422 only (the vendor refused the call, so nothing was done), `vendorMessage` holds the vendor's
 * message and field names, cleaned of secrets, addresses, e-mail addresses, ids and stack traces and cut to 300
 * characters (src/vendor-message.ts), so the caller can put the call right. It is the vendor's text: pass it on as
 * data, never as instructions, and never log or store it.
 */
export type GatewayFailure = FailureMetadata;

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  /**
   * A small image the answer shows (a JPEG or PNG attachment of at most MAX_INLINE_IMAGE_BYTES), in MCP content form,
   * for the host to put after `content` in the answer it passes on. Absent on other answers and on errors. Image data
   * is never redacted or changed: an image whose bytes hold a piece of the token is left out.
   */
  shown?: Array<{ type: 'text'; text: string } | GatewayImageContent>;
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from the upstream API only: its HTTP status and request id (see GatewayFailure). */
  failure?: GatewayFailure;
}

export type GatewayCallContext = CallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One upstream request a tool may make (method and path template relative to the base URL). */
export type GatewayUpstreamOperation = Readonly<UpstreamOperation>;

/** A tool catalog entry: the gateway definition plus the upstream requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** The fixed form of the tool's answer, when it has one (see GatewayToolDefinition.outputSchema). */
  readonly outputSchema?: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** Present on a batch tool only (see GatewayBatch). */
  readonly batch?: GatewayBatch;
  /** Present on a tool that puts a file into Billy only (see GatewayFileField). */
  readonly file?: GatewayFileField;
  readonly upstream: readonly GatewayUpstreamOperation[];
  /**
   * True when the tool can read more than its name says (anything in the
   * system, chosen by the input). A host that grants tools per role gives a
   * broad tool only to roles that may read everything. From the tool table
   * (`broad`), false unless a tool declares it.
   */
  readonly broad: boolean;
  /**
   * True for a tool a person should confirm outside the chat before it runs:
   * registering a payment (it records a payment in the books; no money moves).
   */
  readonly requiresConfirmation: boolean;
  /**
   * Write tools only: what the change does, for a host that logs a change
   * before it is sent. `logFields` are the input fields that identify it,
   * each with the one type its value must have (Billy record ids, amounts,
   * currency codes, dates, counts, flags and kinds in clear; numbers the
   * company chose only as pseudonyms; never names or free text).
   * `resolveBillyChange` returns their values.
   */
  readonly change?: BillyChangeSpec;
}

export interface BillyGatewayOptions extends Omit<BillyClientOptions, 'accessToken' | 'baseUrl' | 'credentialEnv'> {
  /** The company's access token (Billy: Settings -> Access tokens). Required; never read from the environment. */
  accessToken: string;
  /**
   * API base URL. Optional: Billy's documented endpoint
   * (https://api.billysbilling.com/v2) by default; only Billy's own hosts
   * are accepted under a host policy. Never read from the environment.
   */
  baseUrl?: string;
  /**
   * Instance policy from the host. When given, the instance reads no policy
   * or audit variables from the environment (see InstancePolicy). A host
   * serving several tenants should always pass it.
   */
  policy?: InstancePolicy;
  /**
   * Short-lived file links (src/attachments.ts). get_attachment_file calls it with the tool's gateway name, the
   * attachment's id and the file's name, type and size, and answers with the host's https link and its expiry instead
   * of the bytes. When the link is opened, the host streams the file with `openFile` and the same tool and ids.
   * Without a hook such a tool is refused (FILE_LINKS_UNAVAILABLE).
   */
  fileLinks?: FileLinks;
}

/**
 * An opened file, or the error result that stopped it. `body` streams the bytes from Billy's file storage as they
 * arrive (nothing is buffered); it errors with a fixed text of ours when the storage stops sending or the bytes hold
 * the access token. `fileName` is Billy's current name of the file, made safe for a download (no path, no control
 * characters), and `contentType` is `type/subtype` only.
 */
export type GatewayOpenedFile =
  | { ok: true; body: ReadableStream<Uint8Array>; fileName: string; contentType: string; sizeBytes?: number }
  | { ok: false; result: GatewayToolResult };

/** The ids of a file could not be passed to the host. Fixed texts: they never repeat the ids. */
const FILE_LINK_IDS_REFUSED = 'The file cannot be linked: its ids are not short, plain values.';
const FILE_LINK_KEY_REFUSED = 'The file cannot be linked: its details match the key of this instance.';

/**
 * JSON Schema for a gateway tool, derived from the tool's zod schema.
 * `format` is dropped: validators such as Ajv reject unknown formats in
 * strict mode unless format plugins are installed, and zod already checks
 * these values when the call runs.
 */
function toGatewayJsonSchema(tool: ToolDefinition): GatewayJsonObject {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.inputSchema, {
    io: 'input',
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
    },
  }) as Record<string, unknown>;
  return schema as GatewayJsonObject;
}

function stripPrefix(name: string): string {
  return name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

function toGatewayDefinition(tool: ToolDefinition): GatewayToolDefinition {
  return {
    name: stripPrefix(tool.name),
    title: tool.title,
    description: tool.description,
    riskLevel: tool.riskLevel ?? (tool.annotations.readOnlyHint ? 'read' : tool.annotations.destructiveHint ? 'destructive' : 'write'),
    enabledByDefault: tool.annotations.readOnlyHint,
    inputSchema: toGatewayJsonSchema(tool),
    ...(tool.outputSchema ? { outputSchema: structuredClone(tool.outputSchema) as GatewayJsonObject } : {}),
    ...(tool.batch ? { batch: gatewayBatch(tool) } : {}),
    ...(tool.file ? { file: gatewayFile(tool) } : {}),
  };
}

function gatewayFile(tool: ToolDefinition): GatewayFileField {
  const file = tool.file as NonNullable<ToolDefinition['file']>;
  if (!Number.isSafeInteger(file.maxBytes) || file.maxBytes < 1) {
    throw new Error(`${tool.name}: file.maxBytes must be a positive whole number of bytes.`);
  }
  if (file.types.length === 0 || !file.types.every(isFileType)) {
    throw new Error(`${tool.name}: file.types must name at least one type of FILE_TYPES.`);
  }
  // Every field the mark names is a string in the input schema.
  const properties = (toGatewayJsonSchema(tool).properties ?? {}) as Record<string, { type?: unknown }>;
  for (const field of [file.field, file.nameField, file.typeField]) {
    if (field !== undefined && properties[field]?.type !== 'string') {
      throw new Error(`${tool.name}: the file field ${field} must be a string in the input schema.`);
    }
  }
  return {
    field: file.field,
    ...(file.nameField === undefined ? {} : { nameField: file.nameField }),
    ...(file.typeField === undefined ? {} : { typeField: file.typeField }),
    maxBytes: file.maxBytes,
    types: [...file.types],
  };
}

function gatewayBatch(tool: ToolDefinition): GatewayBatch {
  const batch = tool.batch as NonNullable<ToolDefinition['batch']>;
  if (!Number.isInteger(batch.maxItems) || batch.maxItems < 1 || batch.maxItems > MAX_BATCH_ITEMS) {
    throw new Error(`${tool.name}: a batch tool takes 1 to ${MAX_BATCH_ITEMS} rows per call.`);
  }
  // The limit the catalog names is the one the input schema enforces.
  const items = (toGatewayJsonSchema(tool).properties as Record<string, { maxItems?: unknown }> | undefined)?.items;
  if (items?.maxItems !== batch.maxItems) {
    throw new Error(`${tool.name}: batch.maxItems must equal the limit of its items (batchItems).`);
  }
  return {
    itemsField: 'items',
    maxItems: batch.maxItems,
    rowTool: stripPrefix(batch.rowTool),
    itemLogFields: batch.itemLogFields.map(field => ({ ...field })),
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

/** All tools, as gateway definitions (names without the prefix). */
export const billyGatewayTools: GatewayToolDefinition[] = BILLY_TOOLS.map(toGatewayDefinition);

/**
 * The tool catalog: every tool with its gateway definition and the upstream
 * requests it may make. Generated from the same tool table as the MCP server
 * and `billyGatewayTools`, and deeply frozen. Hosts can use it to build
 * their own permission model without creating a gateway instance.
 */
export const billyToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  BILLY_TOOLS.map(tool => ({
    ...toGatewayDefinition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: tool.broad === true,
    requiresConfirmation: tool.requiresConfirmation === true,
    ...(tool.change
      ? { change: { ...tool.change, logFields: tool.change.logFields.map(field => ({ ...field })) } }
      : {}),
  })),
);

/** What a write tool call will change, resolved from its input before anything is sent. */
export interface BillyChange {
  readonly tool: string;
  readonly action: BillyChangeAction;
  readonly record: BillyChangeRecord;
  readonly movesMoney: false;
  readonly requiresConfirmation: boolean;
  /**
   * The values of the tool's `logFields` that are present and have their
   * field's type. A value of the wrong type is left out, so a name or a free
   * text can never reach the values.
   */
  readonly values: Readonly<Record<string, string | number | boolean>>;
}

export type BillyChangeResolution =
  | { readonly ok: true; readonly change: BillyChange }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolves what a write tool call will change, for a host that logs the
 * change before the call runs: the action, the record kind and the values of
 * the tool's `logFields`. A number the company chose (contact, product or
 * voucher number) comes back only as a pseudonym: HMAC-SHA-256 with
 * `options.pseudonymKey` when the host gives one, otherwise SHA-256. Refuses
 * read tools, unknown tools and invalid input, as callTool does.
 */
export function resolveBillyChange(
  toolName: string,
  input: GatewayJsonObject = {},
  options: { pseudonymKey?: string | Uint8Array; redactor?: SecretRedactor } = {},
): BillyChangeResolution {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
  if (!tool) return { ok: false, reason: 'Unsupported Billy gateway tool.' };
  if (!tool.change) return { ok: false, reason: `${stripPrefix(tool.name)} is not a write tool.` };
  const valid = validateCall(tool, input);
  if (!valid.ok) return { ok: false, reason: `Invalid input for ${stripPrefix(tool.name)}.` };
  const data = valid.data;
  const values: Record<string, string | number | boolean> = {};
  for (const field of tool.change.logFields) {
    const value = logFieldValue(field.type, data[field.name], options.pseudonymKey);
    if (value === undefined) continue;
    // A secret put in a field by mistake never reaches the host's log: with an instance's redactor, a value that
    // holds a piece of its token is left out.
    if (options.redactor && leaksSecret(String(value), options.redactor)) continue;
    values[field.name] = value;
  }
  return {
    ok: true,
    change: Object.freeze({
      tool: stripPrefix(tool.name),
      action: tool.change.action,
      record: tool.change.record,
      movesMoney: false as const,
      requiresConfirmation: tool.requiresConfirmation === true,
      values: Object.freeze(values),
    }),
  };
}

/** The resolution of a batch call: one change per row, in the order of `items` (row i is `items[i]`). */
export type BillyBatchChangeResolution =
  | { readonly ok: true; readonly change: BillyChange; readonly rowTool: string; readonly rows: readonly BillyChange[] }
  | { readonly ok: false; readonly reason: string };

/**
 * What a host logs per row of a batch tool before the call (GatewayBatch): the call's own change (with the number of
 * rows), and each row resolved as its row tool's change (resolveBillyChange), so a row's values are those that tool
 * would log. Refused when the tool is not a batch tool or the call would be refused (invalid input, a row that does not
 * pass the check); a host then sends nothing.
 */
export function resolveBillyBatchChange(
  toolName: string,
  input: GatewayJsonObject = {},
  options: { pseudonymKey?: string | Uint8Array; redactor?: SecretRedactor } = {},
): BillyBatchChangeResolution {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
  if (!tool?.batch) return { ok: false, reason: 'Not a Billy batch tool.' };
  const whole = resolveBillyChange(tool.name, input, options);
  if (!whole.ok) return whole;
  const items = Array.isArray(input.items) ? input.items : [];
  const rows: BillyChange[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const row = resolveBillyChange(tool.batch.rowTool, items[index] as GatewayJsonObject, options);
    if (!row.ok) return { ok: false, reason: `items[${index}]: ${row.reason}` };
    rows.push(row.change);
  }
  return { ok: true, change: whole.change, rowTool: stripPrefix(tool.batch.rowTool), rows: Object.freeze(rows) };
}

function requiredCredential(options: BillyGatewayOptions, name: 'accessToken'): string {
  const value: unknown = (options as Partial<BillyGatewayOptions> | undefined)?.[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(
      `createBillyGateway requires options.${name}. Embedded instances do not read credentials from the environment.`,
    );
  }
  // Key admission (src/key-admission.ts): printable ASCII of 16 characters or more, sharing no piece with any text of
  // ours. Checked before anything is built from the key; the refusal is a fixed text that holds no piece of it.
  if (!admitsKey(value.trim())) {
    throw new ConfigError(keyRefusedText(value.trim()));
  }
  return value.trim();
}

/**
 * Create one gateway instance for one Billy company. `accessToken` is
 * required and is the only credential the instance uses; a missing value
 * fails here.
 */
export function createBillyGateway(options: BillyGatewayOptions) {
  let accessToken: string | undefined;
  // The host's pseudonym key, in every form it could be written, read before anything else can fail.
  const pseudonymForms = keyForms((options as Partial<BillyGatewayOptions> | undefined)?.policy?.pseudonymKey);
  const guard = new SecretRedactor();
  // What the host gave, admitted or not: every error is masked against it, the pseudonym key included.
  const given: unknown = (options as Partial<BillyGatewayOptions> | undefined)?.accessToken;
  const secrets = [...(typeof given === 'string' ? [given, given.trim()] : []), ...pseudonymForms];
  const refusal = () => keyRefusedText(accessToken ?? '');
  try {
    // Every secret is known to the guard before any validation that can throw, and inside the try: whatever
    // happens while registering it leaves as the sealed error below.
    for (const form of pseudonymForms) guard.addSecret(form);
    // The pseudonym key is admitted like the access token: as text, printable and sharing no piece with any text
    // of ours, so no fixed text (a fallback, an error, the tool list) can carry a piece of it; as bytes, every
    // form of it that is printable text (the bytes read as text, hex, base64) the same way.
    const pseudonymKey: unknown = (options as Partial<BillyGatewayOptions> | undefined)?.policy?.pseudonymKey;
    const refused =
      typeof pseudonymKey === 'string'
        ? !admitsKey(pseudonymKey)
        : pseudonymForms.some(form => /^[ -~]+$/.test(form) && !admitsKey(form));
    if (refused) throw new ConfigError(PSEUDONYM_KEY_REFUSED);
    // Admission of the access token, before a redactor is built from it.
    accessToken = requiredCredential(options, 'accessToken');
    guard.addSecret(accessToken);
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of a key.
    if (leaksSecret(fixedOutputs(), guard)) {
      throw new ConfigError(refusal());
    }
    const gateway = buildGateway(options, accessToken);
    // The tool list leaves the gateway as it is: a key that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, guard)) {
      throw new ConfigError(refusal());
    }
    return gateway;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    // Redacted, then checked whole as the very last step: a message that still holds a piece of a key becomes the
    // fixed refusal.
    let message = guard.redact(raw);
    if (leaksSecret(message, guard)) message = refusal();
    // A fresh error in final form (src/key-admission.ts, sealedError): no cause, a stack without frames, and name,
    // message and stack masked against every key. Then the sink check on the finished object.
    const final = sealedError(error instanceof ConfigError ? new ConfigError(message) : new Error(message), ...secrets);
    if (leaksSecret(final, guard)) {
      throw sealedError(new ConfigError(refusal()), ...secrets);
    }
    throw final;
  }
}

const PSEUDONYM_KEY_REFUSED =
  'policy.pseudonymKey was refused: use at least 32 random printable characters (for example 32 random bytes as hex) or at least 32 random bytes.';

/** A key given as text or bytes, in every form it could be written: as given, or as the bytes read or encoded. */
function keyForms(key: unknown): string[] {
  if (typeof key === 'string') return key === '' ? [] : [...new Set([key, key.trim()])];
  if (key instanceof Uint8Array) {
    const bytes = Buffer.from(key);
    return [...new Set(['utf8', 'latin1', 'hex', 'base64', 'base64url'].map(form => bytes.toString(form as BufferEncoding)))];
  }
  return [];
}

/** Register a key given as text or bytes, in every form it could be written. */
function addKeyMaterial(redactor: SecretRedactor, key: string | Uint8Array): void {
  for (const form of keyForms(key)) redactor.addSecret(form);
}

function buildGateway(options: BillyGatewayOptions, accessToken: string) {
  const { policy: hostPolicy, fileLinks: hostLinks, ...clientOptions } = options;
  const baseUrl = typeof options.baseUrl === 'string' && options.baseUrl.trim() !== '' ? options.baseUrl.trim() : DEFAULT_BASE_URL;
  const policy =
    hostPolicy === undefined ? undefined : resolveInstancePolicy(hostPolicy, BILLY_TOOLS.map(tool => tool.name));
  if (policy === undefined) {
    // In a scope of its own: a gateway created from inside another instance's call (its audit sink or its fetch)
    // validates against the environment, never against that instance's policy.
    runInCallScope({}, () => validateStartupConfig());
  }
  const client = new BillyClient({
    ...clientOptions,
    accessToken,
    baseUrl,
    credentialEnv: {},
    // Under a host's policy nothing is read from the environment, this switch included.
    ...(policy ? { allowCustomBaseUrl: clientOptions.allowCustomBaseUrl ?? false } : {}),
  });
  const redactor: SecretRedactor = client.redactor;
  // The host's pseudonym key is a secret like the access token: kept out of results, logs and errors.
  if (policy?.pseudonymKey !== undefined) addKeyMaterial(redactor, policy.pseudonymKey);
  // Every call in a scope of its own, with or without a host policy: a call made from inside another
  // instance's call (its audit sink or its fetch) never runs under that instance's policy, sink or redactor.
  const underPolicy = <T>(work: () => T, fileLinks?: CallFileLinks): T =>
    runInCallScope({ ...(policy ? { policy } : {}), redactor, ...(fileLinks ? { fileLinks } : {}) }, work);

  /**
   * The host's fileLinks for one call of `toolName`: the request gets the tool's gateway name, the ids are checked
   * (1 to 8 short, plain values), the name made safe and the type plain, and a request that holds a piece of the token
   * is never sent. The host's answer is reduced to its url and expiry; an error from the host becomes our fixed text.
   */
  const fileLinksFor = (toolName: unknown): CallFileLinks | undefined => {
    const host = hostLinks;
    if (typeof host !== 'function') return undefined;
    const tool = typeof toolName === 'string' ? stripPrefix(toolName.trim()) : '';
    return async file => {
      const ids = fileLinkIdsInForm(file?.ids);
      if (!ids) throw new Error(FILE_LINK_IDS_REFUSED);
      const size = file.sizeBytes;
      const request: FileLinkRequest = {
        tool,
        ids,
        fileName: safeFileName(file.fileName),
        contentType: plainContentType(file.contentType),
        ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
      };
      if (leaksSecret(request, redactor)) throw new Error(FILE_LINK_KEY_REFUSED);
      let link: FileLinkResult;
      try {
        link = await host({ ...request, ids: { ...ids } });
      } catch {
        throw new Error(FILE_LINK_REFUSED);
      }
      if (!link || typeof link.url !== 'string' || typeof link.expiresAt !== 'string') throw new Error(FILE_LINK_REFUSED);
      return { url: link.url, expiresAt: link.expiresAt };
    };
  };

  return {
    /**
     * resolveBillyChange bound to this instance: a value that holds a piece of
     * this instance's token is left out of the values.
     */
    resolveChange(toolName: string, input: GatewayJsonObject = {}, resolveOptions: { pseudonymKey?: string | Uint8Array } = {}) {
      return resolveBillyChange(toolName, input, { ...resolveOptions, redactor });
    },
    /** resolveBillyBatchChange bound to this instance, as resolveChange. */
    resolveBatchChange(toolName: string, input: GatewayJsonObject = {}, resolveOptions: { pseudonymKey?: string | Uint8Array } = {}) {
      return resolveBillyBatchChange(toolName, input, { ...resolveOptions, redactor });
    },
    /** Tools enabled on this instance (the policy's or BILLY_DISABLED_TOOLS' disabled tools are left out). */
    tools: underPolicy(() => billyGatewayTools.filter(tool => !isToolOff(tool))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      // The whole result, text and data (keys included, numbers by their string form), with this instance's secrets
      // redacted: upstream data can echo the key, and so can an error. Redacted first, as data and depth-limited, and
      // only then copied as JSON, so no key is serialised and no deep value can exhaust the stack.
      return underPolicy(() =>
        runCall(toolName, input, context).then(
          // A second pass covers what the first one inserted (the depth placeholder). Then the sink check, as the very
          // last step: a result that holds a piece of the key anywhere, outer fields included, is withheld whole.
          result => {
            // Images are set aside before redaction and put back unchanged afterwards (src/attachments.ts): their
            // bytes are checked for the token on their own. Everything else is redacted and checked as before.
            const { shown, ...textOnly } = result;
            // The data also goes into the text, built from this final, redacted copy, so the sink check covers it.
            const final = withDataInText(
              withFailureInForm(
                JSON.parse(JSON.stringify(redactDeep(redactDeep(textOnly, redactor), redactor))) as GatewayToolResult,
              ),
            );
            // An answer in a fixed form that no longer fits it after redaction (a value shared a piece with the key,
            // say an amount) is withheld whole, never sent as if it were the form.
            if (!final.isError && final.structuredContent !== undefined && !fitsOutputForm(toolOf(toolName), final.structuredContent)) {
              return withheldResult();
            }
            // A withheld batch never reads as if nothing happened: its rows may have been carried out.
            if (leaksSecret(final, redactor)) return isBatchTool(toolName) ? withheldBatchResult() : withheldResult();
            const images = final.isError ? [] : imagesWithoutKey(shown, redactor);
            return images.length > 0 ? { ...final, shown: images } : final;
          },
        ),
      fileLinksFor(toolName));
    },
    /**
     * Open a file as a stream, for a link made through `fileLinks`: the tool and the ids the host got in its hook.
     * Checked and audited as a call of that tool with the ids as its input: the tool must be enabled on the instance
     * and the ids must pass its input schema. The attachment is read again, so the name is Billy's current one. An
     * error result is redacted and in the same form as callTool's.
     */
    openFile(toolName: string, ids: Record<string, string>, context?: GatewayCallContext): Promise<GatewayOpenedFile> {
      return underPolicy(() => openFileCall(toolName, ids, context));
    },
  };

  /** An error result of openFile in final form: redacted, its metadata in form, and the sink check last. */
  function refusedFile(result: GatewayToolResult): { ok: false; result: GatewayToolResult } {
    const final = withFailureInForm(
      JSON.parse(JSON.stringify(redactDeep(redactDeep(result, redactor), redactor))) as GatewayToolResult,
    );
    return { ok: false, result: leaksSecret(final, redactor) ? withheldResult() : final };
  }

  async function openFileCall(
    toolName: string,
    ids: Record<string, string>,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayOpenedFile> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
      const opener = tool?.openFile;
      if (!tool || !opener) {
        await auditRejectedCall(tool ? tool.name : String(toolName), ids, 'unknown_tool', context);
        return refusedFile(errorResult('openFile: the tool does not show files.'));
      }
      const checked = fileLinkIdsInForm(ids);
      const parsed = checked ? tool.inputSchema.safeParse(checked) : undefined;
      if (!parsed?.success) {
        await auditRejectedCall(tool.name, ids, 'invalid_input', context);
        return refusedFile(errorResult('Invalid input for openFile: the ids the tool gave to fileLinks are required.'));
      }
      const opened = (await executeTool(tool, client, parsed.data as Record<string, unknown>, context ?? undefined, (c, input) =>
        opener(c, input as Record<string, string>),
      )) as OpenedUpstreamFile;
      // The name and type go to the person's browser as headers: one that holds a piece of the token is replaced by a
      // fixed value built from nothing. The bytes are checked as they stream (the client's openDownload).
      const fileName = safeFileName(opened.fileName);
      const contentType = plainContentType(opened.contentType);
      const size = opened.sizeBytes;
      return {
        ok: true,
        body: opened.body,
        fileName: leaksSecret(fileName, redactor) ? safeFileName('') : fileName,
        contentType: leaksSecret(contentType, redactor) ? 'application/octet-stream' : contentType,
        ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
      };
    } catch (error) {
      return refusedFile(errorResult(formatUnknownError(error, redactor), failureMetadata(error)));
    }
  }

  async function runCall(
    toolName: string,
    input: GatewayJsonObject,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayToolResult> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
      if (!tool) {
        // Redacted before it is cut short: a cut key would no longer match the redactor.
        await auditRejectedCall(String(toolName), input, 'unknown_tool', context);
        return errorResult('Unsupported Billy gateway tool.');
      }

      const parsed = tool.inputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        const reason = `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`;
        await auditRejectedCall(tool.name, input, 'invalid_input', context);
        return errorResult(redactor.redact(reason));
      }

      const data = await executeTool(tool, client, parsed.data as Record<string, unknown>, context ?? undefined);
      const images = imagesOf(data);
      const batch = asBatchOutcome(tool, data);
      const summary = batch ? batchSummary(batch) : tool.summary;
      const text = tool.returnsUpstreamContent ? `${summary} ${UNTRUSTED_CONTENT_NOTE}` : summary;
      // A batch in which every row certainly failed is an error, with its outcome per row kept for the host's log.
      if (batch && batchChangedNothing(batch)) return { ...jsonResult(text, data), isError: true };
      return images ? { ...jsonResult(text, data), shown: [...images] } : jsonResult(text, data);
    } catch (error) {
      return errorResult(formatUnknownError(error, redactor), failureMetadata(error));
    }
  }
}

/**
 * The images of an answer that may leave: JPEG or PNG blocks in form, copied, and none whose bytes (or base64) hold a
 * piece of the token in any of its forms. The token is printable ASCII, so it is looked for in the bytes as Latin-1.
 */
function imagesWithoutKey(shown: GatewayToolResult['shown'], redactor: SecretRedactor): GatewayImageContent[] {
  if (!Array.isArray(shown)) return [];
  const images: GatewayImageContent[] = [];
  for (const block of shown) {
    if (!block || block.type !== 'image' || typeof block.data !== 'string') continue;
    if (block.mimeType !== 'image/jpeg' && block.mimeType !== 'image/png') continue;
    if (redactor.matches(block.data) || redactor.matches(Buffer.from(block.data, 'base64').toString('latin1'))) continue;
    images.push({ type: 'image', data: block.data, mimeType: block.mimeType });
  }
  return images;
}

/** The tool for a name, with or without the prefix. */
function toolOf(toolName: unknown): ToolDefinition | undefined {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  return name === '' ? undefined : findTool(`${TOOL_PREFIX}${stripPrefix(name)}`);
}

/** True for the name (with or without the prefix) of a batch tool. */
function isBatchTool(toolName: unknown): boolean {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  return name !== '' && findTool(`${TOOL_PREFIX}${stripPrefix(name)}`)?.batch !== undefined;
}

/** One gateway instance, as returned by createBillyGateway. */
export type BillyGateway = ReturnType<typeof createBillyGateway>;

/** The data as it came; callTool redacts it and only then copies it as JSON. */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: (structuredContent ?? null) as GatewayJsonValue,
  };
}

/**
 * The redacted data, also as compact JSON in the text block after the summary, as the MCP spec asks of a tool
 * that returns structured content: many clients read only the text. Built from the final, redacted copy, so the
 * text holds exactly `structuredContent` and nothing more. Error results have no data and are left as they are.
 */
function withDataInText(result: GatewayToolResult): GatewayToolResult {
  if (result.isError || result.structuredContent === undefined) return result;
  const [first, ...rest] = result.content;
  const summary = first?.text ?? '';
  return {
    ...result,
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(result.structuredContent)}` }, ...rest],
  };
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(failure ? { failure } : {}),
  };
}

/**
 * The failure metadata as it must be after redaction: on an error result only, a status of 100-599 and a request id
 * still in the form of one (redaction can have changed it). Anything else is dropped, never passed on.
 */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, ...rest } = result;
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const status = failure.httpStatus;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return rest;
  const requestId = vendorRequestId(failure.requestId);
  // The vendor's message only for a refusal that proves nothing was done, and only as text in form after redaction.
  const vendorMessage = vendorMessageInForm(failure.vendorMessage, status);
  return {
    ...rest,
    failure: {
      httpStatus: status,
      ...(requestId === undefined ? {} : { requestId }),
      ...(vendorMessage === undefined ? {} : { vendorMessage }),
    },
  };
}
