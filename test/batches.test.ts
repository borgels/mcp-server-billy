// Changes in batch (#25): many rows of one everyday write tool in one call, each row run as that tool. Against answers
// shaped as Billy's API documentation shows them; no Billy account was used.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  billyGatewayTools,
  billyToolCatalog,
  createBillyGateway,
  MAX_BATCH_ITEMS,
  resolveBillyBatchChange,
  type GatewayBatchOutcome,
} from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { BASE, makeClient, texts } from './helpers.js';

const TOKEN = 'tttt-gggg-wwww-vvvv-1';
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('BILLY_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Call = { method: string; path: string; body: unknown };
type Answer = { status?: number; body: unknown };

/** A Billy stand-in: `route` answers each request (status 200 unless given). */
function billy(route: (call: Call) => Answer) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname.slice(new URL(BASE).pathname.length),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const answer = route(call);
    return Response.json(answer.body, { status: answer.status ?? 200 });
  });
  return { fetchImpl, calls };
}

function gatewayFor(route: (call: Call) => Answer) {
  const { fetchImpl, calls } = billy(route);
  const gw = createBillyGateway({
    accessToken: TOKEN,
    baseUrl: BASE,
    maxAttempts: 1,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    policy: { enableWrites: true },
  });
  return { gw, calls };
}

const outcome = (result: { structuredContent?: unknown }) => result.structuredContent as unknown as GatewayBatchOutcome;
const writes = (calls: Call[]) => calls.filter(call => call.method !== 'GET');

/** Draft invoices i1..: i-approved is approved; PUT answers by id (i-500: HTTP 500, i-422: HTTP 422). */
function invoices(call: Call): Answer {
  const id = decodeURIComponent(call.path.split('/')[2] ?? '');
  if (call.method === 'GET') {
    return { body: { invoice: { id, type: 'invoice', state: id === 'i-approved' ? 'approved' : 'draft' } } };
  }
  if (id === 'i-500') return { status: 500, body: { errorMessage: 'server error' } };
  if (id === 'i-422') return { status: 422, body: { errorMessage: 'validation' } };
  return { body: { invoices: [{ id, state: 'approved' }] } };
}

