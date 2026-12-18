// Failure metadata on gateway error results: the upstream API's HTTP status and its request id (a UUID or hex id
// only), for a host that counts failures without reading their text. Never the body or the vendor's code; the vendor's
// message only for HTTP 400 and 422, cleaned and cut short (src/vendor-message.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { failureMetadata, BillyHttpError, REQUEST_ID_HEADERS, requestIdFrom, UpstreamRedirectError, vendorRequestId } from '../src/errors.js';
import { createBillyGateway } from '../src/gateway.js';
import { BASE } from './helpers.js';

const KEY = 'tttt-gggg-wwww-vvvv-1';
const UUID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const TOOL = 'get_contact';
const INPUT = { contactId: 'c1' };
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('BILLY_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

function gatewayWith(fetchImpl: typeof fetch, key = KEY) {
  return createBillyGateway({ accessToken: key, baseUrl: BASE, fetchImpl, retryBudgetMs: 0 });
}

function gatewayAnswering(status: number, headers: Record<string, string>, body: unknown = { message: 'Customer Jane Doe not found', code: 'E_NOPE' }) {
  return gatewayWith((async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })) as typeof fetch);
}

describe('vendorRequestId', () => {
  it('keeps a UUID and a hex id', () => {
    expect(vendorRequestId(UUID)).toBe(UUID);
    expect(vendorRequestId(` ${UUID} `)).toBe(UUID);
    expect(vendorRequestId('a1b2c3d4e5f60718')).toBe('a1b2c3d4e5f60718');
    expect(vendorRequestId('ABCDEF12-3456')).toBe('ABCDEF12-3456');
    expect(vendorRequestId('f'.repeat(64))).toBe('f'.repeat(64));
  });

  it('drops anything that could be text, and the shape of a personal number', () => {
    for (const value of [
      undefined,
      null,
      '',
      'abc123',
      'Jane Doe',
      'jane@example.com',
      'req_8f3a9c2d1e',
      'deadbeef deadbeef',
      '0101901234',
      'ab-010190-1234-cd',
      'f'.repeat(65),
      '-abcdef12',
      'abcdef12-',
      'a-------',
      'abc--def',
      'abcd--ef12',
      'abcdef12-ab',
      'abcdef1',
      'abcdef12-'.repeat(8),
    ]) {
      expect(vendorRequestId(value)).toBeUndefined();
    }
  });

  it('reads the first header that has an id in the right form', () => {
    expect(requestIdFrom(new Headers({ 'x-request-id': 'not an id', 'request-id': UUID }))).toBe(UUID);
    expect(requestIdFrom(new Headers({ 'x-correlation-id': 'deadbeefcafe' }))).toBe('deadbeefcafe');
    expect(requestIdFrom(new Headers({ 'x-vendor-id': UUID }))).toBeUndefined();
    expect(requestIdFrom(new Headers({ 'x-vendor-id': UUID }), ['x-vendor-id'])).toBe(UUID);
    expect(requestIdFrom(new Headers({ [REQUEST_ID_HEADERS[0]!]: UUID }))).toBe(UUID);
  });

  it('gives metadata for an HTTP error only', () => {
    expect(failureMetadata(new BillyHttpError({ status: 404, url: `${BASE}/items/1`, requestId: UUID }))).toEqual({
      httpStatus: 404,
      requestId: UUID,
    });
    expect(failureMetadata(new BillyHttpError({ status: 500, url: `${BASE}/items/1`, requestId: 'Jane Doe' }))).toEqual({
      httpStatus: 500,
    });
    expect(failureMetadata(new UpstreamRedirectError('Refused.', { status: 302, requestId: UUID }))).toEqual({
      httpStatus: 302,
      requestId: UUID,
    });
    expect(failureMetadata(new Error('boom'))).toBeUndefined();
    expect(failureMetadata('boom')).toBeUndefined();
  });
});

