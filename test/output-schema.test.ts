// Answers in a fixed form (outputSchema): overdue_by_customer, key_figures and bills_due declare the form, and every
// answer they give fits it. Against answers shaped as Billy's API documentation shows them (https://www.billy.dk/api:
// the invoices, bills, contacts and organization resources, paging in meta.paging). Not from a live company; the names
// are made up.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billyGatewayTools, billyToolCatalog, createBillyGateway, type GatewayJsonObject } from '../src/gateway.js';
import { billsDue, billsSpan, endOfWeek, invoicesNow, overdueByCustomer, todayInDenmark } from '../src/billy/summaries.js';
import { createServer } from '../src/server.js';
import { BASE, makeClient } from './helpers.js';

const TOKEN = 'tttt-gggg-wwww-vvvv-1';
const FORMED = ['overdue_by_customer', 'key_figures', 'bills_due'];
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('BILLY_')) delete process.env[name];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-14T10:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  process.env = { ...originalEnv };
});

function formOf(name: string): GatewayJsonObject {
  const schema = billyGatewayTools.find(tool => tool.name === name)?.outputSchema;
  if (!schema) throw new Error(`${name} has no outputSchema`);
  return schema;
}

/** Whether the data fits the tool's form: true, or the validator's message. */
function fits(name: string, data: unknown): true | string {
  const outcome = new AjvJsonSchemaValidator().getValidator(formOf(name) as never)(data);
  return outcome.valid ? true : String(outcome.errorMessage);
}

const invoice = (id: string, contactId: string, dueDate: string, balance: number, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'invoice',
  invoiceNo: id.replace('i', ''),
  state: 'approved',
  contactId,
  entryDate: '2026-08-01',
  dueDate,
  currencyId: 'DKK',
  amount: balance,
  tax: 0,
  balance,
  isPaid: false,
  ...extra,
});

const INVOICES = [
  invoice('i1', 'c1', '2026-12-01', 1000.5), // 13 days
  invoice('i2', 'c1', '2026-10-01', 250.25), // 74 days
  invoice('i3', 'c2', '2026-08-01', 5000), // 135 days
  invoice('i4', 'c3', '2026-12-20', 400), // not due yet
  invoice('i5', 'c3', '2026-11-30', 300, { currencyId: 'EUR' }), // other currency
  invoice('i6', 'c2', '2026-12-13', 120, { type: 'creditNote' }), // a credit note is not owed
  invoice('i7', 'c4', '2026-12-13', 0), // nothing left
];

const BILLS = [
  { id: 'b1', type: 'bill', state: 'approved', contactId: 's1', contactName: 'Papir & Co', dueDate: '2026-12-15', currencyId: 'DKK', amount: 800, balance: 800, isPaid: false },
  { id: 'b2', type: 'bill', state: 'approved', contactId: 's2', contactName: 'Strøm A/S', dueDate: '2026-12-15', currencyId: 'DKK', amount: 2000, balance: 1500, isPaid: false },
  { id: 'b3', type: 'bill', state: 'approved', contactId: 's1', contactName: 'Papir & Co', dueDate: '2026-12-19', currencyId: 'SEK', amount: 900, balance: 900, isPaid: false },
];

const CONTACTS: Record<string, { id: string; name: string; contactNo: string | null }> = {
  c1: { id: 'c1', name: 'Eksempel Byg ApS', contactNo: '101' },
  c2: { id: 'c2', name: 'Fiktiv Handel', contactNo: null },
  s1: { id: 's1', name: 'Papir & Co', contactNo: 'L-7' },
  s2: { id: 's2', name: 'Strøm A/S', contactNo: 'L-8' },
};