describe('batch tools in the catalog', () => {
  const BATCHES: Record<string, string> = {
    register_payments: 'register_payment',
    approve_invoices: 'approve_invoice',
    send_invoices: 'send_invoice',
    approve_bills: 'approve_bill',
    create_daybook_transactions: 'create_daybook_transaction',
    update_products: 'update_product',
    create_contacts: 'create_contact',
    update_contacts: 'update_contact',
  };

  it('marks each batch tool with its row tool, a limit equal to its schema, and the row tool’s log fields', () => {
    const batchNames = billyToolCatalog.filter(entry => entry.batch).map(entry => entry.name);
    expect(batchNames).toEqual(Object.keys(BATCHES));
    for (const [name, rowTool] of Object.entries(BATCHES)) {
      const entry = billyToolCatalog.find(e => e.name === name)!;
      const row = billyToolCatalog.find(e => e.name === rowTool)!;
      const items = (entry.inputSchema.properties as Record<string, { maxItems?: number; minItems?: number }>).items!;
      expect(entry.batch).toEqual({ itemsField: 'items', maxItems: MAX_BATCH_ITEMS, rowTool, itemLogFields: row.change!.logFields });
      expect([items.minItems, items.maxItems]).toEqual([1, entry.batch!.maxItems]);
      // The same classification as the row tool: risk level, off by default, confirmation, record and action.
      expect([entry.riskLevel, entry.enabledByDefault, entry.requiresConfirmation]).toEqual([row.riskLevel, row.enabledByDefault, row.requiresConfirmation]);
      expect(entry.change).toMatchObject({ action: row.change!.action, record: row.change!.record, movesMoney: false });
      expect(entry.change!.logFields).toEqual([{ name: 'items', type: 'count' }]);
      expect(entry.upstream).toEqual(row.upstream);
      expect(billyGatewayTools.find(tool => tool.name === name)!.batch).toEqual(entry.batch);
    }
  });

  it('logs only ids, amounts, dates, currency codes, counts, flags, kinds and pseudonyms per row', () => {
    for (const entry of billyToolCatalog.filter(e => e.batch)) {
      for (const field of entry.batch!.itemLogFields) {
        expect(['recordId', 'amount', 'currency', 'date', 'count', 'flag', 'kind', 'pseudonym']).toContain(field.type);
        expect(['name', 'street', 'phone', 'emailSubject', 'emailBody', 'description', 'contactMessage', 'registrationNo']).not.toContain(field.name);
      }
    }
  });

  it('resolves every row as its row tool would, with company-chosen numbers only as pseudonyms', () => {
    const resolved = resolveBillyBatchChange('create_daybook_transactions', {
      items: [
        { daybookId: 'd1', entryDate: '2026-11-30', voucherNo: 'V-77', description: 'Rent', lines: [{ accountId: 'a1', amount: 100, side: 'debit' }] },
        { entryDate: '2026-12-01', lines: [{ accountId: 'a2', amount: 50, side: 'credit' }, { accountId: 'a3', amount: 50, side: 'debit' }] },
      ],
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.rowTool).toBe('create_daybook_transaction');
    expect(resolved.change.values).toEqual({ items: 2 });
    expect(resolved.rows.map(row => row.values)).toEqual([
      { daybookId: 'd1', entryDate: '2026-11-30', voucherNo: expect.stringMatching(/^sha256:[0-9a-f]{16}$/), lines: 1 },
      { entryDate: '2026-12-01', lines: 2 },
    ]);
    expect(JSON.stringify(resolved)).not.toContain('Rent');
    expect(JSON.stringify(resolved)).not.toContain('V-77');
  });

  it('refuses to resolve a batch the call would refuse', () => {
    expect(resolveBillyBatchChange('approve_invoice', { invoiceId: 'i1' })).toEqual({ ok: false, reason: 'Not a Billy batch tool.' });
    expect(resolveBillyBatchChange('approve_invoices', { items: [] }).ok).toBe(false);
    expect(resolveBillyBatchChange('approve_invoices', { items: [{ invoiceId: 'i1' }, { invoiceId: 'i1' }] }).ok).toBe(false);
  });
});

describe('checks before anything is sent', () => {
  it('refuses the whole call, naming the row, when one row fails the row tool’s own check', async () => {
    const { gw, calls } = gatewayFor(() => ({ body: {} }));
    const result = await gw.callTool('register_payments', {
      items: [
        { invoiceId: 'i1', cashAccountId: 'a1', amount: 100, entryDate: '2026-12-01' },
        { invoiceId: 'i2', billId: 'b2', cashAccountId: 'a1', amount: 50, entryDate: '2026-12-01' },
      ],
    });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('Nothing was sent');
    expect(texts(result).join(' ')).toContain('items[1]: Give exactly one of invoiceId and billId.');
    expect(calls).toHaveLength(0);
  });

  it('refuses two rows on the same record', async () => {
    const { gw, calls } = gatewayFor(invoices);
    const result = await gw.callTool('approve_invoices', { items: [{ invoiceId: 'i1' }, { invoiceId: 'i2' }, { invoiceId: 'i1' }] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('items[2]: the same invoiceId as items[0]');
    expect(calls).toHaveLength(0);
  });

  it('refuses a row the schema refuses, and more rows than the limit', async () => {
    const { gw, calls } = gatewayFor(() => ({ body: {} }));
    const bad = await gw.callTool('update_products', { items: [{ productId: 'p1', prices: [{ currencyId: 'DKK', unitPrice: 10 }] }, { productId: 'p2', extra: 1 }] });
    expect(bad.isError).toBe(true);
    const tooMany = await gw.callTool('approve_bills', { items: Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => ({ billId: `b${i}` })) });
    expect(tooMany.isError).toBe(true);
    const none = await gw.callTool('approve_bills', { items: [] });
    expect(none.isError).toBe(true);
    // A row with nothing to change is refused by update_product's own check.
    const empty = await gw.callTool('update_products', { items: [{ productId: 'p1' }] });
    expect(texts(empty).join(' ')).toContain('items[0]: Nothing to change');
    expect(calls).toHaveLength(0);
  });

  it('is off whenever its row tool is turned off, by the host or by BILLY_DISABLED_TOOLS', async () => {
    const { fetchImpl, calls } = billy(invoices);
    const gw = createBillyGateway({
      accessToken: TOKEN,
      baseUrl: BASE,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      policy: { enableWrites: true, disabledTools: ['approve_invoice'] },
    });
    expect(gw.tools.map(tool => tool.name)).not.toContain('approve_invoices');
    expect(gw.tools.map(tool => tool.name)).toContain('approve_bills');
    const result = await gw.callTool('approve_invoices', { items: [{ invoiceId: 'i1' }] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('disabled');
    expect(calls).toHaveLength(0);

    process.env.BILLY_ENABLE_WRITES = 'true';
    process.env.BILLY_DISABLED_TOOLS = 'billy_update_product';
    const server = createServer({ client: makeClient(fetchImpl) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name)).not.toContain('billy_update_products');
    expect(tools.map(tool => tool.name)).toContain('billy_update_contacts');
  });

  it('is off, like its row tool, until writes are enabled', async () => {
    const { fetchImpl, calls } = billy(invoices);
    const gw = createBillyGateway({ accessToken: TOKEN, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch, policy: {} });
    const result = await gw.callTool('approve_invoices', { items: [{ invoiceId: 'i1' }] });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('one outcome per row', () => {
  it('ok, failed (refused before the write, or the write refused) and unknown (the write may have happened)', async () => {
    const { gw, calls } = gatewayFor(invoices);
    const result = await gw.callTool('approve_invoices', {
      items: [{ invoiceId: 'i1' }, { invoiceId: 'i-approved' }, { invoiceId: 'i-500' }, { invoiceId: 'i-422' }, { invoiceId: 'i5' }],
    });
    expect(result.isError).toBeUndefined();
    const out = outcome(result);
    expect([out.total, out.ok, out.failed, out.unknown]).toEqual([5, 2, 2, 1]);
    expect(out.items.map(item => item.status)).toEqual(['ok', 'failed', 'unknown', 'failed', 'ok']);
    expect(out.items[0]!.result).toMatchObject({ id: 'i1', state: 'approved' });
    expect(out.items[1]!.reason).toContain('only a draft invoice can be approved');
    expect(out.items[2]!).toMatchObject({ httpStatus: 500 });
    expect(out.items[3]!).toMatchObject({ httpStatus: 422 });
    // The approved invoice was read but never written; every other row made its one PUT.
    expect(writes(calls).map(call => call.path).sort()).toEqual(['/invoices/i-422', '/invoices/i-500', '/invoices/i1', '/invoices/i5']);
    expect(writes(calls).every(call => JSON.stringify(call.body) === JSON.stringify({ invoice: { state: 'approved' } }))).toBe(true);
    const text = texts(result)[0]!;
    expect(text).toContain('2 of 5 rows were carried out.');
    expect(text).toContain('may have been carried out');
    expect(text).not.toContain('changed nothing');
  });

  it('a row whose read before the write fails was not sent: failed', async () => {
    const { gw, calls } = gatewayFor(call => (call.path === '/bills/b-missing' ? { status: 404, body: {} } : { body: { bill: { id: 'b1', state: 'draft' }, bills: [{ id: 'b1' }] } }));
    const result = await gw.callTool('approve_bills', { items: [{ billId: 'b1' }, { billId: 'b-missing' }] });
    const out = outcome(result);
    expect(out.items.map(item => item.status)).toEqual(['ok', 'failed']);
    expect(writes(calls).map(call => call.path)).toEqual(['/bills/b1']);
  });

  it('an answer without the record after the write leaves the row unknown', async () => {
    const { gw } = gatewayFor(call => (call.method === 'GET' ? { body: { invoice: { id: 'i1', state: 'draft' } } } : { body: { invoices: [] } }));
    const result = await gw.callTool('approve_invoices', { items: [{ invoiceId: 'i1' }] });
    expect(outcome(result).items[0]!.status).toBe('unknown');
    expect(result.isError).toBeUndefined();
  });

  it('a batch in which every row certainly failed is an error that says nothing changed, with the outcome per row', async () => {
    const { gw, calls } = gatewayFor(invoices);
    const result = await gw.callTool('approve_invoices', { items: [{ invoiceId: 'i-approved' }, { invoiceId: 'i-422' }] });
    expect(result.isError).toBe(true);
    expect(outcome(result).items.map(item => item.status)).toEqual(['failed', 'failed']);
    expect(texts(result)[0]).toContain('this call changed nothing');
    expect(writes(calls)).toHaveLength(1);
  });

  it('stops sending after a 401, 403 or 429, also on a read before the write', async () => {
    const { gw, calls } = gatewayFor(() => ({ status: 401, body: {} }));
    const items = Array.from({ length: 8 }, (_, i) => ({ billId: `b${i}` }));
    const result = await gw.callTool('approve_bills', { items });
    const out = outcome(result);
    expect(out.failed).toBe(8);
    // At most the first few (one per worker) were sent; the rest say why they were not.
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(out.items.filter(item => item.reason?.startsWith('Not sent: an earlier row was refused with HTTP 401')).length).toBeGreaterThanOrEqual(4);
    expect(writes(calls)).toHaveLength(0);
  });

  it('registers many payments, each read and checked as register_payment does', async () => {
    const { gw, calls } = gatewayFor(call => {
      if (call.path === '/organization') return { body: { organization: { id: 'org1' } } };
      if (call.path.startsWith('/invoices/')) {
        const id = call.path.split('/')[2]!;
        return { body: { invoice: { id, organizationId: 'org1', type: 'invoice', state: 'approved', isPaid: false, balance: id === 'i-small' ? 10 : 500, currencyId: 'DKK' } } };
      }
      if (call.path.startsWith('/accounts/')) return { body: { account: { id: 'cash1', isPaymentEnabled: true, currencyId: 'DKK' } } };
      if (call.path === '/bankPayments') return { body: { bankPayments: [{ id: `bp-${(call.body as { bankPayment: { associations: Array<{ subjectReference: string }> } }).bankPayment.associations[0]!.subjectReference}` }] } };
      return { status: 404, body: {} };
    });
    const result = await gw.callTool('register_payments', {
      items: [
        { invoiceId: 'i1', cashAccountId: 'cash1', amount: 500, entryDate: '2026-12-01' },
        { invoiceId: 'i-small', cashAccountId: 'cash1', amount: 100, entryDate: '2026-12-01' },
      ],
    });
    const out = outcome(result);
    expect(out.items.map(item => item.status)).toEqual(['ok', 'failed']);
    expect(out.items[1]!.reason).toContain('more than the invoice');
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]!.body).toMatchObject({ bankPayment: { cashAmount: 500, cashSide: 'debit', cashAccountId: 'cash1', associations: [{ subjectReference: 'invoice:i1' }] } });
  });

  it('audits the call once, with the number of rows and the counts per outcome', async () => {
    const records: Array<Readonly<Record<string, unknown>>> = [];
    const { fetchImpl } = billy(invoices);
    const gw = createBillyGateway({
      accessToken: TOKEN,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      policy: { enableWrites: true, audit: record => void records.push(record) },
    });
    await gw.callTool('approve_invoices', { items: [{ invoiceId: 'i1' }, { invoiceId: 'i-approved' }] });
    expect(records.map(record => record.action)).toEqual(['start', 'finish']);
    expect(records[0]!.target).toMatchObject({ items: 2 });
    expect(records[1]!).toMatchObject({ status: 'ok', target: { items: 2, ok: 1, failed: 1, unknown: 0 } });
  });
});

describe('the MCP server', () => {
  it('puts the summary first, and is an error only when every row failed', async () => {
    process.env.BILLY_ENABLE_WRITES = 'true';
    const { fetchImpl } = billy(invoices);
    const server = createServer({ client: makeClient(fetchImpl) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const some = await mcpClient.callTool({ name: 'billy_approve_invoices', arguments: { items: [{ invoiceId: 'i1' }, { invoiceId: 'i-approved' }] } });
    expect(some.isError).toBeFalsy();
    expect(texts(some)[0]).toContain('1 of 2 rows were carried out.');
    expect(JSON.parse(texts(some)[1]!)).toMatchObject({ total: 2, ok: 1, failed: 1, unknown: 0 });

    const none = await mcpClient.callTool({ name: 'billy_approve_invoices', arguments: { items: [{ invoiceId: 'i-approved' }] } });
    expect(none.isError).toBe(true);
    expect(texts(none)[0]).toContain('this call changed nothing');
  });
});
