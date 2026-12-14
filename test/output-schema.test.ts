// Answers in a fixed form (outputSchema): overdue_by_customer, key_figures and bills_due declare the form, and every
// answer they give fits it. Against answers shaped as Billy's API documentation shows them (https://www.billy.dk/api:
// the invoices, bills, contacts and organization resources, paging in meta.paging). Not from a live company; the names
// are made up.
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billyGatewayTools, billyToolCatalog, createBillyGateway, type GatewayJsonObject } from '../src/gateway.js';
import { billsDue, billsSpan, endOfWeek, invoicesNow, overdueByCustomer, todayInDenmark } from '../src/billy/summaries.js';
import { BASE } from './helpers.js';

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

function billy(options: { pageCount?: number | null; invoices?: unknown[] } = {}) {
  const calls: { path: string; query: URLSearchParams }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const path = url.pathname.slice(new URL(BASE).pathname.length);
    calls.push({ path, query: url.searchParams });
    if (path === '/organization') return Response.json({ organization: { id: 'o1', name: 'Eksempel ApS', baseCurrencyId: 'DKK' } });
    if (path === '/invoices') {
      const pageCount = options.pageCount === undefined ? 1 : options.pageCount;
      const paging = pageCount === null ? {} : { page: Number(url.searchParams.get('page')), pageCount, pageSize: 1000, total: 7 };
      return Response.json({ invoices: options.invoices ?? INVOICES, meta: { paging } });
    }
    if (path === '/bills') return Response.json({ bills: BILLS, meta: { paging: { page: 1, pageCount: 1, pageSize: 1000, total: 3 } } });
    const contact = /^\/contacts\/(.+)$/.exec(path)?.[1];
    if (contact && CONTACTS[contact]) return Response.json({ contact: CONTACTS[contact] });
    return Response.json({ errorMessage: 'not found' }, { status: 404 });
  });
  const gw = createBillyGateway({ accessToken: TOKEN, baseUrl: BASE, maxAttempts: 1, fetchImpl: fetchImpl as unknown as typeof fetch });
  return { gw, calls };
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
    expect(list.query.get('maxDueDate')).toBe('2026-12-13');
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
    expect(list.query.get('minDueDate')).toBe('2026-12-14');
    expect(list.query.get('maxDueDate')).toBe('2026-12-20');
  });

  it('bills_due refuses a span that is too long or backwards, before anything is sent', async () => {
    const { gw, calls } = billy();
    expect((await gw.callTool('bills_due', { fromDate: '2026-12-01', toDate: '2027-01-15' })).isError).toBe(true);
    expect((await gw.callTool('bills_due', { fromDate: '2026-12-10', toDate: '2026-12-01' })).isError).toBe(true);
    expect(calls).toHaveLength(0);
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
    expect(figures.invoicesNow).toEqual({ unpaidGross: 0, unpaidCount: 0, overdueGross: 0, overdueCount: 0 });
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
    expect(figures.invoicesNow.unpaidCount).toBe(1);
    const { result } = overdueByCustomer(noBalance, { today: '2026-12-14', baseCurrency: 'DKK', complete: true, limit: 10 });
    expect(result.complete).toBe(false);
    expect(result.totals.invoiceCount).toBe(1);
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