describe('gateway error results', () => {
  it('carry the HTTP status and the request id, never the body', async () => {
    const result = await gatewayAnswering(404, { [REQUEST_ID_HEADERS[0]!]: UUID }).callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 404, requestId: UUID });
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain('Jane Doe');
    expect(serialised).not.toContain('E_NOPE');
  });

  it('carry the status and the request id of a refused redirect, never its Location', async () => {
    const result = await gatewayAnswering(302, {
      [REQUEST_ID_HEADERS[0]!]: UUID,
      location: 'https://elsewhere.example/Jane-Doe',
    }).callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 302, requestId: UUID });
    expect(JSON.stringify(result)).not.toContain('Jane-Doe');
  });

  it('carry the status alone when the request id is not in the form of one', async () => {
    const result = await gatewayAnswering(422, { 'x-request-id': 'Jane Doe <jane@example.com>' }).callTool(TOOL, INPUT);
    expect(result.failure).toEqual({ httpStatus: 422, vendorMessage: 'Customer Jane Doe not found' });
    expect(JSON.stringify(result)).not.toContain('jane@example.com');
  });

  it('drop a request id that holds a piece of the key', async () => {
    // The key's own hex-looking piece as the id: redaction changes it, and the changed value is no id.
    const fetchImpl = (async () =>
      new Response('{}', { status: 500, headers: { 'x-request-id': 'deadbeef00112233' } })) as typeof fetch;
    const result = await gatewayWith(fetchImpl, 'deadbeef00112233-key-0').callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 500 });
    expect(JSON.stringify(result)).not.toContain('deadbeef0011');
  });

  it('have no metadata when the cause is not the upstream API', async () => {
    const gw = gatewayAnswering(200, {});
    expect((await gw.callTool(TOOL, {})).failure).toBeUndefined();
    expect((await gw.callTool('no_such_tool', {})).failure).toBeUndefined();
    const offline = gatewayWith((async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch);
    const result = await offline.callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toBeUndefined();
  });

  it('are absent on a successful result', async () => {
    const result = await gatewayAnswering(200, { 'x-request-id': UUID }, { contact: { id: 'c1', name: 'A' } }).callTool(TOOL, INPUT);
    expect(result.isError).toBeUndefined();
    expect(result.failure).toBeUndefined();
  });
});

