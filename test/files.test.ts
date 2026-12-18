// Attachments in and out (src/attachments.ts with Billy's files and attachments): files on bills, invoices and daybook
// transactions, the inbox, and a file as a link through the host. Answers are shaped as Billy's API documentation
// shows them (https://www.billy.dk/api: "Uploading files", the files and attachments resources). Made-up files only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billyToolCatalog, createBillyGateway, FILE_LINKS_UNAVAILABLE, type FileLinkRequest } from '../src/gateway.js';
import { plainContentType } from '../src/billy/content-type.js';
import { BASE } from './helpers.js';

const TOKEN = 'tttt-gggg-wwww-vvvv-1';
const DOWNLOAD = 'https://files.example.test/f1/download?sig=abcdef0123';
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('BILLY_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Call = { method: string; url: URL; path: string; headers: Headers; body: unknown; redirect?: RequestRedirect };
type Route = unknown | ((call: Call) => Response | unknown);

const PDF = Buffer.from('%PDF-1.7\nmade-up order\n%%EOF');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);

/**
 * A Billy stand-in: API routes by "METHOD /path" (relative to /v2), and the file storage by its full address. An
 * unknown route answers 404.
 */
function billy(
  routes: Record<string, Route>,
  options: { links?: (request: FileLinkRequest) => Promise<{ url: string; expiresAt: string }>; audit?: (record: Readonly<Record<string, unknown>>) => void } = {},
) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const onApi = url.origin === new URL(BASE).origin;
    const path = onApi ? url.pathname.slice(new URL(BASE).pathname.length) : url.toString();
    const headers = new Headers(init?.headers);
    const body = init?.body && headers.get('content-type') === 'application/json' ? JSON.parse(String(init.body)) : undefined;
    const call: Call = { method, url, path, headers, body, ...(init?.redirect ? { redirect: init.redirect } : {}) };
    calls.push(call);
    const route = routes[onApi ? `${method} ${path}` : `${method} ${url.origin}${url.pathname}`];
    if (route === undefined) return Response.json({ errorMessage: 'not found' }, { status: 404 });
    const answer = typeof route === 'function' ? (route as (call: Call) => unknown)(call) : route;
    return answer instanceof Response ? answer : Response.json(answer);
  });
  const gw = createBillyGateway({
    accessToken: TOKEN,
    baseUrl: BASE,
    maxAttempts: 1,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    policy: { enableWrites: true, ...(options.audit ? { audit: options.audit } : {}) },
    ...(options.links ? { fileLinks: options.links } : {}),
  });
  return { gw, calls };
}

const link = async () => ({ url: 'https://host.example.test/f/abc', expiresAt: '2026-12-18T12:15:00Z' });

