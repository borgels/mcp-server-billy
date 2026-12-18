import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHmac, createHash } from 'node:crypto';
import { z } from 'zod/v4';
import {
  DELETE_DRAFT_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../billy/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../billy/audit.js';
import { readOnlyClient, type UpstreamClient } from '../billy/client.js';
import { formatUnknownError, redactDeep, type SecretRedactor } from '../errors.js';
import { withheldBatchResult, withheldResult } from '../fallbacks.js';
import { BATCH_CONCURRENCY, batchChangedNothing, batchItems, batchSummary, MAX_BATCH_ITEMS, type BatchOutcome } from '../batch.js';
import { runRows } from '../billy/batch-rows.js';
import { leaksSecret } from '../key-admission.js';
import {
  approveBill,
  approveInvoice,
  ATTACHMENT_SORT,
  ATTACHMENT_TYPES,
  attachFile,
  BILL_FILTERS,
  checkConnection,
  createContact,
  createCreditNote,
  createDaybookTransaction,
  createDraftBill,
  createDraftInvoice,
  createProduct,
  deleteDraftBill,
  deleteDraftInvoice,
  getAttachmentFile,
  getBill,
  getContact,
  getInvoice,
  getOrganization,
  getProduct,
  listAccounts,
  listAttachments,
  listBills,
  listContacts,
  listDaybooks,
  listDaybookTransactions,
  listInvoices,
  listPostings,
  listProducts,
  listTaxRates,
  MAX_FILE_BASE64,
  MAX_FILE_BYTES,
  MAX_PAGE_SIZE,
  openAttachmentFile,
  type OpenedUpstreamFile,
  MAX_SCAN_RECORDS,
  registerPayment,
  sendInvoiceEmail,
  SUMMARY_PAGE_SIZE,
  SUMMARY_PAGES,
  updateContact,
  updateInvoiceDraft,
  updateProduct,
  uploadInboxFile,
} from '../billy/resources.js';
import type { FileType } from '../attachments.js';
import { checkInputPolicy, checkToolPolicy, currentInstancePolicy, isToolDisabled, redactInScope, runInCallScope, validatePolicyConfig } from '../billy/policy.js';
import {
  COUNTRY_PATTERN,
  CURRENCY_PATTERN,
  isAmount,
  isCurrency,
  isIsoDate,
  isRecordId,
  MAX_AMOUNT,
  RECORD_ID_PATTERN,
} from '../billy/values.js';
import { billsDueOutput, keyFiguresOutput, overdueByCustomerOutput } from '../billy/output-schemas.js';
import {
  BILLS_DEFAULT_LIMIT,
  BILLS_MAX_DAYS,
  BILLS_MAX_LIMIT,
  billsDueAnswer,
  billsSpan,
  keyFiguresAnswer,
  OVERDUE_DEFAULT_LIMIT,
  OVERDUE_MAX_LIMIT,
  overdueByCustomerAnswer,
  todayInDenmark,
} from '../billy/summaries.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS | typeof DELETE_DRAFT_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (BillyClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/** What a write tool does. */
export type BillyChangeAction = 'create' | 'update' | 'approve' | 'register_payment' | 'send' | 'attach' | 'delete';

/** The kind of record a write tool touches. */
export type BillyChangeRecord = 'contact' | 'product' | 'invoice' | 'bill' | 'payment' | 'daybook_transaction' | 'attachment';

/**
 * The type a logged value must have; anything else is left out of the values.
 *   recordId  a Billy record id (opaque, chosen by Billy), in clear
 *   amount    a positive amount of at most two decimals, in clear
 *   currency  an ISO 4217 code, in clear
 *   date      a date YYYY-MM-DD, in clear
 *   count     the number of entries in a list (lines), never the entries
 *   flag      true or false, in clear
 *   kind      one value from a fixed list the tool's schema allows, in clear
 *   pseudonym a number the company chose (contact number, product number,
 *             voucher number). It can be any text, so it is never logged in
 *             clear: "sha256:" and 16 hex characters, or "hmac:" with a key
 *             from the host.
 * Names, addresses, descriptions and other free text are never log fields.
 */
export type BillyLogFieldType = 'recordId' | 'amount' | 'currency' | 'date' | 'count' | 'flag' | 'kind' | 'pseudonym';

export interface BillyLogField {
  readonly name: string;
  readonly type: BillyLogFieldType;
}

/**
 * Write tools only: what the change does, for a host that logs a change
 * before it is sent. `logFields` are the input fields that identify it, each
 * with the one type its value must have.
 */
export interface BillyChangeSpec {
  readonly action: BillyChangeAction;
  readonly record: BillyChangeRecord;
  /** Always false: no tool moves money. A registered payment is an entry in the books. */
  readonly movesMoney: false;
  readonly logFields: readonly BillyLogField[];
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`billy_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  annotations: ToolAnnotations;
  /**
   * The gateway risk level when it is not the one the annotations give. Only
   * 'write', for deleting a draft that was never approved or sent: it had no
   * effect outside Billy, so it is an ordinary change, while the MCP
   * annotations still say a record is removed.
   */
  riskLevel?: 'write';
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /**
   * True when the tool can read more than its name says: anything in the
   * system, chosen by the input. None of these tools does.
   */
  broad?: boolean;
  /** Write tools: what the change does. */
  change?: BillyChangeSpec;
  /**
   * True when a person should confirm each call outside the chat before it
   * runs: a call that moves money. No tool here does (registering a payment
   * only records it in the books). Published in the gateway catalog.
   */
  requiresConfirmation?: boolean;
  /**
   * A batch tool (src/batch.ts): its input has `items`, 1 to `maxItems` rows of the row tool's input, and its answer
   * one outcome per row. Published as `batch` in the gateway catalog.
   */
  batch?: BatchSpec;
  /**
   * The fixed form of the answer (MCP outputSchema), as JSON Schema with an object root, on the tools whose answer the
   * server composes itself (src/billy/output-schemas.ts). Published in the gateway catalog; the handler's answer is the
   * gateway's `structuredContent` in this form.
   */
  outputSchema?: { readonly [key: string]: unknown };
  /**
   * A tool that puts a file into Billy (src/attachments.ts): `field` is the input field with the file as base64,
   * `nameField` and `typeField` the fields with its name and MIME type, `maxBytes` the largest file (decoded) and
   * `types` the accepted types. The handler checks the file with decodeFileInput and the same rules. Published as
   * `file` in the gateway catalog, so a host can fill the field itself.
   */
  file?: { field: string; nameField?: string; typeField?: string; maxBytes: number; types: readonly FileType[] };
  /**
   * A tool that shows a file as a link (src/attachments.ts): opens the file as a stream when the host's link is
   * opened (the gateway's openFile). It gets the ids the handler gave the host's `fileLinks` hook, checked with the
   * tool's own input schema, and runs under the same policy and audit as the tool.
   */
  openFile?: (client: UpstreamClient, ids: Record<string, string>) => Promise<OpenedUpstreamFile>;
  /** Cross-field checks the schema shape cannot express. Returns a refusal or undefined. */
  check?: (input: Record<string, unknown>) => string | undefined;
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
  } as unknown as ToolDefinition;
}

const change = (
  action: BillyChangeAction,
  record: BillyChangeRecord,
  logFields: Record<string, BillyLogFieldType>,
): BillyChangeSpec => ({
  action,
  record,
  movesMoney: false,
  logFields: Object.entries(logFields).map(([name, type]) => ({ name, type })),
});

// ---------------------------------------------------------------------------
// Schemas

const recordId = (what: string) => z.string().trim().regex(RECORD_ID_PATTERN).describe(what);
const dateSchema = z.string().trim().refine(isIsoDate, 'must be a date written YYYY-MM-DD');
const amountSchema = z
  .number()
  .refine(isAmount, `must be more than 0 and at most ${MAX_AMOUNT}, with at most two decimals`)
  .describe('Amount in the currency, e.g. 1250.50 for 1.250,50 kr.');
const currencySchema = z.string().trim().regex(CURRENCY_PATTERN).describe('ISO 4217 currency code, e.g. DKK.');
const text = (max: number) => z.string().trim().min(1).max(max);
const limitSchema = z.number().int().min(1).max(500).optional().describe('Most records to return (default 100, at most 500).');
const pageShape = {
  page: z.number().int().min(1).max(10_000).optional().describe('Page number, from 1 (default 1).'),
  pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe(`Records per page (default 100, at most ${MAX_PAGE_SIZE}).`),
  sortDirection: z.enum(['ASC', 'DESC']).optional().describe('ASC (default) or DESC.'),
};
const entryDateShape = {
  minEntryDate: dateSchema.optional().describe('Only entries dated on or after this date, YYYY-MM-DD.'),
  maxEntryDate: dateSchema.optional().describe('Only entries dated on or before this date, YYYY-MM-DD.'),
};
const dueDateShape = {
  minDueDate: dateSchema.optional().describe('Only those due on or after this date, YYYY-MM-DD.'),
  maxDueDate: dateSchema.optional().describe('Only those due on or before this date, YYYY-MM-DD.'),
};
const stateSchema = z.enum(['draft', 'approved', 'voided']);
const invoiceLinesSchema = z
  .array(
    z.strictObject({
      productId: recordId('The product id, from list_products.'),
      description: text(1000).optional().describe('Text under the product name on the line.'),
      quantity: z.number().positive().max(1_000_000).optional().describe('Quantity (default 1).'),
      unitPrice: z.number().min(0).max(MAX_AMOUNT).describe('Price per unit in the invoice currency.'),
    }),
  )
  .min(1)
  .max(100);

const contactFieldsShape = {
  type: z.enum(['company', 'person']).optional().describe('company (default) or person.'),
  countryId: z.string().trim().regex(COUNTRY_PATTERN).optional().describe('ISO country code, e.g. DK.'),
  street: text(255).optional(),
  zipcodeText: text(20).optional().describe('Postal code.'),
  cityText: text(100).optional().describe('City.'),
  contactNo: text(50).optional().describe("The company's own number for the contact."),
  phone: text(50).optional(),
  registrationNo: text(50).optional().describe('CVR number in Denmark, EU VAT number abroad.'),
  ean: z.string().trim().regex(/^\d{13}$/).optional().describe('EAN (GLN) number for e-invoices, 13 digits.'),
  isCustomer: z.boolean().optional().describe('The contact is a customer (can have invoices).'),
  isSupplier: z.boolean().optional().describe('The contact is a supplier (can have bills).'),
};

/** Billy documents paymentTermsDays as required, with no default: required when a contact is created. */
const paymentTermsDaysSchema = z.number().int().min(-365).max(365).describe('Payment terms in days, e.g. 8.');

const productFieldsShape = {
  description: text(1000).optional().describe('Default text on invoice lines with the product.'),
  productNo: text(50).optional().describe("The company's own product number."),
  accountId: recordId('The revenue account sales are booked to (from list_accounts).').optional(),
  salesTaxRulesetId: recordId('The VAT ruleset of the product.').optional(),
  prices: z
    .array(z.strictObject({ currencyId: currencySchema, unitPrice: z.number().min(0).max(MAX_AMOUNT) }))
    .max(20)
    .optional()
    .describe('Unit price per currency. On update, the list replaces the prices the product has.'),
};

function atLeastOneChange(fields: readonly string[]) {
  return (input: Record<string, unknown>): string | undefined =>
    fields.some(field => input[field] !== undefined) ? undefined : 'Nothing to change: give at least one field.';
}

const WRITE_NOTE = 'Off unless writes are enabled (BILLY_ENABLE_WRITES, or the gateway host policy enableWrites).';
/** The input fields of a file (src/attachments.ts), the same on every tool that puts a file into Billy. */
const fileShape = {
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe('The file name, such as receipt.pdf. Characters a header cannot carry become _, and the ending is set to match the file.'),
  contentBase64: z
    .string()
    .min(1)
    .max(MAX_FILE_BASE64)
    .describe('The file content as standard base64, padded, without line breaks or a data: prefix.'),
  contentType: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe('The MIME type, such as application/pdf. Checked against the content, which decides the type.'),
};
/** The catalog mark of a tool that takes a file in fileShape. */
const FILE_MARK = {
  field: 'contentBase64',
  nameField: 'fileName',
  typeField: 'contentType',
  maxBytes: MAX_FILE_BYTES,
  types: ATTACHMENT_TYPES,
} as const;
const FILE_RULE = `PDF, PNG or JPEG of at most ${MAX_FILE_BYTES / 1024 / 1024} MB, given as base64 in contentBase64 with its name. The type is read from the file itself`;
const LIST_NOTE = `Reads every page (at most ${MAX_SCAN_RECORDS} records) and filters here; complete is false when there were more.`;

const BASE_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'billy_check_connection',
    title: 'Check Billy connection',
    description: 'Check that the access token works. Returns the company id and name the token belongs to.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Checked the connection.',
    upstream: [{ access: 'read', method: 'GET', path: '/organization' }],
    handler: async client => checkConnection(client),
  }),
  defineTool({
    name: 'billy_get_organization',
    title: 'Company details (Billy)',
    description:
      "The company's own details in Billy: name, address, CVR number, base currency, fiscal year, VAT period and default payment terms. Subscription, payment card and bank details are left out.",
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the company details.',
    upstream: [{ access: 'read', method: 'GET', path: '/organization' }],
    handler: async client => getOrganization(client),
  }),
  defineTool({
    name: 'billy_list_contacts',
    title: 'List contacts (Billy)',
    description: `Customers and suppliers: id, name, number, CVR number, postal code and city. Filter by kind and by text in name, number or CVR number. ${LIST_NOTE}`,
    inputShape: {
      kind: z.enum(['customer', 'supplier', 'all']).optional().describe('customer, supplier or all (default).'),
      query: text(100).optional().describe('Text in the name, contact number or CVR number.'),
      includeArchived: z.boolean().optional().describe('Also archived contacts (default false).'),
      limit: limitSchema,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed contacts.',
    upstream: [{ access: 'read', method: 'GET', path: '/contacts' }],
    handler: async (client, input) => listContacts(client, input),
  }),
  defineTool({
    name: 'billy_get_contact',
    title: 'Get contact (Billy)',
    description: 'One customer or supplier with address, payment terms and contact persons (name and e-mail).',
    inputShape: { contactId: recordId('The contact id, from list_contacts.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched contact.',
    upstream: [{ access: 'read', method: 'GET', path: '/contacts/{contactId}' }],
    handler: async (client, input) => getContact(client, input),
  }),
  defineTool({
    name: 'billy_list_products',
    title: 'List products (Billy)',
    description: `Products with number, description, revenue account and prices. Filter by text in name, number or description. ${LIST_NOTE}`,
    inputShape: {
      query: text(100).optional().describe('Text in the name, product number or description.'),
      includeArchived: z.boolean().optional().describe('Also archived products (default false).'),
      limit: limitSchema,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed products.',
    upstream: [{ access: 'read', method: 'GET', path: '/products' }],
    handler: async (client, input) => listProducts(client, input),
  }),
  defineTool({
    name: 'billy_get_product',
    title: 'Get product (Billy)',
    description: 'One product with its prices per currency.',
    inputShape: { productId: recordId('The product id, from list_products.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched product.',
    upstream: [{ access: 'read', method: 'GET', path: '/products/{productId}' }],
    handler: async (client, input) => getProduct(client, input),
  }),
  defineTool({
    name: 'billy_list_invoices',
    title: 'List invoices (Billy)',
    description:
      'Invoices and credit notes, one page at a time: number, state (draft, approved, voided), customer, dates, amount, VAT, what is still owed (balance) and whether it is paid. Filters as Billy documents them.',
    inputShape: {
      contactId: recordId('Only invoices to this customer.').optional(),
      state: stateSchema.optional().describe('draft, approved or voided.'),
      isPaid: z.boolean().optional().describe('Only paid (true) or unpaid (false) invoices.'),
      invoiceNo: text(50).optional().describe('One invoice number.'),
      ...entryDateShape,
      ...dueDateShape,
      q: text(100).optional().describe('Search in invoice number, customer name, line text and amount.'),
      sortProperty: z.enum(['entryDate', 'dueDate', 'createdTime', 'invoiceNo', 'amount', 'balance', 'approvedTime']).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed invoices.',
    upstream: [{ access: 'read', method: 'GET', path: '/invoices' }],
    handler: async (client, input) => listInvoices(client, input),
  }),
  defineTool({
    name: 'billy_get_invoice',
    title: 'Get invoice (Billy)',
    description: 'One invoice or credit note with its lines, amounts, balance and payment state.',
    inputShape: { invoiceId: recordId('The invoice id, from list_invoices.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched invoice.',
    upstream: [{ access: 'read', method: 'GET', path: '/invoices/{invoiceId}' }],
    handler: async (client, input) => getInvoice(client, input),
  }),
  defineTool({
    name: 'billy_list_bills',
    title: 'List bills (Billy)',
    description:
      "Bills from suppliers (purchases), one page at a time: state, supplier, the supplier's invoice number, dates, amount, VAT, balance and whether it is paid.",
    inputShape: {
      contactId: recordId('Only bills from this supplier.').optional(),
      state: stateSchema.optional().describe('draft, approved or voided.'),
      isPaid: z.boolean().optional().describe('Only paid (true) or unpaid (false) bills.'),
      suppliersInvoiceNo: text(50).optional().describe("The supplier's invoice number."),
      ...entryDateShape,
      ...dueDateShape,
      q: text(100).optional().describe('Search in supplier name, line text, voucher number, amount and invoice number.'),
      sortProperty: z.enum(['entryDate', 'dueDate', 'createdTime', 'amount', 'balance', 'voucherNo']).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed bills.',
    upstream: [{ access: 'read', method: 'GET', path: '/bills' }],
    handler: async (client, input) => listBills(client, input),
  }),
  defineTool({
    name: 'billy_get_bill',
    title: 'Get bill (Billy)',
    description: 'One bill from a supplier with its lines (account, VAT rate, amount).',
    inputShape: { billId: recordId('The bill id, from list_bills.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched bill.',
    upstream: [{ access: 'read', method: 'GET', path: '/bills/{billId}' }],
    handler: async (client, input) => getBill(client, input),
  }),
  defineTool({
    name: 'billy_overdue_by_customer',
    title: 'Who owes us money (Billy)',
    description: `Who owes us money: the approved invoices that are overdue (due before today in Denmark) and not paid, summed per customer and sorted by what is left to pay, largest first. Per customer: the customer's number and name, what is left to pay in the base currency (Billy's balance, after part payments and credit notes), the number of overdue invoices, the oldest due date and how many days overdue it is today. Also the overdue amount by age (1-30, 31-60, 61-90, over 90 days). Totals cover all customers; limit (default ${OVERDUE_DEFAULT_LIMIT}, at most ${OVERDUE_MAX_LIMIT}) caps the list. An invoice in another currency is counted in notInBaseCurrency and left out of the sums; complete is false when there were more than ${SUMMARY_PAGE_SIZE} unpaid invoices. Only sums per customer; no invoice lines, texts or addresses.`,
    inputShape: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(OVERDUE_MAX_LIMIT)
        .optional()
        .describe(`The most customers to list, largest overdue amount first (default ${OVERDUE_DEFAULT_LIMIT}). The totals cover all customers.`),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Summed the overdue invoices per customer.',
    upstream: [
      { access: 'read', method: 'GET', path: '/invoices' },
      { access: 'read', method: 'GET', path: '/organization' },
      { access: 'read', method: 'GET', path: '/contacts/{contactId}' },
    ],
    outputSchema: overdueByCustomerOutput,
    handler: async (client, input) => overdueByCustomerAnswer(client, input),
  }),
  defineTool({
    name: 'billy_key_figures',
    title: 'Key figures (Billy)',
    description: `The invoices as they are now: what customers owe in all (the approved invoices with something left to pay, including VAT, in the base currency) and how many, and how much of it is overdue (due before today in Denmark). Billy's API has no report of turnover or result, so those are not given: use list_postings for the books. An invoice in another currency is counted in notInBaseCurrency and left out of the sums; complete is false when there were more than ${SUMMARY_PAGE_SIZE} unpaid invoices. Only sums.`,
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Summed the unpaid and overdue invoices.',
    upstream: [
      { access: 'read', method: 'GET', path: '/invoices' },
      { access: 'read', method: 'GET', path: '/organization' },
    ],
    outputSchema: keyFiguresOutput,
    handler: async client => keyFiguresAnswer(client),
  }),
  defineTool({
    name: 'billy_bills_due',
    title: 'Bills falling due (Billy)',
    description: `Which bills fall due: the approved, unpaid bills from suppliers whose due date is from fromDate (default today in Denmark) to toDate (default the Sunday that ends that week, at most ${BILLS_MAX_DAYS} days), with what is left to pay in the base currency (Billy's balance). Per day: the sum and the number of bills, for every day in the span. The largest bills (limit, default ${BILLS_DEFAULT_LIMIT}, at most ${BILLS_MAX_LIMIT}) with the supplier's number and name, the amount and the due date. Totals cover all bills in the span. A bill in another currency is counted in notInBaseCurrency and left out of the sums. Only sums and the supplier per bill; no lines, texts or bank details.`,
    inputShape: {
      fromDate: dateSchema.optional().describe('The first due date to count, YYYY-MM-DD (default today in Denmark).'),
      toDate: dateSchema
        .optional()
        .describe(`The last due date to count, YYYY-MM-DD (default the Sunday that ends fromDate's week). At most ${BILLS_MAX_DAYS} days from fromDate, both counted.`),
      limit: z
        .number()
        .int()
        .min(1)
        .max(BILLS_MAX_LIMIT)
        .optional()
        .describe(`The most bills to list, largest first (default ${BILLS_DEFAULT_LIMIT}). The totals and the days cover all bills.`),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Summed the bills falling due.',
    upstream: [
      { access: 'read', method: 'GET', path: '/bills' },
      { access: 'read', method: 'GET', path: '/organization' },
      { access: 'read', method: 'GET', path: '/contacts/{contactId}' },
    ],
    outputSchema: billsDueOutput,
    check: input => {
      const span = billsSpan(input as { fromDate?: string; toDate?: string }, todayInDenmark());
      return typeof span === 'string' ? span : undefined;
    },
    handler: async (client, input) => billsDueAnswer(client, input),
  }),
  defineTool({
    name: 'billy_list_accounts',
    title: 'Chart of accounts (Billy)',
    description: `The chart of accounts: number, name, group, VAT rate, and whether the account is a bank or payment account. Bank account numbers and IBANs are shown only as their last four characters. Read only: nothing here can change the chart of accounts. ${LIST_NOTE}`,
    inputShape: {
      bankAccountsOnly: z.boolean().optional().describe('Only bank accounts.'),
      paymentEnabledOnly: z.boolean().optional().describe('Only accounts payments can be registered on.'),
      includeArchived: z.boolean().optional().describe('Also archived accounts (default false).'),
      query: text(100).optional().describe('Text in the name or description, or an account number.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed accounts.',
    upstream: [{ access: 'read', method: 'GET', path: '/accounts' }],
    handler: async (client, input) => listAccounts(client, input),
  }),
  defineTool({
    name: 'billy_list_postings',
    title: 'List postings (Billy)',
    description:
      'Postings in the books, one page at a time: date, text, account, amount, debit or credit. Filter by account, transaction, dates and text.',
    inputShape: {
      accountId: recordId('Only postings on this account (from list_accounts).').optional(),
      transactionId: recordId('Only postings of this transaction.').optional(),
      ...entryDateShape,
      isVoided: z.boolean().optional().describe('Only voided (true) or not voided (false) postings.'),
      q: text(100).optional().describe('Search in the posting text.'),
      sortProperty: z.enum(['entryDate', 'priority']).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed postings.',
    upstream: [{ access: 'read', method: 'GET', path: '/postings' }],
    handler: async (client, input) => listPostings(client, input),
  }),
  defineTool({
    name: 'billy_list_daybooks',
    title: 'List daybooks (Billy)',
    description: 'The daybooks (kassekladder) of the company, with their default contra account.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed daybooks.',
    upstream: [{ access: 'read', method: 'GET', path: '/daybooks' }],
    handler: async client => listDaybooks(client),
  }),
  defineTool({
    name: 'billy_list_daybook_transactions',
    title: 'List daybook transactions (Billy)',
    description: 'Daybook transactions with their lines, one page at a time. Filter by daybook, state, dates and text.',
    inputShape: {
      daybookId: recordId('Only this daybook (from list_daybooks).').optional(),
      state: stateSchema.optional().describe('draft, approved or voided.'),
      ...entryDateShape,
      q: text(100).optional().describe('Search in description and voucher number.'),
      sortProperty: z.enum(['priority', 'entryDate', 'createdTime']).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed daybook transactions.',
    upstream: [{ access: 'read', method: 'GET', path: '/daybookTransactions' }],
    handler: async (client, input) => listDaybookTransactions(client, input),
  }),
  defineTool({
    name: 'billy_list_tax_rates',
    title: 'List VAT rates (Billy)',
    description: 'The VAT rates of the company, with rate and whether they apply to sales or purchases.',
    inputShape: { includeInactive: z.boolean().optional().describe('Also inactive rates (default false).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed VAT rates.',
    upstream: [{ access: 'read', method: 'GET', path: '/taxRates' }],
    handler: async (client, input) => listTaxRates(client, input),
  }),

  // -------------------------------------------------------------------------
  // Writes. No tool deletes anything approved, booked or sent, sends an e-invoice, changes the chart of accounts,
  // VAT rates, the company's details, users or any bank details, or moves money. Deleting is only of a draft
  // invoice or bill that was never approved or sent; sending is only of an approved invoice, by e-mail.

  defineTool({
    name: 'billy_create_contact',
    title: 'Create contact (Billy)',
    description: `Create a customer or supplier, optionally with contact persons. Contacts in Billy have no bank details. ${WRITE_NOTE}`,
    inputShape: {
      name: text(255).describe('Company or person name.'),
      ...contactFieldsShape,
      countryId: z.string().trim().regex(COUNTRY_PATTERN).describe('ISO country code, e.g. DK.'),
      paymentTermsDays: paymentTermsDaysSchema,
      contactPersons: z
        .array(
          z.strictObject({
            name: text(255).optional(),
            email: z.email().max(255).optional(),
            isPrimary: z.boolean().optional(),
          }),
        )
        .max(10)
        .optional()
        .describe('Contact persons; each needs a name or an e-mail. The e-mail is where Billy sends invoices.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created contact.',
    upstream: [{ access: 'write', method: 'POST', path: '/contacts' }],
    change: change('create', 'contact', {
      type: 'kind',
      countryId: 'kind',
      isCustomer: 'flag',
      isSupplier: 'flag',
      contactNo: 'pseudonym',
      contactPersons: 'count',
    }),
    check: input => {
      const persons = (input.contactPersons as Array<Record<string, unknown>> | undefined) ?? [];
      return persons.some(person => !person.name && !person.email) ? 'Each contact person needs a name or an e-mail.' : undefined;
    },
    handler: async (client, input) => createContact(client, input),
  }),
  defineTool({
    name: 'billy_update_contact',
    title: 'Update contact (Billy)',
    description: `Change the fields given on a customer or supplier; fields left out stay as they are. Contact persons are not changed here. ${WRITE_NOTE}`,
    inputShape: {
      contactId: recordId('The contact id, from list_contacts.'),
      name: text(255).optional(),
      ...contactFieldsShape,
      paymentTermsDays: paymentTermsDaysSchema.optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated contact.',
    upstream: [{ access: 'write', method: 'PUT', path: '/contacts/{contactId}' }],
    change: change('update', 'contact', { contactId: 'recordId', isCustomer: 'flag', isSupplier: 'flag' }),
    check: atLeastOneChange(['name', 'paymentTermsDays', ...Object.keys(contactFieldsShape)]),
    handler: async (client, input) => updateContact(client, input),
  }),
  defineTool({
    name: 'billy_create_product',
    title: 'Create product (Billy)',
    description: `Create a product with prices. Without accountId and salesTaxRulesetId, Billy uses the company's defaults. ${WRITE_NOTE}`,
    inputShape: { name: text(255).describe('Product name.'), ...productFieldsShape },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created product.',
    upstream: [{ access: 'write', method: 'POST', path: '/products' }],
    change: change('create', 'product', { productNo: 'pseudonym', accountId: 'recordId', prices: 'count' }),
    handler: async (client, input) => createProduct(client, input),
  }),
  defineTool({
    name: 'billy_update_product',
    title: 'Update product (Billy)',
    description: `Change the fields given on a product; fields left out stay as they are. Prices, when given, replace the product's prices. ${WRITE_NOTE}`,
    inputShape: { productId: recordId('The product id, from list_products.'), name: text(255).optional(), ...productFieldsShape },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated product.',
    upstream: [{ access: 'write', method: 'PUT', path: '/products/{productId}' }],
    change: change('update', 'product', { productId: 'recordId', accountId: 'recordId', prices: 'count' }),
    check: atLeastOneChange(['name', ...Object.keys(productFieldsShape)]),
    handler: async (client, input) => updateProduct(client, input),
  }),
  defineTool({
    name: 'billy_create_draft_invoice',
    title: 'Create draft invoice (Billy)',
    description: `Create an invoice as a draft, with lines from products. It is not approved (booked), e-mailed or sent; a draft can still be changed or deleted in Billy. Billy gives it a number from the company's invoice number model when it is created. ${WRITE_NOTE}`,
    inputShape: {
      contactId: recordId('The customer id, from list_contacts.'),
      entryDate: dateSchema.describe('Invoice date, YYYY-MM-DD.'),
      currencyId: currencySchema.describe('ISO 4217 currency code of the invoice, e.g. DKK (get_organization gives the base currency).'),
      paymentTermsDays: z.number().int().min(-365).max(365).describe('Payment terms in days (get_contact gives the customer\'s).'),
      taxMode: z.enum(['incl', 'excl']).optional().describe('Unit prices include (incl) or exclude (excl) VAT. Default: the company setting.'),
      contactMessage: text(2000).optional().describe('Message to the customer at the top of the invoice.'),
      lines: invoiceLinesSchema.describe('Invoice lines, at least one.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created draft invoice.',
    upstream: [{ access: 'write', method: 'POST', path: '/invoices' }],
    change: change('create', 'invoice', { contactId: 'recordId', entryDate: 'date', currencyId: 'currency', lines: 'count' }),
    handler: async (client, input) => createDraftInvoice(client, input),
  }),
  defineTool({
    name: 'billy_update_invoice_draft',
    title: 'Update draft invoice (Billy)',
    description: `Change a draft invoice: its date, payment terms, VAT mode, message or lines; fields left out stay as they are. Lines, when given, replace all the invoice's lines. Reads the invoice just before the change and refuses unless it is a draft invoice (not approved, and not a credit note). The customer cannot be changed (Billy does not allow it): delete the draft and create a new one. Billy's documentation is unclear on whether the date and lines of a created invoice can be changed; if Billy refuses, its status is returned and nothing is changed. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: recordId('The id of the draft invoice.'),
      entryDate: dateSchema.optional().describe('Invoice date, YYYY-MM-DD.'),
      paymentTermsDays: z.number().int().min(-365).max(365).optional().describe('Payment terms in days.'),
      taxMode: z.enum(['incl', 'excl']).optional().describe('Unit prices include (incl) or exclude (excl) VAT.'),
      contactMessage: text(2000).optional().describe('Message to the customer at the top of the invoice.'),
      lines: invoiceLinesSchema.optional().describe("New lines, at least one; they replace all the invoice's lines."),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated draft invoice.',
    upstream: [
      { access: 'read', method: 'GET', path: '/invoices/{invoiceId}' },
      { access: 'write', method: 'PUT', path: '/invoices/{invoiceId}' },
    ],
    change: change('update', 'invoice', { invoiceId: 'recordId', entryDate: 'date', lines: 'count' }),
    check: atLeastOneChange(['entryDate', 'paymentTermsDays', 'taxMode', 'contactMessage', 'lines']),
    handler: async (client, input) => updateInvoiceDraft(client, input),
  }),
  defineTool({
    name: 'billy_approve_invoice',
    title: 'Approve draft invoice (Billy)',
    description: `Approve (book) a draft invoice. Reads it first and refuses unless it is a draft. Billy then books it; an approved invoice cannot be returned to draft, only credited. It is not e-mailed or sent as an e-invoice. ${WRITE_NOTE}`,
    inputShape: { invoiceId: recordId('The id of the draft invoice.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Approved invoice.',
    upstream: [
      { access: 'read', method: 'GET', path: '/invoices/{invoiceId}' },
      { access: 'write', method: 'PUT', path: '/invoices/{invoiceId}' },
    ],
    change: change('approve', 'invoice', { invoiceId: 'recordId' }),
    handler: async (client, input) => approveInvoice(client, input),
  }),
  defineTool({
    name: 'billy_send_invoice',
    title: 'E-mail approved invoice (Billy)',
    description: `E-mail an approved invoice to one contact person of its customer, through Billy (as "send" in Billy). Reads the invoice and the contact person first, and refuses unless the invoice is approved and the contact person belongs to the invoice's customer and has an e-mail address. Billy sends to one contact person per call. It is not sent as an e-invoice. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: recordId('The approved invoice, from list_invoices.'),
      contactPersonId: recordId("A contact person of the invoice's customer, from get_contact."),
      emailSubject: text(255).describe('Subject of the e-mail.'),
      emailBody: text(5000).describe('Text of the e-mail.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Sent the invoice by e-mail.',
    upstream: [
      { access: 'read', method: 'GET', path: '/invoices/{invoiceId}' },
      { access: 'read', method: 'GET', path: '/contactPersons/{contactPersonId}' },
      { access: 'write', method: 'POST', path: '/invoices/{invoiceId}/emails' },
    ],
    change: change('send', 'invoice', { invoiceId: 'recordId', contactPersonId: 'recordId' }),
    handler: async (client, input) => sendInvoiceEmail(client, input),
  }),
  defineTool({
    name: 'billy_create_credit_note',
    title: 'Create draft credit note (Billy)',
    description: `Create a credit note as a draft for an approved (booked) invoice: for the whole invoice, or for chosen lines of it, each with at most the quantity and unit price on the invoice. The customer, currency, VAT mode and payment terms are the invoice's. It is sent with type creditNote, which Billy's documentation does not name; if Billy refuses it, its status is returned and nothing is created. Reads the invoice first and refuses unless it is an approved invoice (not a draft, and not a credit note); a whole credit is refused when the invoice already has a credit note. A line with a discount can only be credited whole. It is not approved or sent: approve it with approve_invoice and e-mail it with send_invoice. It moves no money. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: recordId('The approved invoice to credit, from list_invoices.'),
      entryDate: dateSchema.describe('Date of the credit note, YYYY-MM-DD.'),
      contactMessage: text(2000).optional().describe('Message to the customer at the top of the credit note.'),
      lines: z
        .array(
          z.strictObject({
            lineId: recordId("The invoice line to credit (the line's id, from get_invoice)."),
            quantity: z.number().positive().max(1_000_000).optional().describe("Quantity to credit, at most the line's (default: the line's)."),
            unitPrice: z.number().positive().max(MAX_AMOUNT).optional().describe("Unit price to credit, at most the line's (default: the line's)."),
          }),
        )
        .min(1)
        .max(100)
        .optional()
        .describe('Only these lines of the invoice. Left out: the whole invoice is credited.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created draft credit note.',
    upstream: [
      { access: 'read', method: 'GET', path: '/invoices/{invoiceId}' },
      { access: 'read', method: 'GET', path: '/invoices' },
      { access: 'write', method: 'POST', path: '/invoices' },
    ],
    change: change('create', 'invoice', { invoiceId: 'recordId', entryDate: 'date', lines: 'count' }),
    check: input => {
      const chosen = ((input.lines as Array<{ lineId: string }> | undefined) ?? []).map(line => line.lineId);
      return new Set(chosen).size === chosen.length ? undefined : 'Give each invoice line at most once.';
    },
    handler: async (client, input) => createCreditNote(client, input),
  }),
  defineTool({
    name: 'billy_delete_draft_invoice',
    title: 'Delete draft invoice (Billy)',
    description: `Delete a draft invoice that was never approved or sent. Reads it first and refuses unless it is a draft with no approval and sent state unsent. An approved invoice can never be deleted here; it is credited in Billy. ${WRITE_NOTE}`,
    inputShape: { invoiceId: recordId('The id of the draft invoice.') },
    annotations: DELETE_DRAFT_ANNOTATIONS,
    riskLevel: 'write',
    returnsUpstreamContent: false,
    summary: 'Deleted the draft invoice.',
    upstream: [
      { access: 'read', method: 'GET', path: '/invoices/{invoiceId}' },
      { access: 'write', method: 'DELETE', path: '/invoices/{invoiceId}' },
    ],
    change: change('delete', 'invoice', { invoiceId: 'recordId' }),
    handler: async (client, input) => deleteDraftInvoice(client, input),
  }),
  defineTool({
    name: 'billy_create_draft_bill',
    title: 'Create draft bill (Billy)',
    description: `Create a bill from a supplier (a purchase voucher) as a draft, with lines on accounts. It is not approved (booked) and moves no money; a draft can still be changed or deleted. Attach the supplier's invoice or receipt with attach_bill_file. ${WRITE_NOTE}`,
    inputShape: {
      contactId: recordId('The supplier id, from list_contacts (kind supplier).'),
      entryDate: dateSchema.describe("The bill's date, YYYY-MM-DD."),
      dueDate: dateSchema.optional().describe('Due date, YYYY-MM-DD.'),
      currencyId: currencySchema.describe('ISO 4217 currency code of the bill, e.g. DKK.'),
      suppliersInvoiceNo: text(50).optional().describe("The supplier's invoice number."),
      voucherNo: text(50).optional().describe('Voucher number.'),
      taxMode: z.enum(['incl', 'excl']).optional().describe('Amounts include (incl) or exclude (excl) VAT. Default: the company setting.'),
      lines: z
        .array(
          z.strictObject({
            accountId: recordId('The expense account, from list_accounts.'),
            taxRateId: recordId('The purchase VAT rate, from list_tax_rates.'),
            description: text(255).describe('Line text.'),
            amount: amountSchema,
          }),
        )
        .min(1)
        .max(100)
        .describe('Bill lines, at least one.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created draft bill.',
    upstream: [{ access: 'write', method: 'POST', path: '/bills' }],
    change: change('create', 'bill', {
      contactId: 'recordId',
      entryDate: 'date',
      currencyId: 'currency',
      voucherNo: 'pseudonym',
      lines: 'count',
    }),
    handler: async (client, input) => createDraftBill(client, input),
  }),
  defineTool({
    name: 'billy_attach_bill_file',
    title: 'Attach file to bill (Billy)',
    description: `Attach a file to a bill: the supplier's invoice or a receipt, as ${FILE_RULE}. Refuses a voided bill. A bill keeps every file it has; nothing is replaced or deleted. ${WRITE_NOTE}`,
    inputShape: {
      billId: recordId('The bill, from list_bills or create_draft_bill.'),
      ...fileShape,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Attached the file to the bill.',
    upstream: [
      { access: 'read', method: 'GET', path: '/bills/{billId}' },
      { access: 'write', method: 'POST', path: '/files' },
      { access: 'write', method: 'POST', path: '/attachments' },
    ],
    file: FILE_MARK,
    change: change('attach', 'bill', { billId: 'recordId' }),
    handler: async (client, input) => attachFile(client, 'bill', input.billId, input),
  }),
  defineTool({
    name: 'billy_attach_invoice_file',
    title: 'Attach file to invoice (Billy)',
    description: `Attach a file to a sales invoice or credit note: an order, a delivery note or other documentation, as ${FILE_RULE}. Refuses a voided invoice. The invoice and its amounts are not changed, and an invoice keeps every file it has. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: recordId('The invoice, from list_invoices.'),
      ...fileShape,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Attached the file to the invoice.',
    upstream: [
      { access: 'read', method: 'GET', path: '/invoices/{invoiceId}' },
      { access: 'write', method: 'POST', path: '/files' },
      { access: 'write', method: 'POST', path: '/attachments' },
    ],
    file: FILE_MARK,
    change: change('attach', 'invoice', { invoiceId: 'recordId' }),
    handler: async (client, input) => attachFile(client, 'invoice', input.invoiceId, input),
  }),
  defineTool({
    name: 'billy_attach_daybook_transaction_file',
    title: 'Attach file to daybook transaction (Billy)',
    description: `Attach the voucher (a receipt, an invoice) to a transaction in a daybook (kassekladde), as ${FILE_RULE}. Refuses a voided transaction. The transaction is not changed or approved, and keeps every file it has. ${WRITE_NOTE}`,
    inputShape: {
      daybookTransactionId: recordId('The daybook transaction, from list_daybook_transactions or create_daybook_transaction.'),
      ...fileShape,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Attached the file to the daybook transaction.',
    upstream: [
      { access: 'read', method: 'GET', path: '/daybookTransactions/{daybookTransactionId}' },
      { access: 'write', method: 'POST', path: '/files' },
      { access: 'write', method: 'POST', path: '/attachments' },
    ],
    file: FILE_MARK,
    change: change('attach', 'daybook_transaction', { daybookTransactionId: 'recordId' }),
    handler: async (client, input) => attachFile(client, 'daybookTransaction', input.daybookTransactionId, input),
  }),
  defineTool({
    name: 'billy_upload_inbox_file',
    title: 'Put file in the inbox (Billy)',
    description: `Put a file in Billy's inbox of documents waiting to become a bill, an invoice or a daybook transaction (an attachment with no owner), as ${FILE_RULE}. Billy reads the amounts, date and supplier from it unless scan is false. Nothing is booked. ${WRITE_NOTE}`,
    inputShape: {
      ...fileShape,
      scan: z.boolean().optional().describe('Let Billy read the amounts, date and supplier from the document (default true).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Put the file in the inbox.',
    upstream: [{ access: 'write', method: 'POST', path: '/files' }],
    file: FILE_MARK,
    change: change('create', 'attachment', { scan: 'flag' }),
    handler: async (client, input) => uploadInboxFile(client, input),
  }),
  defineTool({
    name: 'billy_list_attachments',
    title: 'List attachments (Billy)',
    description:
      "List the files attached to one bill, invoice or daybook transaction, or the inbox of documents waiting to be booked (unhandled), with each file's name, type and size. Get a file with get_attachment_file.",
    inputShape: {
      billId: recordId('Only the attachments of this bill.').optional(),
      invoiceId: recordId('Only the attachments of this invoice.').optional(),
      daybookTransactionId: recordId('Only the attachments of this daybook transaction.').optional(),
      unhandled: z.boolean().optional().describe('true: only the inbox, attachments with no owner yet. false: only attachments with an owner.'),
      q: text(200).optional().describe('Free-text search, at least two characters.'),
      ...pageShape,
      sortProperty: z.enum(ATTACHMENT_SORT).optional().describe('Sort by priority, amount, documentDate, createdTime or supplier.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed attachments.',
    upstream: [{ access: 'read', method: 'GET', path: '/attachments' }],
    handler: async (client, input) => listAttachments(client, input),
  }),
  defineTool({
    name: 'billy_get_attachment_file',
    title: 'Get attachment file (Billy)',
    description:
      'Get a link to the file of one attachment (a PDF, a photo of a receipt), with its name, type and size. The person opens the file through the link; a small image is also shown. The link works for a short time only.',
    inputShape: { attachmentId: recordId('The attachment, from list_attachments.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched a link to the attachment file.',
    upstream: [
      { access: 'read', method: 'GET', path: '/attachments/{attachmentId}' },
      { access: 'read', method: 'GET', path: '/files/{fileId}' },
    ],
    handler: async (client, input) => getAttachmentFile(client, input),
    openFile: async (client, ids) => openAttachmentFile(client, { attachmentId: ids.attachmentId ?? '' }),
  }),
  defineTool({
    name: 'billy_approve_bill',
    title: 'Approve draft bill (Billy)',
    description: `Approve (book) a draft bill. Reads it first and refuses unless it is a draft. An approved bill cannot be returned to draft. It moves no money; a payment is registered with register_payment. ${WRITE_NOTE}`,
    inputShape: { billId: recordId('The id of the draft bill.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Approved bill.',
    upstream: [
      { access: 'read', method: 'GET', path: '/bills/{billId}' },
      { access: 'write', method: 'PUT', path: '/bills/{billId}' },
    ],
    change: change('approve', 'bill', { billId: 'recordId' }),
    handler: async (client, input) => approveBill(client, input),
  }),
  defineTool({
    name: 'billy_delete_draft_bill',
    title: 'Delete draft bill (Billy)',
    description: `Delete a draft bill that was never approved. Reads it first and refuses unless it is a draft with no approval. An approved bill can never be deleted here. ${WRITE_NOTE}`,
    inputShape: { billId: recordId('The id of the draft bill.') },
    annotations: DELETE_DRAFT_ANNOTATIONS,
    riskLevel: 'write',
    returnsUpstreamContent: false,
    summary: 'Deleted the draft bill.',
    upstream: [
      { access: 'read', method: 'GET', path: '/bills/{billId}' },
      { access: 'write', method: 'DELETE', path: '/bills/{billId}' },
    ],
    change: change('delete', 'bill', { billId: 'recordId' }),
    handler: async (client, input) => deleteDraftBill(client, input),
  }),
  defineTool({
    name: 'billy_register_payment',
    title: 'Register payment (Billy)',
    description: `Register in the books that an approved invoice was paid (money in) or a bill was paid (money out), on a payment account. It moves no money. Reads the invoice or bill and the account first, and refuses when it is not approved, already paid, a credit note, has no positive balance, the amount is more than what is owed, the currency is unknown, or the account is not a payment account in the same currency. Registrations of one document run one at a time in this server; a payment registered in Billy by someone else at the same moment is not seen. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: recordId('The invoice that was paid. Give this or billId.').optional(),
      billId: recordId('The bill that was paid. Give this or invoiceId.').optional(),
      cashAccountId: recordId('The account the money went into or out of (list_accounts with paymentEnabledOnly).'),
      amount: amountSchema,
      entryDate: dateSchema.describe('Date of the payment, YYYY-MM-DD.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Registered payment.',
    upstream: [
      { access: 'read', method: 'GET', path: '/organization' },
      { access: 'read', method: 'GET', path: '/invoices/{invoiceId}' },
      { access: 'read', method: 'GET', path: '/bills/{billId}' },
      { access: 'read', method: 'GET', path: '/accounts/{cashAccountId}' },
      { access: 'write', method: 'POST', path: '/bankPayments' },
    ],
    change: change('register_payment', 'payment', {
      invoiceId: 'recordId',
      billId: 'recordId',
      cashAccountId: 'recordId',
      amount: 'amount',
      entryDate: 'date',
    }),
    check: input =>
      (input.invoiceId === undefined) === (input.billId === undefined) ? 'Give exactly one of invoiceId and billId.' : undefined,
    handler: async (client, input) => registerPayment(client, input as never),
  }),
  defineTool({
    name: 'billy_create_daybook_transaction',
    title: 'Create draft daybook transaction (Billy)',
    description: `Put a transaction with lines in a daybook (kassekladde) as a draft. It is not approved (booked): a person approves it in Billy. ${WRITE_NOTE}`,
    inputShape: {
      daybookId: recordId('The daybook (from list_daybooks).').optional(),
      entryDate: dateSchema.describe('Date of the transaction, YYYY-MM-DD.'),
      voucherNo: text(50).optional().describe('Voucher number.'),
      description: text(255).optional().describe('Description of the transaction.'),
      lines: z
        .array(
          z.strictObject({
            accountId: recordId('The account (from list_accounts).'),
            contraAccountId: recordId('The contra account.').optional(),
            taxRateId: recordId('The VAT rate (from list_tax_rates).').optional(),
            amount: amountSchema,
            side: z.enum(['debit', 'credit']),
            text: text(255).optional().describe('Line text.'),
          }),
        )
        .min(1)
        .max(50)
        .describe('Lines, at least one.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created draft daybook transaction.',
    upstream: [{ access: 'write', method: 'POST', path: '/daybookTransactions' }],
    change: change('create', 'daybook_transaction', {
      daybookId: 'recordId',
      entryDate: 'date',
      voucherNo: 'pseudonym',
      lines: 'count',
    }),
    handler: async (client, input) => createDaybookTransaction(client, input),
  }),
];

// ---------------------------------------------------------------------------
// Changes in batch (src/batch.ts): many rows of one everyday write tool in one call.

/** A batch tool's row tool and limits. */
export interface BatchSpec {
  /** The write tool each row runs as, with its input. */
  readonly rowTool: string;
  readonly maxItems: number;
  /** The row tool's own log fields: what a host may log per row before the call (see BillyLogField). */
  readonly itemLogFields: readonly BillyLogField[];
}

const BATCH_NOTE = `Every row is checked before anything is sent; then the rows are sent one at a time, at most ${BATCH_CONCURRENCY} at once (Billy has no batch endpoint). The answer has one outcome per row: ok, failed (not carried out, with the reason) or unknown (may have been carried out: check it before repeating it). Repeat only failed rows.`;

/**
 * A batch tool for one row tool: `items` holds 1 to `maxItems` rows, each the row tool's input, and every row runs as
 * that tool (its handler, its checks, its single write). Same risk level, annotations, upstream requests and
 * confirmation as the row tool. `key` names the fields that identify the record a row changes: two rows may not change
 * the same record in one call.
 */
function batchTool(definition: {
  name: string;
  rowTool: string;
  title: string;
  does: string;
  summary: string;
  key?: readonly string[];
  maxItems?: number;
}): ToolDefinition {
  const row = BASE_TOOLS.find(tool => tool.name === definition.rowTool);
  if (!row?.change || row.annotations.readOnlyHint) {
    throw new Error(`Batch tool ${definition.name}: ${definition.rowTool} is not a write tool.`);
  }
  const maxItems = definition.maxItems ?? MAX_BATCH_ITEMS;
  const rowCheck = rowCheckOf(row, definition.key);
  const rowHandler = row.handler as (client: UpstreamClient, input: Record<string, unknown>) => Promise<unknown>;
  return defineTool({
    name: definition.name,
    title: definition.title,
    description: `${definition.does} Up to ${maxItems} rows per call (items), each with the input of ${row.name.replace(/^billy_/, '')}. ${BATCH_NOTE} ${WRITE_NOTE}`,
    inputShape: { items: batchItems(row.inputSchema, maxItems) },
    annotations: row.annotations,
    ...(row.riskLevel ? { riskLevel: row.riskLevel } : {}),
    returnsUpstreamContent: row.returnsUpstreamContent,
    summary: definition.summary,
    upstream: row.upstream,
    change: { ...row.change, logFields: [{ name: 'items', type: 'count' }] },
    ...(row.requiresConfirmation ? { requiresConfirmation: true } : {}),
    batch: { rowTool: row.name, maxItems, itemLogFields: row.change.logFields.map(field => ({ ...field })) },
    // The same check as runBatch makes, among the call's own checks: a host's change resolution refuses the call too.
    check: input => batchRefusal((input.items as Array<Record<string, unknown>> | undefined) ?? [], rowCheck),
    handler: async (client, input) => runRows(client, (input as { items: Array<Record<string, unknown>> }).items, rowHandler, rowCheck()),
  });
}

/**
 * The check of the rows of one batch call, made fresh for each call: the row tool's own check, and no two rows on the
 * same record (by `key`).
 */
function rowCheckOf(row: ToolDefinition, key?: readonly string[]) {
  return () => {
    const seen = new Map<string, number>();
    return (item: Record<string, unknown>, index: number): string | undefined => {
      const own = row.check?.(item);
      if (own) return own;
      if (!key) return undefined;
      const value = JSON.stringify(key.map(field => item[field] ?? null));
      const earlier = seen.get(value);
      if (earlier === undefined) {
        seen.set(value, index);
        return undefined;
      }
      return `the same ${key.join(' and ')} as items[${earlier}]`;
    };
  };
}

/** runBatch's refusal text for rows that do not pass the check, or undefined when every row passes. */
function batchRefusal(
  items: ReadonlyArray<Record<string, unknown>>,
  rowCheck: () => (item: Record<string, unknown>, index: number) => string | undefined,
): string | undefined {
  const check = rowCheck();
  const problems = items.flatMap((item, index) => {
    const problem = check(item, index);
    return problem ? [`items[${index}]: ${problem}`] : [];
  });
  if (problems.length === 0) return undefined;
  const more = problems.length > 20 ? `; and ${problems.length - 20} more` : '';
  return `Nothing was sent, because ${problems.length === 1 ? 'a row does' : 'rows do'} not pass the check: ${problems.slice(0, 20).join('; ')}${more}.`;
}

/** The everyday changes, many rows per call. */
const BATCH_TOOLS: ToolDefinition[] = [
  batchTool({
    name: 'billy_register_payments',
    rowTool: 'billy_register_payment',
    title: 'Register payments (Billy)',
    does: 'Register in the books that many approved invoices or bills were paid, as register_payment does for one: each row is read and refused on the same grounds. It moves no money.',
    summary: 'Registered payments.',
  }),
  batchTool({
    name: 'billy_approve_invoices',
    rowTool: 'billy_approve_invoice',
    title: 'Approve draft invoices (Billy)',
    does: 'Approve (book) many draft invoices, as approve_invoice does for one: each is read first and refused unless it is a draft. They are not e-mailed or sent as e-invoices.',
    summary: 'Approved invoices.',
    key: ['invoiceId'],
  }),
  batchTool({
    name: 'billy_send_invoices',
    rowTool: 'billy_send_invoice',
    title: 'E-mail approved invoices (Billy)',
    does: "E-mail many approved invoices, each to one contact person of its customer, as send_invoice does for one: each row is read first and refused unless the invoice is approved and the contact person is the customer's and has an e-mail address. Not sent as e-invoices.",
    summary: 'Sent the invoices by e-mail.',
    key: ['invoiceId', 'contactPersonId'],
  }),
  batchTool({
    name: 'billy_approve_bills',
    rowTool: 'billy_approve_bill',
    title: 'Approve draft bills (Billy)',
    does: 'Approve (book) many draft bills, as approve_bill does for one: each is read first and refused unless it is a draft. It moves no money.',
    summary: 'Approved bills.',
    key: ['billId'],
  }),
  batchTool({
    name: 'billy_create_daybook_transactions',
    rowTool: 'billy_create_daybook_transaction',
    title: 'Create draft daybook transactions (Billy)',
    does: 'Put many transactions with lines in daybooks (kassekladde) as drafts, as create_daybook_transaction does for one, e.g. a month of vouchers. They are not approved (booked): a person approves them in Billy.',
    summary: 'Created draft daybook transactions.',
  }),
  batchTool({
    name: 'billy_update_products',
    rowTool: 'billy_update_product',
    title: 'Update products (Billy)',
    does: "Change many products, as update_product does for one, e.g. new prices for a range of products. Only the fields given change; prices, when given, replace the product's prices.",
    summary: 'Updated products.',
    key: ['productId'],
  }),
  batchTool({
    name: 'billy_create_contacts',
    rowTool: 'billy_create_contact',
    title: 'Create contacts (Billy)',
    does: 'Create many customers or suppliers, as create_contact does for one. Contacts in Billy have no bank details.',
    summary: 'Created contacts.',
  }),
  batchTool({
    name: 'billy_update_contacts',
    rowTool: 'billy_update_contact',
    title: 'Update contacts (Billy)',
    does: 'Change many customers or suppliers, as update_contact does for one. Only the fields given change; contact persons are not changed here.',
    summary: 'Updated contacts.',
    key: ['contactId'],
  }),
];

/** Every tool: the reads and single writes, then the batch tools. */
export const BILLY_TOOLS: ToolDefinition[] = [...BASE_TOOLS, ...BATCH_TOOLS];

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

/**
 * Validate a write call's input exactly as executeTool does before it sends
 * anything: the strict schema, then the tool's own cross-field check. Used
 * by the change resolution, so a call it accepts is one that would run.
 */
export function validateCall(tool: ToolDefinition, input: unknown): { ok: true; data: Record<string, unknown> } | { ok: false } {
  const parsed = tool.inputSchema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false };
  const data = parsed.data as Record<string, unknown>;
  return tool.check?.(data) ? { ok: false } : { ok: true, data };
}

const outputForms = new Map<string, z.ZodType>();

/**
 * Whether a successful answer still fits the tool's fixed form, checked on the final, redacted copy: redaction can turn
 * a number that shares digits with the key into a text, and such an answer must not go out as if it were the form.
 * True for a tool without a fixed form.
 */
export function fitsOutputForm(tool: ToolDefinition | undefined, data: unknown): boolean {
  if (!tool?.outputSchema) return true;
  let form = outputForms.get(tool.name);
  if (!form) {
    form = z.fromJSONSchema(tool.outputSchema as never);
    outputForms.set(tool.name, form);
  }
  return form.safeParse(data).success;
}

export function findTool(name: string): ToolDefinition | undefined {
  return BILLY_TOOLS.find(tool => tool.name === name);
}

/** The pseudonym of a value: HMAC-SHA-256 with the host's key, else SHA-256; 16 hex characters with a prefix. */
export function pseudonym(value: string, key?: string | Uint8Array): string {
  if (key !== undefined && key.length > 0) {
    return `hmac:${createHmac('sha256', key).update(value).digest('hex').slice(0, 16)}`;
  }
  return `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

const KIND_VALUES = /^[A-Za-z][A-Za-z_-]{0,19}$/;

/**
 * The value of one log field when it has exactly the field's type; otherwise
 * undefined. A number the company chose comes back only as a pseudonym.
 */
export function logFieldValue(
  type: BillyLogFieldType,
  value: unknown,
  pseudonymKey?: string | Uint8Array,
): string | number | boolean | undefined {
  switch (type) {
    case 'recordId':
      return isRecordId(value) ? value : undefined;
    case 'amount':
      return isAmount(value) ? value : undefined;
    case 'currency':
      return isCurrency(value) ? value : undefined;
    case 'date':
      return isIsoDate(value) ? value : undefined;
    case 'count':
      return Array.isArray(value) ? value.length : undefined;
    case 'flag':
      return typeof value === 'boolean' ? value : undefined;
    case 'kind':
      return typeof value === 'string' && KIND_VALUES.test(value) ? value : undefined;
    case 'pseudonym':
      return typeof value === 'string' && value.length > 0 && value.length <= 100 ? pseudonym(value, pseudonymKey) : undefined;
    default:
      return undefined;
  }
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(BILLY_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (BILLY_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return BILLY_TOOLS.filter(tool => !isToolOff(tool));
}

/** A tool turned off on this instance: by its own name, or, for a batch tool, by its row tool's name. */
export function isToolOff(tool: { name: string; batch?: { rowTool: string } }): boolean {
  return isToolDisabled(tool.name) || (tool.batch !== undefined && isToolDisabled(tool.batch.rowTool));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        // The fixed form of the answer (overdue_by_customer, key_figures, bills_due): advertised here as on the
        // gateway, and every successful answer carries it as structuredContent, which the SDK checks against it.
        ...(tool.outputSchema ? { outputSchema: z.fromJSONSchema(tool.outputSchema as never) } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        let result: { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: true };
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          const data = await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input));
          // Billy data can echo the token, in values or in object keys: redacted as data before it is serialised (a
          // serialised token is escaped and no longer matches), as on the gateway.
          result = mcpToolResult(tool, redactDeep(redactDeep(data, client.redactor), client.redactor));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          result = { isError: true, content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }] };
        }
        // The same last checks as the gateway: an answer that no longer fits its fixed form after redaction (a value
        // shared a piece with the token), or a result that still holds a piece of the token, is withheld whole. A
        // withheld batch never reads as if nothing happened: its rows may have been carried out.
        if (result.structuredContent !== undefined && !fitsOutputForm(tool, result.structuredContent)) return withheldResult();
        if (!leaksSecret(result, client.redactor)) return result;
        return tool.batch ? withheldBatchResult() : withheldResult();
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * The audit's view of a call context. Nothing the host sends is kept in
 * clear: a request id may be any text (a name, a phone number, an address),
 * so the audit keeps its pseudonym, which still ties the lines of one call
 * together for the host that knows the key; without a request id the audit
 * makes one. The caller becomes a pseudonym the same way. Both are keyed
 * with the host's policy.pseudonymKey when given.
 */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  const key = currentInstancePolicy()?.pseudonymKey;
  const given = typeof value.requestId === 'string' && value.requestId.length > 0 ? value.requestId.slice(0, 1000) : undefined;
  const requestId = given === undefined ? newRequestId() : pseudonym(given, key);
  const caller = contextString(value.caller, 320);
  return {
    requestId,
    ...(caller === undefined ? {} : { caller: pseudonym(caller, key) }),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
  run?: (client: UpstreamClient, input: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  // A batch tool is off whenever its row tool is: it can do nothing the row tool may not.
  const ownPolicy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const policy = ownPolicy.allowed && tool.batch ? checkToolPolicy(tool.batch.rowTool, tool.annotations.readOnlyHint) : ownPolicy;
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  const refusal = inputPolicy.allowed ? tool.check?.(input) : undefined;
  if (!inputPolicy.allowed || refusal) {
    const reason = inputPolicy.allowed ? (refusal as string) : inputPolicy.reason;
    await writeAuditEvent({ requestId, tool: tool.name, caller, action: 'policy_denied', target, reason }, { redactor });
    throw new Error(reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    // `run` instead of the handler: the same call under the same policy and audit (the gateway's openFile).
    const result = run ? await run(handlerClient, input) : await tool.handler(handlerClient, input as never);
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

/** Why a call was rejected before it ran: a fixed code, never text from the caller. */
export type RejectionCode = 'unknown_tool' | 'invalid_input';

/**
 * Audit a call rejected before execution (unknown tool or invalid input).
 * The record holds only what we wrote: a known tool name (an unknown one is
 * recorded as `unknown` with a pseudonym of what was given), the argument
 * names that the tool's schema knows, the number of other arguments, and a
 * fixed code. A caller can put a name or a text anywhere, so nothing it
 * chose is logged in clear.
 */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  code: RejectionCode,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const tool = typeof toolName === 'string' ? findTool(toolName) : undefined;
  const known = new Set(tool ? Object.keys(tool.inputShape) : []);
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
  const fields = keys.filter(key => known.has(key)).sort();
  await writeAuditEvent({
    requestId,
    tool: tool ? tool.name : 'unknown',
    caller,
    action: 'rejected',
    target: {
      ...(tool ? {} : { toolPseudonym: pseudonym(String(toolName).slice(0, 200)) }),
      fields,
      otherFields: keys.length - fields.length,
    },
    reason: code,
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

function mcpToolResult(
  tool: ToolDefinition,
  data: unknown,
): { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: true } {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  // A batch says first what happened to its rows (src/batch.ts). It is an error only when every row certainly failed.
  const batch = asBatchOutcome(tool, data);
  if (batch) content.unshift({ type: 'text', text: batchSummary(batch) });
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (batch && batchChangedNothing(batch)) return { isError: true, content };
  // A tool with a fixed form gives its answer as data too; the text holds the same JSON for clients that read text.
  if (tool.outputSchema && data !== null && typeof data === 'object' && !Array.isArray(data)) {
    return { content, structuredContent: data as Record<string, unknown> };
  }
  return { content };
}