describe('the vendor message on a refusal', () => {
  it("carries Billy's message and field names of a validation error (422)", async () => {
    const body = {
      meta: { statusCode: 422, success: false },
      errorCode: 'VALIDATION_ERROR',
      errorMessage: 'Validation failed',
      validationErrors: {
        invoice: {
          attributes: {
            entryDate: { errorCode: 'INVALID_DATE', errorMessage: 'must not be after the due date' },
            currencyId: { errorCode: 'NOT_FOUND', errorMessage: 'is not a known currency' },
          },
        },
      },
    };
    const result = await gatewayAnswering(422, { 'x-request-id': UUID }, body).callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({
      httpStatus: 422,
      requestId: UUID,
      vendorMessage:
        'Validation failed. invoice.entryDate: must not be after the due date. invoice.currencyId: is not a known currency',
    });
    // Never in the error text itself, which stays our own, and never Billy's error code.
    expect(result.content[0]?.text).not.toContain('entryDate');
    expect(JSON.stringify(result)).not.toContain('VALIDATION_ERROR');
    expect(JSON.stringify(result)).not.toContain('INVALID_DATE');
  });

  it('carries a 400 with errorMessage alone, and a field given as text', async () => {
    const plain = await gatewayAnswering(400, {}, { errorCode: 'BAD_REQUEST', errorMessage: 'contactId is required' }).callTool(
      TOOL,
      INPUT,
    );
    expect(plain.failure).toEqual({ httpStatus: 400, vendorMessage: 'contactId is required' });
    const byField = await gatewayAnswering(400, {}, { validationErrors: { name: 'must not be blank' } }).callTool(TOOL, INPUT);
    expect(byField.failure).toEqual({ httpStatus: 400, vendorMessage: 'name: must not be blank' });
  });

  it('cleans the key, addresses, e-mail addresses, ids and stack traces out of it', async () => {
    const accessToken = ['live', 'Key', '7Hq2Zp9Wm4Xc'].join('-'); // gitleaks:allow (a test value, not a key)
    const body = {
      errorMessage: `Rejected ${accessToken} from https://api.example.test/v2/invoices?token=abc for jane@example.com, id ${UUID}, cpr 010190-1234, see 10.0.0.12\n    at Handler (/srv/app/handler.js:12:5)`,
    };
    const fetchImpl = (async () =>
      new Response(JSON.stringify(body), { status: 400, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const result = await gatewayWith(fetchImpl, accessToken).callTool(TOOL, INPUT);
    const message = result.failure?.vendorMessage ?? '';
    expect(message).toMatch(/^Rejected ‹redacted› from ‹redacted› for ‹redacted›, id ‹redacted›, cpr ‹redacted›, see ‹redacted›$/);
    const serialised = JSON.stringify(result);
    for (const leak of [accessToken, accessToken.slice(0, 8), 'api.example.test', 'jane@', UUID, '010190', '10.0.0.12', 'handler.js']) {
      expect(serialised).not.toContain(leak);
    }
  });

  it('is cut to 300 characters', async () => {
    const result = await gatewayAnswering(422, {}, { errorMessage: 'word '.repeat(200) }).callTool(TOOL, INPUT);
    const message = result.failure?.vendorMessage ?? '';
    expect([...message].length).toBeLessThanOrEqual(300);
    expect(message.endsWith('…')).toBe(true);
  });

  it('is never read for any other status, nor kept from an HTML page', async () => {
    for (const status of [401, 403, 404, 409, 429, 500]) {
      const result = await gatewayAnswering(status, {}, { errorMessage: 'Field amount is wrong' }).callTool(TOOL, INPUT);
      expect(result.failure).toEqual({ httpStatus: status });
      expect(JSON.stringify(result)).not.toContain('amount');
    }
    const fetchImpl = (async () =>
      new Response('<html><body>Bad request</body></html>', { status: 400, headers: { 'content-type': 'text/html' } })) as typeof fetch;
    const html = await gatewayWith(fetchImpl).callTool(TOOL, INPUT);
    expect(html.failure).toEqual({ httpStatus: 400 });
  });

  it('is not retried: a refused GET is sent once', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ errorMessage: 'bad filter' }), { status: 400, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const gw = createBillyGateway({ accessToken: KEY, baseUrl: BASE, fetchImpl, maxAttempts: 3, retryBaseDelayMs: 0 });
    const result = await gw.callTool(TOOL, INPUT);
    expect(result.failure).toEqual({ httpStatus: 400, vendorMessage: 'bad filter' });
    expect(calls).toBe(1);
  });

  it('is not part of the error when it is serialised or printed', () => {
    const error = new BillyHttpError({ status: 422, url: `${BASE}/invoices`, vendorMessage: 'name is required' });
    expect(error.vendorMessage).toBe('name is required');
    expect(JSON.stringify(error)).not.toContain('name is required');
    expect(Object.keys(error)).not.toContain('vendorMessage');
    expect(new BillyHttpError({ status: 409, url: `${BASE}/invoices`, vendorMessage: 'x' }).vendorMessage).toBeUndefined();
  });

  it('redacts pieces of the token as every Billy result does, and keeps the rest of the message', async () => {
    const accessToken = ['live', 'Key', '7Hq2Zp9Wm4Xc'].join('-'); // gitleaks:allow (a test value, not a key)
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ errorMessage: `name ${accessToken.slice(0, 8)} is taken` }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const result = await gatewayWith(fetchImpl, accessToken).callTool(TOOL, INPUT);
    expect(result.failure?.vendorMessage).toBe('name ‹redacted› is taken');
  });

  it('never reaches an audit record', async () => {
    const records: unknown[] = [];
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ errorMessage: 'Validation failed', validationErrors: { name: 'must not contain Jane Doe' } }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const gw = createBillyGateway({
      accessToken: KEY,
      baseUrl: BASE,
      fetchImpl,
      retryBudgetMs: 0,
      policy: { audit: record => void records.push(record) },
    });
    const result = await gw.callTool(TOOL, INPUT);
    expect(result.failure?.vendorMessage).toBe('Validation failed. name: must not contain Jane Doe');
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records)).not.toContain('Jane Doe');
  });
});