async function read(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('the catalog', () => {
  it('marks every tool that takes a file, with the field, the limit and the types', () => {
    const marked = billyToolCatalog.filter(entry => entry.file).map(entry => entry.name);
    expect(marked).toEqual(['attach_bill_file', 'attach_invoice_file', 'attach_daybook_transaction_file', 'upload_inbox_file']);
    for (const name of marked) {
      const entry = billyToolCatalog.find(e => e.name === name)!;
      expect(entry.file).toEqual({
        field: 'contentBase64',
        nameField: 'fileName',
        typeField: 'contentType',
        maxBytes: 10 * 1024 * 1024,
        types: ['pdf', 'png', 'jpeg'],
      });
      expect([entry.riskLevel, entry.enabledByDefault, entry.requiresConfirmation, entry.change?.movesMoney], name).toEqual(['write', false, false, false]);
    }
    for (const name of ['list_attachments', 'get_attachment_file']) {
      const entry = billyToolCatalog.find(e => e.name === name)!;
      expect([entry.riskLevel, entry.file, entry.broad], name).toEqual(['read', undefined, false]);
    }
    expect(billyToolCatalog.find(e => e.name === 'attach_invoice_file')?.change).toMatchObject({ action: 'attach', record: 'invoice' });
    expect(billyToolCatalog.find(e => e.name === 'attach_daybook_transaction_file')?.change).toMatchObject({
      action: 'attach',
      record: 'daybook_transaction',
      logFields: [{ name: 'daybookTransactionId', type: 'recordId' }],
    });
    expect(billyToolCatalog.find(e => e.name === 'upload_inbox_file')?.change).toMatchObject({ action: 'create', record: 'attachment' });
    // No tool deletes an attachment or a file.
    for (const entry of billyToolCatalog) {
      for (const operation of entry.upstream) {
        if (operation.method === 'DELETE') expect(operation.path).not.toMatch(/attachments|files/);
      }
    }
  });
});

describe('a file on an invoice or a daybook transaction', () => {
  const routes = {
    'GET /invoices/i1': { invoice: { id: 'i1', state: 'approved' } },
    'GET /invoices/i9': { invoice: { id: 'i9', state: 'voided' } },
    'GET /daybookTransactions/d1': { daybookTransaction: { id: 'd1', state: 'draft' } },
    'POST /files': { files: [{ id: 'f1', fileSize: PDF.length, fileType: 'application/pdf', downloadUrl: DOWNLOAD }] },
    'POST /attachments': (call: Call) => ({ attachments: [{ id: 'att1', fileId: 'f1', ...(call.body as { attachment: object }).attachment }] }),
  };

  it('attaches a file to an approved invoice, with the invoice as owner, and changes nothing else', async () => {
    const { gw, calls } = billy(routes);
    const result = await gw.callTool('attach_invoice_file', { invoiceId: 'i1', fileName: 'order.pdf', contentBase64: PDF.toString('base64') });
    expect(result.isError).toBeUndefined();
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['GET /invoices/i1', 'POST /files', 'POST /attachments']);
    expect(calls[1]?.headers.get('x-create-attachment')).toBeNull();
    expect(calls[2]?.body).toEqual({ attachment: { ownerReference: 'invoice:i1', fileId: 'f1' } });
    expect(result.structuredContent).toEqual({
      attachment: { id: 'att1', fileId: 'f1', ownerReference: 'invoice:i1' },
      file: { id: 'f1', fileSize: PDF.length, fileType: 'application/pdf' },
    });
    expect(JSON.stringify(result)).not.toMatch(/files\.example|sig=|order\.pdf/);
  });

  it('attaches a voucher to a daybook transaction', async () => {
    const { gw, calls } = billy(routes);
    const result = await gw.callTool('attach_daybook_transaction_file', {
      daybookTransactionId: 'd1',
      fileName: 'kvittering.png',
      contentBase64: PNG.toString('base64'),
      contentType: 'image/png',
    });
    expect(result.isError).toBeUndefined();
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['GET /daybookTransactions/d1', 'POST /files', 'POST /attachments']);
    expect(calls[1]?.headers.get('content-type')).toBe('image/png');
    expect(calls[2]?.body).toEqual({ attachment: { ownerReference: 'daybookTransaction:d1', fileId: 'f1' } });
  });

  it('refuses a voided invoice, and a file that is not what it says, before anything is written', async () => {
    const { gw, calls } = billy(routes);
    const voided = await gw.callTool('attach_invoice_file', { invoiceId: 'i9', fileName: 'order.pdf', contentBase64: PDF.toString('base64') });
    expect(voided.isError).toBe(true);
    expect(voided.content[0]?.text).toMatch(/voided/);
    const mismatch = await gw.callTool('attach_invoice_file', { invoiceId: 'i1', fileName: 'order.pdf', contentBase64: PDF.toString('base64'), contentType: 'image/jpeg' });
    expect(mismatch.isError).toBe(true);
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['GET /invoices/i9']);
  });
});