function billy(
  options: {
    pageCount?: number | null;
    invoices?: unknown[];
    baseCurrencyId?: string | null;
    bills?: unknown[];
    /** The whole answer to GET /invoices for a page, when the test needs a different one per page. */
    invoicePage?: (page: number) => unknown;
  } = {},
) {
  const calls: { path: string; query: URLSearchParams }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const path = url.pathname.slice(new URL(BASE).pathname.length);
    calls.push({ path, query: url.searchParams });
    if (path === '/organization') {
      const baseCurrencyId = options.baseCurrencyId === undefined ? 'DKK' : options.baseCurrencyId;
      return Response.json({ organization: { id: 'o1', name: 'Eksempel ApS', baseCurrencyId } });
    }
    if (path === '/invoices' && options.invoicePage) return Response.json(options.invoicePage(Number(url.searchParams.get('page'))));
    if (path === '/invoices') {
      const pageCount = options.pageCount === undefined ? 1 : options.pageCount;
      const invoices = options.invoices ?? INVOICES;
      const paging = pageCount === null ? {} : { page: Number(url.searchParams.get('page')), pageCount, pageSize: 1000, total: invoices.length };
      return Response.json({ invoices, meta: { paging } });
    }
    if (path === '/bills') return Response.json({ bills: options.bills ?? BILLS, meta: { paging: { page: 1, pageCount: 1, pageSize: 1000, total: 3 } } });
    const contact = /^\/contacts\/(.+)$/.exec(path)?.[1];
    if (contact && CONTACTS[contact]) return Response.json({ contact: CONTACTS[contact] });
    return Response.json({ errorMessage: 'not found' }, { status: 404 });
  });
  const gw = createBillyGateway({ accessToken: TOKEN, baseUrl: BASE, maxAttempts: 1, fetchImpl: fetchImpl as unknown as typeof fetch });
  return { gw, calls, fetchImpl };
}

