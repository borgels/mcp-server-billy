// A batch result withheld by the key check (src/gateway.ts, src/tools/billy.ts) never reads as if nothing happened.
// The check itself is replaced here so that it finds a key in every batch answer; test/gateway-threat.test.ts tests
// the real check.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/key-admission.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/key-admission.js')>();
  // A batch outcome, by its `total`, as data (gateway) or as the JSON text of an MCP result.
  const isBatch = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null) return false;
    const data = (value as { structuredContent?: { total?: unknown } }).structuredContent;
    if (typeof data?.total === 'number') return true;
    const content = (value as { content?: Array<{ text?: unknown }> }).content;
    return Array.isArray(content) && content.some(block => typeof block.text === 'string' && block.text.includes('"total":'));
  };
  return {
    ...actual,
    leaksSecret: (value: unknown, guard: unknown) => isBatch(value) || actual.leaksSecret(value, guard as never),
  };
});

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { createBillyGateway } = await import('../src/gateway.js');
const { createServer } = await import('../src/server.js');
const { BASE, makeClient, stubFetch, texts } = await import('./helpers.js');

const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('BILLY_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const ROUTES = {
  [`GET ${BASE}/invoices/i1`]: { body: { invoice: { id: 'i1', state: 'draft' } } },
  [`PUT ${BASE}/invoices/i1`]: { body: { invoices: [{ id: 'i1', state: 'approved' }] } },
  [`GET ${BASE}/contacts/c1`]: { body: { contact: { id: 'c1', name: 'A' } } },
};

describe('a withheld batch', () => {
  it('says on the gateway that its rows may have been carried out', async () => {
    const fetchImpl = stubFetch(ROUTES);
    const gw = createBillyGateway({
      accessToken: 'tttt-gggg-wwww-vvvv-1',
      baseUrl: BASE,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      policy: { enableWrites: true },
    });
    const result = await gw.callTool('approve_invoices', { items: [{ invoiceId: 'i1' }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('rows may have been carried out');
    expect(texts(result)[0]).not.toContain('changed nothing');
    expect(result.structuredContent).toBeUndefined();
    // Any other tool keeps the plain text.
    const read = await gw.callTool('get_contact', { contactId: 'c1' });
    expect(read.isError).toBeUndefined();
    expect(texts(read)[0]).toContain('Fetched contact.');
  });

  it('says on the MCP server that its rows may have been carried out', async () => {
    process.env.BILLY_ENABLE_WRITES = 'true';
    const server = createServer({ client: makeClient(stubFetch(ROUTES)) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    const result = await mcpClient.callTool({ name: 'billy_approve_invoices', arguments: { items: [{ invoiceId: 'i1' }] } });
    expect(result.isError).toBe(true);
    expect(texts(result)).toHaveLength(1);
    expect(texts(result)[0]).toContain('rows may have been carried out');
  });
});