describe('the inbox', () => {
  it('uploads a file as an attachment with no owner, read by Billy unless scan is false', async () => {
    const answer = { files: [{ id: 'f2', fileSize: PDF.length, fileType: 'application/pdf', downloadUrl: DOWNLOAD }], attachments: [{ id: 'att2', fileId: 'f2' }] };
    const { gw, calls } = billy({ 'POST /files': answer });
    const result = await gw.callTool('upload_inbox_file', { fileName: 'bilag.pdf', contentBase64: PDF.toString('base64') });
    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get('x-create-attachment')).toBe('true');
    expect(calls[0]?.headers.get('x-should-scan')).toBe('true');
    expect(calls[0]?.headers.get('x-filename')).toBe('bilag.pdf');
    expect(result.structuredContent).toEqual({ attachment: { id: 'att2', fileId: 'f2' }, file: { id: 'f2', fileSize: PDF.length, fileType: 'application/pdf' } });

    await gw.callTool('upload_inbox_file', { fileName: 'bilag.pdf', contentBase64: PDF.toString('base64'), scan: false });
    expect(calls[1]?.headers.get('x-create-attachment')).toBe('true');
    expect(calls[1]?.headers.get('x-should-scan')).toBeNull();
  });

  it('refuses an answer whose attachment is not for the uploaded file', async () => {
    const { gw } = billy({ 'POST /files': { files: [{ id: 'f2' }], attachments: [{ id: 'att2', fileId: 'other' }] } });
    const result = await gw.callTool('upload_inbox_file', { fileName: 'bilag.pdf', contentBase64: PDF.toString('base64') });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/without the expected data/);
  });

  it('lists the inbox or the files of one record, with names, types and sizes, never the download address', async () => {
    const { gw, calls } = billy({
      'GET /attachments': {
        attachments: [{ id: 'att2', fileId: 'f2', ownerReference: null, createdTime: '2026-12-18T09:00:00Z', priority: 1 }],
        files: [{ id: 'f2', fileName: 'bilag.pdf', fileSize: 1234, fileType: 'application/pdf', isPdf: true, isImage: false, downloadUrl: DOWNLOAD }],
        meta: { paging: { page: 1, pageCount: 1, pageSize: 100, total: 1 } },
      },
    });
    const inbox = await gw.callTool('list_attachments', { unhandled: true, sortProperty: 'createdTime', sortDirection: 'DESC' });
    expect(inbox.isError).toBeUndefined();
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({
      unhandled: 'true',
      include: 'attachment.file',
      pageSize: '100',
      sortProperty: 'createdTime',
      sortDirection: 'DESC',
    });
    expect(inbox.structuredContent).toEqual({
      attachments: [
        {
          id: 'att2',
          fileId: 'f2',
          ownerReference: null,
          createdTime: '2026-12-18T09:00:00Z',
          priority: 1,
          file: { id: 'f2', fileName: 'bilag.pdf', fileSize: 1234, fileType: 'application/pdf', isImage: false, isPdf: true },
        },
      ],
      paging: { page: 1, pageCount: 1, pageSize: 100, total: 1 },
    });
    expect(JSON.stringify(inbox)).not.toMatch(/files\.example|sig=|downloadUrl/);

    await gw.callTool('list_attachments', { billId: 'b1' });
    expect(calls[1]!.url.searchParams.get('ownerReference')).toBe('bill:b1');
    await gw.callTool('list_attachments', { daybookTransactionId: 'd1' });
    expect(calls[2]!.url.searchParams.get('ownerReference')).toBe('daybookTransaction:d1');

    expect((await gw.callTool('list_attachments', { billId: 'b1', invoiceId: 'i1' })).isError).toBe(true);
    expect((await gw.callTool('list_attachments', { billId: 'b1', unhandled: true })).isError).toBe(true);
    expect(calls).toHaveLength(3);
  });
});