describe('outputSchema', () => {
  it('is declared on the composed tools only, with an object root, in the catalog too', () => {
    for (const tool of billyGatewayTools) {
      if (FORMED.includes(tool.name)) {
        expect(tool.outputSchema?.type, tool.name).toBe('object');
        expect(tool.riskLevel).toBe('read');
        expect(billyToolCatalog.find(entry => entry.name === tool.name)?.outputSchema).toEqual(tool.outputSchema);
      } else {
        expect(tool.outputSchema, tool.name).toBeUndefined();
      }
    }
  });

  it('overdue_by_customer: who owes us, per customer and by age, with numbers and names', async () => {
    const { gw, calls } = billy();
    const result = await gw.callTool('overdue_by_customer', {});
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(fits('overdue_by_customer', data)).toBe(true);
    expect(data).toEqual({
      currency: 'DKK',
      asOf: '2026-12-14',
      complete: true,
      notInBaseCurrency: 1,
      totals: { overdueRemainder: 6250.75, invoiceCount: 3, customerCount: 2 },
      byAge: [
        { fromDays: 1, toDays: 30, overdueRemainder: 1000.5, invoiceCount: 1 },
        { fromDays: 31, toDays: 60, overdueRemainder: 0, invoiceCount: 0 },
        { fromDays: 61, toDays: 90, overdueRemainder: 250.25, invoiceCount: 1 },
        { fromDays: 91, toDays: null, overdueRemainder: 5000, invoiceCount: 1 },
      ],
      ageUnknown: { overdueRemainder: 0, invoiceCount: 0 },
      customers: [
        { customerNumber: null, name: 'Fiktiv Handel', overdueRemainder: 5000, invoiceCount: 1, oldestDueDate: '2026-08-01', daysOverdue: 135 },
        { customerNumber: '101', name: 'Eksempel Byg ApS', overdueRemainder: 1250.75, invoiceCount: 2, oldestDueDate: '2026-10-01', daysOverdue: 74 },
      ],
    });
    const list = calls.find(call => call.path === '/invoices')!;
    expect(list.query.get('state')).toBe('approved');
    expect(list.query.get('isPaid')).toBe('false');
    // Every open invoice is read and filtered here: a date filter at Billy would hide one without a due date.
    expect(list.query.get('maxDueDate')).toBeNull();
    expect(list.query.get('minDueDate')).toBeNull();
    expect(list.query.get('pageSize')).toBe('1000');
  });

  it('overdue_by_customer: limit caps the list, not the totals', async () => {
    const { gw, calls } = billy();
    const data = (await gw.callTool('overdue_by_customer', { limit: 1 })).structuredContent as Record<string, unknown>;
    expect(fits('overdue_by_customer', data)).toBe(true);
    expect((data.customers as unknown[]).length).toBe(1);
    expect((data.totals as Record<string, unknown>).customerCount).toBe(2);
    // Only the listed customer is looked up.
    expect(calls.filter(call => call.path.startsWith('/contacts/')).map(call => call.path)).toEqual(['/contacts/c2']);
  });

  it('reads on past a full page when Billy gives no page count, and stops on a short one', async () => {
    const { gw, calls } = billy({ pageCount: null });
    const result = await gw.callTool('key_figures', {});
    const data = result.structuredContent as { complete: boolean };
    expect(data.complete).toBe(true);
    expect(calls.filter(call => call.path === '/invoices')).toHaveLength(1);
    const full = Array.from({ length: 1000 }, (_, i) => invoice(`f${i}`, 'c1', '2026-12-01', 1));
    const more = billy({ pageCount: null, invoices: full });
    const figures = (await more.gw.callTool('key_figures', {})).structuredContent as { complete: boolean };
    expect(figures.complete).toBe(false);
    expect(more.calls.filter(call => call.path === '/invoices')).toHaveLength(20);
  });

  it('says complete: false when the pages run out before the list does', async () => {
    const { gw, calls } = billy({ pageCount: 99 });
    const data = (await gw.callTool('key_figures', {})).structuredContent as Record<string, unknown>;
    expect(fits('key_figures', data)).toBe(true);
    expect(data.complete).toBe(false);
    expect(calls.filter(call => call.path === '/invoices')).toHaveLength(20);
  });

  it('key_figures: the unpaid and overdue invoices now, including VAT', async () => {
    const { gw } = billy();
    const data = (await gw.callTool('key_figures', {})).structuredContent;
    expect(fits('key_figures', data)).toBe(true);
    expect(data).toEqual({
      currency: 'DKK',
      asOf: '2026-12-14',
      complete: true,
      notInBaseCurrency: 1,
      invoicesNow: { unpaidGross: 6650.75, unpaidCount: 4, overdueGross: 6250.75, overdueCount: 3 },
    });
  });

  it('bills_due: per day this week, the largest with the supplier', async () => {
    const { gw, calls } = billy();
    const result = await gw.callTool('bills_due', {});
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(fits('bills_due', data)).toBe(true);
    expect(data.fromDate).toBe('2026-12-14');
    expect(data.toDate).toBe('2026-12-20');
    expect(data.totals).toEqual({ remainder: 2300, billCount: 2, supplierCount: 2 });
    expect(data.notInBaseCurrency).toBe(1);
    expect((data.byDay as unknown[]).length).toBe(7);
    expect((data.byDay as unknown[])[1]).toEqual({ date: '2026-12-15', remainder: 2300, billCount: 2 });
    expect(data.bills).toEqual([
      { supplierNumber: 'L-8', name: 'Strøm A/S', remainder: 1500, dueDate: '2026-12-15' },
      { supplierNumber: 'L-7', name: 'Papir & Co', remainder: 800, dueDate: '2026-12-15' },
    ]);
    const list = calls.find(call => call.path === '/bills')!;
    expect(list.query.get('minDueDate')).toBeNull();
    expect(list.query.get('maxDueDate')).toBeNull();
  });

  it('bills_due refuses a span that is too long or backwards, before anything is sent', async () => {
    const { gw, calls } = billy();
    expect((await gw.callTool('bills_due', { fromDate: '2026-12-01', toDate: '2027-01-15' })).isError).toBe(true);
    expect((await gw.callTool('bills_due', { fromDate: '2026-12-10', toDate: '2026-12-01' })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('advertises the form and answers with structuredContent on the MCP server too', async () => {
    const { fetchImpl } = billy();
    const server = createServer({ client: makeClient(fetchImpl) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    const { tools } = await mcp.listTools();
    const formed = FORMED.map(name => `billy_${name}`);
    expect(tools.filter(tool => tool.outputSchema).map(tool => tool.name).sort()).toEqual([...formed].sort());
    for (const name of FORMED) {
      const listed = tools.find(tool => tool.name === `billy_${name}`)!;
      expect(listed.outputSchema?.required, name).toEqual(formOf(name).required);
      const result = await mcp.callTool({ name: `billy_${name}`, arguments: {} });
      expect(result.isError, name).toBeFalsy();
      expect(fits(name, result.structuredContent), name).toBe(true);
      const text = (result.content as { type: string; text: string }[])[0]!.text;
      expect(JSON.parse(text), name).toEqual(result.structuredContent);
    }
    const figures = await mcp.callTool({ name: 'billy_key_figures', arguments: {} });
    expect((figures.structuredContent as { invoicesNow: { unpaidGross: number } }).invoicesNow.unpaidGross).toBe(6650.75);
    // A refusal is an error without data, also on a tool with a fixed form.
    const refused = await mcp.callTool({ name: 'billy_bills_due', arguments: { fromDate: '2026-12-10', toDate: '2026-12-01' } });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
    await mcp.close();
  });

  it('without the base currency: key_figures says null, never 0, and the other two refuse', async () => {
    const { gw } = billy({ baseCurrencyId: null });
    const figures = (await gw.callTool('key_figures', {})).structuredContent as Record<string, unknown>;
    expect(fits('key_figures', figures)).toBe(true);
    expect(figures.complete).toBe(false);
    expect(figures.invoicesNow).toEqual({ unpaidGross: null, unpaidCount: null, overdueGross: null, overdueCount: null });
    expect((await gw.callTool('overdue_by_customer', {})).isError).toBe(true);
    expect((await gw.callTool('bills_due', {})).isError).toBe(true);
    // With nothing open there is nothing to sum, and 0 is true.
    const empty = billy({ baseCurrencyId: null, invoices: [] });
    const none = (await empty.gw.callTool('overdue_by_customer', {})).structuredContent as Record<string, unknown>;
    expect(none.complete).toBe(true);
    expect(none.totals).toEqual({ overdueRemainder: 0, invoiceCount: 0, customerCount: 0 });
  });

  it('a document without a due date makes the answer incomplete, also through the gateway', async () => {
    const undated = billy({ invoices: [...INVOICES, invoice('u1', 'c1', '2026-12-01', 100, { dueDate: null })] });
    const overdue = (await undated.gw.callTool('overdue_by_customer', {})).structuredContent as Record<string, unknown>;
    expect(overdue.complete).toBe(false);
    expect((overdue.totals as Record<string, unknown>).overdueRemainder).toBe(6250.75);
    const bills = billy({ bills: [...BILLS, { ...BILLS[0], id: 'b9', dueDate: null }] });
    const due = (await bills.gw.callTool('bills_due', {})).structuredContent as Record<string, unknown>;
    expect(fits('bills_due', due)).toBe(true);
    expect(due.complete).toBe(false);
  });

  it('an empty page before the page count ends, or an answer for another page, is not complete', async () => {
    const rows = [invoice('i1', 'c1', '2026-12-01', 100)];
    const gap = billy({
      invoicePage: page => ({ invoices: page === 1 ? rows : [], meta: { paging: { page, pageCount: 3, pageSize: 1000, total: 2 } } }),
    });
    const figures = (await gap.gw.callTool('key_figures', {})).structuredContent as Record<string, unknown>;
    expect(figures.complete).toBe(false);
    const other = billy({ invoicePage: () => ({ invoices: rows, meta: { paging: { page: 2, pageCount: 2, pageSize: 1000, total: 2 } } }) });
    expect(((await other.gw.callTool('key_figures', {})).structuredContent as Record<string, unknown>).complete).toBe(false);
    // Without a page count, the page size and total Billy gives decide: two of three read is not complete.
    const short = billy({ invoicePage: () => ({ invoices: [invoice('i1', 'c1', '2026-12-01', 100), invoice('i2', 'c1', '2026-12-01', 100)], meta: { paging: { page: 1, pageSize: 2, total: 3 } } }) });
    expect(((await short.gw.callTool('key_figures', {})).structuredContent as Record<string, unknown>).complete).toBe(false);
    const sized = billy({
      invoicePage: page => ({ invoices: page === 1 ? [invoice('i1', 'c1', '2026-12-01', 100), invoice('i2', 'c1', '2026-12-01', 100)] : [invoice('i3', 'c1', '2026-12-01', 100)], meta: { paging: { page, pageSize: 2, total: 3 } } }),
    });
    // Read over two pages: every one is counted, but the list may have changed between them, so it is not complete.
    const all = (await sized.gw.callTool('key_figures', {})).structuredContent as { complete: boolean; invoicesNow: { unpaidCount: number } };
    expect(all.complete).toBe(false);
    expect(all.invoicesNow.unpaidCount).toBe(3);
    // A document put in front while the list is read: the one pushed onto page 2 is counted once, and it is not complete.
    const moved = billy({
      invoicePage: page => ({
        invoices: page === 1 ? [invoice('a', 'c1', '2026-12-01', 100), invoice('b', 'c1', '2026-12-01', 100)] : [invoice('b', 'c1', '2026-12-01', 100), invoice('c', 'c1', '2026-12-01', 100)],
        meta: { paging: { page, pageSize: 2, total: page === 1 ? 3 : 4 } },
      }),
    });
    const shifted = (await moved.gw.callTool('key_figures', {})).structuredContent as { complete: boolean; invoicesNow: { unpaidCount: number } };
    expect(shifted.complete).toBe(false);
    expect(shifted.invoicesNow.unpaidCount).toBe(3);
    const done = billy({ invoicePage: page => ({ invoices: page === 1 ? rows : [], meta: { paging: { page, pageCount: 1, pageSize: 1000, total: 1 } } }) });
    expect(((await done.gw.callTool('key_figures', {})).structuredContent as Record<string, unknown>).complete).toBe(true);
  });

  it('withholds an answer that no longer fits its form after redaction, on the gateway and the MCP server', async () => {
    // A made-up key that shares six digits with an amount: the amount is redacted to a text and cannot be the form.
    const key = 'kkkk-123456-zzzz';
    const rows = [invoice('i1', 'c1', '2026-12-01', 123456)];
    const { fetchImpl } = billy({ invoices: rows });
    const gw = createBillyGateway({ accessToken: key, baseUrl: BASE, maxAttempts: 1, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('key_figures', {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const server = createServer({ client: makeClient(fetchImpl, key) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    const answer = await mcp.callTool({ name: 'billy_key_figures', arguments: {} });
    expect(answer.isError).toBe(true);
    expect(answer.structuredContent).toBeUndefined();
    await mcp.close();
  });

  it('fits the form when there is nothing at all', async () => {
    const { gw } = billy({ invoices: [] });
    for (const name of ['overdue_by_customer', 'key_figures']) {
      const data = (await gw.callTool(name, {})).structuredContent;
      expect(fits(name, data), name).toBe(true);
    }
  });
});

describe('summaries (pure)', () => {
  it('rounds once per invoice, so the sums add up', () => {
    const many = Array.from({ length: 3 }, (_, i) => invoice(`i${i}`, 'c1', '2026-12-01', 0.105));
    const { result } = overdueByCustomer(many, { today: '2026-12-14', baseCurrency: 'DKK', complete: true, limit: 10 });
    expect(result.totals.overdueRemainder).toBe(0.33);
    expect(result.customers[0]!.overdueRemainder).toBe(0.33);
  });

  it('leaves out every document when the base currency is unknown, and counts them', () => {
    const figures = invoicesNow(INVOICES, { today: '2026-12-14', baseCurrency: null, complete: true });
    expect(figures.invoicesNow).toEqual({ unpaidGross: null, unpaidCount: null, overdueGross: null, overdueCount: null });
    expect(figures.notInBaseCurrency).toBe(5);
  });

  it('says complete: false when the base currency is unknown and something was left out', () => {
    expect(invoicesNow(INVOICES, { today: '2026-12-14', baseCurrency: null, complete: true }).complete).toBe(false);
    expect(invoicesNow([], { today: '2026-12-14', baseCurrency: null, complete: true }).complete).toBe(true);
  });

  it('never reads a missing balance as nothing owed: complete is false', () => {
    const noBalance = [invoice('n1', 'c1', '2026-12-01', 100, { balance: null }), invoice('n2', 'c2', '2026-12-01', 50)];
    const figures = invoicesNow(noBalance, { today: '2026-12-14', baseCurrency: 'DKK', complete: true });
    expect(figures.complete).toBe(false);
    expect(figures.invoicesNow).toEqual({ unpaidGross: null, unpaidCount: null, overdueGross: null, overdueCount: null });
    // Not yet due and without a balance: what is overdue is still known.
    const later = [invoice('n3', 'c1', '2026-12-20', 100, { balance: null }), invoice('n2', 'c2', '2026-12-01', 50)];
    expect(invoicesNow(later, { today: '2026-12-14', baseCurrency: 'DKK', complete: true }).invoicesNow).toEqual({
      unpaidGross: null,
      unpaidCount: null,
      overdueGross: 50,
      overdueCount: 1,
    });
    const { result } = overdueByCustomer(noBalance, { today: '2026-12-14', baseCurrency: 'DKK', complete: true, limit: 10 });
    expect(result.complete).toBe(false);
    expect(result.totals.invoiceCount).toBe(1);
  });

  it('counts a document in another currency in notInBaseCurrency, also without a balance', () => {
    const eur = [invoice('e1', 'c1', '2026-12-01', 100, { balance: null, currencyId: 'EUR' })];
    expect(invoicesNow(eur, { today: '2026-12-14', baseCurrency: 'DKK', complete: true }).notInBaseCurrency).toBe(1);
    expect(overdueByCustomer(eur, { today: '2026-12-14', baseCurrency: 'DKK', complete: true, limit: 10 }).result.notInBaseCurrency).toBe(1);
  });

  it('a document without a currency is not known, never left out as foreign', () => {
    for (const currencyId of [null, undefined, '']) {
      const unknown = [invoice('x1', 'c1', '2026-12-01', 100, { currencyId }), invoice('x2', 'c2', '2026-12-01', 50)];
      const figures = invoicesNow(unknown, { today: '2026-12-14', baseCurrency: 'DKK', complete: true });
      expect(figures.complete, String(currencyId)).toBe(false);
      expect(figures.notInBaseCurrency).toBe(0);
      expect(figures.invoicesNow).toEqual({ unpaidGross: null, unpaidCount: null, overdueGross: null, overdueCount: null });
      const { result } = overdueByCustomer(unknown, { today: '2026-12-14', baseCurrency: 'DKK', complete: true, limit: 10 });
      expect(result.complete).toBe(false);
      expect(result.notInBaseCurrency).toBe(0);
      const bill = [{ ...BILLS[0], currencyId }];
      const due = billsDue(bill, { today: '2026-12-14', fromDate: '2026-12-14', toDate: '2026-12-20', baseCurrency: 'DKK', complete: true, limit: 10 });
      expect(due.result.complete).toBe(false);
    }
  });

  it('a document without a state is not known, never left out as nothing owed', () => {
    for (const state of [null, undefined, '']) {
      const rows = [invoice('s1', 'c1', '2026-12-01', 100, { state }), invoice('s2', 'c2', '2026-12-01', 50)];
      const figures = invoicesNow(rows, { today: '2026-12-14', baseCurrency: 'DKK', complete: true });
      expect(figures.complete, String(state)).toBe(false);
      expect(figures.invoicesNow.unpaidGross).toBeNull();
      expect(overdueByCustomer(rows, { today: '2026-12-14', baseCurrency: 'DKK', complete: true, limit: 10 }).result.complete).toBe(false);
      const bill = [{ ...BILLS[0], state }];
      expect(billsDue(bill, { today: '2026-12-14', fromDate: '2026-12-14', toDate: '2026-12-20', baseCurrency: 'DKK', complete: true, limit: 10 }).result.complete).toBe(false);
    }
  });

  it('never takes documents without a contact to be the same customer or supplier', () => {
    const loose = [invoice('l1', '', '2026-12-01', 100, { contactId: null }), invoice('l2', '', '2026-12-02', 50, { contactId: null })];
    const { result } = overdueByCustomer(loose, { today: '2026-12-14', baseCurrency: 'DKK', complete: true, limit: 10 });
    expect(result.totals.customerCount).toBe(2);
    expect(result.customers).toHaveLength(2);
    expect(result.complete).toBe(false);
    const bills = [
      { ...BILLS[0], contactId: null },
      { ...BILLS[1], contactId: null },
    ];
    const due = billsDue(bills, { today: '2026-12-14', fromDate: '2026-12-14', toDate: '2026-12-20', baseCurrency: 'DKK', complete: true, limit: 10 });
    expect(due.result.totals.supplierCount).toBe(2);
    expect(due.result.complete).toBe(false);
  });

  it('says complete: false when an open document has no due date', () => {
    const undated = [invoice('u1', 'c1', '2026-12-01', 100, { dueDate: null })];
    const figures = invoicesNow(undated, { today: '2026-12-14', baseCurrency: 'DKK', complete: true });
    expect(figures.complete).toBe(false);
    expect(figures.invoicesNow).toEqual({ unpaidGross: 100, unpaidCount: 1, overdueGross: null, overdueCount: null });
    expect(overdueByCustomer(undated, { today: '2026-12-14', baseCurrency: 'DKK', complete: true, limit: 10 }).result.complete).toBe(false);
    const bill = [{ ...BILLS[0], dueDate: null }];
    const due = billsDue(bill, { today: '2026-12-14', fromDate: '2026-12-14', toDate: '2026-12-20', baseCurrency: 'DKK', complete: true, limit: 10 });
    expect(due.result.complete).toBe(false);
  });

  it('does not count a draft, a voided or a paid invoice', () => {
    const others = [
      invoice('d1', 'c1', '2026-12-01', 100, { state: 'draft' }),
      invoice('v1', 'c1', '2026-12-01', 100, { state: 'voided' }),
      invoice('p1', 'c1', '2026-12-01', 100, { isPaid: true }),
    ];
    expect(invoicesNow(others, { today: '2026-12-14', baseCurrency: 'DKK', complete: true }).invoicesNow.unpaidCount).toBe(0);
  });

  it('bills_due: the week ends on Sunday, at most 31 days', () => {
    expect(endOfWeek('2026-12-14')).toBe('2026-12-20');
    expect(endOfWeek('2026-12-20')).toBe('2026-12-20');
    expect(billsSpan({ fromDate: '2026-12-01', toDate: '2026-12-31' }, '2026-12-14')).toEqual({ fromDate: '2026-12-01', toDate: '2026-12-31' });
    expect(typeof billsSpan({ fromDate: '2026-12-01', toDate: '2027-01-01' }, '2026-12-14')).toBe('string');
    const { result } = billsDue(BILLS, { today: '2026-12-14', fromDate: '2026-12-16', toDate: '2026-12-16', baseCurrency: 'DKK', complete: true, limit: 10 });
    expect(result.byDay).toEqual([{ date: '2026-12-16', remainder: 0, billCount: 0 }]);
  });

  it('today is the date in Denmark', () => {
    expect(todayInDenmark(new Date('2026-12-14T23:30:00Z'))).toBe('2026-12-15');
  });
});