describe('a file out, as a link', () => {
  const routes = (file: Record<string, unknown>, download: Route = () => new Response(PDF, { headers: { 'content-type': 'application/pdf' } })) => ({
    'GET /attachments/att1': { attachment: { id: 'att1', fileId: 'f1', ownerReference: 'bill:b1' } },
    'GET /files/f1': { file: { id: 'f1', fileName: 'faktura.pdf', fileSize: PDF.length, fileType: 'Application/PDF; charset=binary', downloadUrl: DOWNLOAD, ...file } },
    'GET https://files.example.test/f1/download': download,
  });

  it('is refused without the host\'s file links, before anything is read', async () => {
    const { gw, calls } = billy(routes({}));
    const result = await gw.callTool('get_attachment_file', { attachmentId: 'att1' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(FILE_LINKS_UNAVAILABLE);
    expect(calls).toHaveLength(0);
  });

  it('gives the host the ids, a plain type and a safe name, and answers with its link, never the bytes or the address', async () => {
    const requests: FileLinkRequest[] = [];
    const { gw, calls } = billy(routes({ fileName: '../../faktura.pdf' }), {
      links: async request => {
        requests.push(request);
        return link();
      },
    });
    const result = await gw.callTool('get_attachment_file', { attachmentId: 'att1' });
    expect(result.isError).toBeUndefined();
    expect(requests).toEqual([
      { tool: 'get_attachment_file', ids: { attachmentId: 'att1' }, fileName: 'faktura.pdf', contentType: 'application/pdf', sizeBytes: PDF.length },
    ]);
    expect(result.structuredContent).toEqual({
      attachmentId: 'att1',
      fileName: 'faktura.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
      url: 'https://host.example.test/f/abc',
      expiresAt: '2026-12-18T12:15:00Z',
    });
    expect(result.shown).toBeUndefined();
    // A PDF is not opened for the answer: only the attachment and the file are read.
    expect(calls.map(c => c.path)).toEqual(['/attachments/att1', '/files/f1']);
    expect(JSON.stringify(result)).not.toMatch(/files\.example|sig=|JVBER/);
  });

  it('shows a small PNG as an image next to the link', async () => {
    const { gw } = billy(
      routes({ fileName: 'kvittering.png', fileType: 'image/png', fileSize: PNG.length }, () => new Response(PNG, { headers: { 'content-type': 'image/png' } })),
      { links: link },
    );
    const result = await gw.callTool('get_attachment_file', { attachmentId: 'att1' });
    expect(result.isError).toBeUndefined();
    expect(result.shown).toEqual([{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }]);
    expect(JSON.stringify(result.content)).not.toContain(PNG.toString('base64'));
  });

  it('streams the file when the link is opened, without the token to a file storage elsewhere', async () => {
    const { gw, calls } = billy(routes({}), { links: link });
    const opened = await gw.openFile('get_attachment_file', { attachmentId: 'att1' });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect([opened.fileName, opened.contentType, opened.sizeBytes]).toEqual(['faktura.pdf', 'application/pdf', PDF.length]);
    expect((await read(opened.body)).equals(PDF)).toBe(true);
    const download = calls.find(c => c.url.origin === 'https://files.example.test')!;
    expect(download.headers.get('x-access-token')).toBeNull();
    expect(download.redirect).toBe('manual');
    expect(calls.filter(c => c.url.origin !== 'https://files.example.test').every(c => c.headers.get('x-access-token') === TOKEN)).toBe(true);
  });

  it('refuses a redirect, an address that is not https, and a tool or ids that do not show files', async () => {
    const redirect = billy(routes({}, () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.test/x' } })), { links: link });
    const moved = await redirect.gw.openFile('get_attachment_file', { attachmentId: 'att1' });
    expect(moved.ok).toBe(false);
    expect(JSON.stringify(moved)).toMatch(/only https, no redirects/);
    expect(JSON.stringify(moved)).not.toMatch(/elsewhere|files\.example|sig=/);
    expect(redirect.calls.some(c => c.url.origin === 'https://elsewhere.example.test')).toBe(false);

    const plain = billy(routes({ downloadUrl: 'http://files.example.test/f1/download' }), { links: link });
    const refused = await plain.gw.openFile('get_attachment_file', { attachmentId: 'att1' });
    expect(refused.ok).toBe(false);
    expect(plain.calls.some(c => c.url.origin !== new URL(BASE).origin)).toBe(false);

    const other = billy(routes({}), { links: link });
    expect((await other.gw.openFile('get_bill', { billId: 'b1' })).ok).toBe(false);
    expect((await other.gw.openFile('get_attachment_file', { attachmentId: '../x' })).ok).toBe(false);
    expect((await other.gw.openFile('get_attachment_file', {})).ok).toBe(false);
    expect(other.calls).toHaveLength(0);
  });

  it('stops a stream that holds the access token', async () => {
    const leaking = Buffer.concat([PDF, Buffer.from(` ${TOKEN} `)]);
    const { gw } = billy(routes({}, () => new Response(leaking)), { links: link });
    const opened = await gw.openFile('get_attachment_file', { attachmentId: 'att1' });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    await expect(read(opened.body)).rejects.toThrow(/matches the key/);
  });

  it('audits the link and the opening as calls of the tool, with no file name, type or content', async () => {
    const records: Array<Readonly<Record<string, unknown>>> = [];
    const { gw } = billy(routes({ fileName: 'hemmelig-plan.pdf' }), { links: link, audit: record => void records.push(record) });
    await gw.callTool('get_attachment_file', { attachmentId: 'att1' });
    const opened = await gw.openFile('get_attachment_file', { attachmentId: 'att1' });
    if (opened.ok) await read(opened.body);
    await gw.callTool('attach_bill_file', { billId: 'b1', fileName: 'hemmelig-plan.pdf', contentBase64: PDF.toString('base64') });
    expect(records.filter(record => record.tool === 'billy_get_attachment_file').map(record => record.action)).toEqual(['start', 'finish', 'start', 'finish']);
    expect(JSON.stringify(records)).not.toMatch(/hemmelig|JVBER|files\.example|sig=|fileName/);
  });
});

describe('plainContentType', () => {
  it('keeps type/subtype only, and gives application/octet-stream for anything else', () => {
    expect(plainContentType('Application/PDF; charset=binary')).toBe('application/pdf');
    expect(plainContentType(' image/png ')).toBe('image/png');
    expect(plainContentType('application/vnd.oasis.opendocument.text')).toBe('application/vnd.oasis.opendocument.text');
    for (const other of ['', 'pdf', 'text/html\r\nX-Bad: 1', 'a/b/c', 'image/ png', 42, undefined]) {
      expect(plainContentType(other), JSON.stringify(other)).toBe('application/octet-stream');
    }
  });
});
