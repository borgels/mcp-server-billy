// The vendor's message on a refusal (src/vendor-message.ts): only for HTTP 400 and 422, only the message and the field
// names, cleaned of secrets, addresses, e-mail addresses, ids and stack traces, and cut short after it is cleaned.
import { describe, expect, it } from 'vitest';
import {
  carriesVendorMessage,
  MAX_VENDOR_ERROR_BYTES,
  MAX_VENDOR_MESSAGE_LENGTH,
  readVendorMessage,
  vendorMessageFrom,
  vendorMessageInForm,
  withoutCutWord,
} from '../src/vendor-message.js';

// A made-up value, plainly not a real secret.
const SECRET = 'fake-secret-not-real-0001'; // gitleaks:allow (a made-up test value, not a secret)
const redact = (text: string) => text.split(SECRET).join('‹redacted›');

describe('vendorMessageFrom', () => {
  it('reads the message and the field messages of the common forms', () => {
    expect(vendorMessageFrom({ message: 'Invalid input', errors: [{ field: 'email', message: 'is required' }] }, redact)).toBe(
      'Invalid input. email: is required',
    );
    expect(vendorMessageFrom({ errors: { 'lines[0].amount': ['must be positive'] } }, redact)).toBe('lines[0].amount: must be positive');
    expect(vendorMessageFrom({ error: { message: 'Bad date', details: [{ path: ['entry', 'date'], msg: 'too early' }] } }, redact)).toBe(
      'Bad date. entry.date: too early',
    );
    expect(vendorMessageFrom('{"title":"One or more validation errors occurred."}', redact)).toBe(
      'One or more validation errors occurred.',
    );
    expect(vendorMessageFrom('Quantity must be a number', redact)).toBe('Quantity must be a number');
  });

  it('passes on nothing from an HTML page, a cut-off structure or an empty answer', () => {
    expect(vendorMessageFrom('<!doctype html><title>400</title>', redact)).toBeUndefined();
    expect(vendorMessageFrom('{"message":"cut', redact)).toBeUndefined();
    expect(vendorMessageFrom('', redact)).toBeUndefined();
    expect(vendorMessageFrom({ code: 'E1' }, redact)).toBeUndefined();
    expect(vendorMessageFrom({ message: SECRET }, redact)).toBeUndefined();
  });

  it('cleans secrets, credentials, addresses, e-mail addresses, ids and personal numbers out of it', () => {
    const cleaned = vendorMessageFrom(
      {
        message: [
          `key ${SECRET}`,
          // A made-up token in the form of a JSON Web Token: {"alg":"none"}, {"sub":"test"} and no real signature.
          'Authorization: Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.dGVzdHNpZ25hdHVyZQ', // gitleaks:allow (a made-up test token, not a secret)
          'password=hunter2',
          'Pwd=letmein',
          'postgres://admin:pw@db.internal:5432/main',
          'svc:pw@db-host',
          'api.vendor.example.com/v2/x',
          'mail ops@vendor.test',
          'host build-01.corp',
          'ip 192.168.1.20:8080',
          'id 3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b',
          'hex deadbeefdeadbeefdeadbeef',
          'token A1b2C3d4E5f6G7h8I9j0K1',
          'cpr 0101901234',
          'account 123456789012',
          'file C:\\app\\config.json',
        ].join(', '),
      },
      redact,
    );
    for (const leak of [
      SECRET,
      'eyJ',
      'hunter2',
      'letmein',
      'db.internal',
      'admin:pw',
      'svc:pw',
      'vendor.example.com',
      'ops@',
      'build-01.corp',
      '192.168',
      '3f2b8c1e',
      'deadbeef',
      'A1b2C3d4',
      '0101901234',
      '123456789012',
      'config.json',
    ]) {
      expect(cleaned, leak).not.toContain(leak);
    }
    expect(cleaned).toContain('password=‹redacted›');
  });

  it('keeps ordinary words, field names, short numbers and amounts', () => {
    expect(vendorMessageFrom({ message: 'username: must not be blank; amount 1250.50 exceeds 1000 on line 3' }, redact)).toBe(
      'username: must not be blank; amount 1250.50 exceeds 1000 on line 3',
    );
  });

  it('drops a stack trace and control characters', () => {
    expect(
      vendorMessageFrom('Value is invalid\n   at Object.parse (/app/src/parse.ts:10:3)\n   at next (x.js:1:1)', redact),
    ).toBe('Value is invalid');
    expect(vendorMessageFrom('Bad\u202evalue\u0000 here', redact)).toBe('Bad value here');
  });

  it('folds white space and redacts whole secrets before anything is cut away', () => {
    const spaced = vendorMessageFrom(`Bad${' '.repeat(3995)}${SECRET}`, redact) ?? '';
    expect(spaced).toBe('Bad ‹redacted›');
    expect(vendorMessageFrom(`Bad${' '.repeat(3992)}jane@example.com`, redact)).toBe('Bad ‹redacted›');
    // A word cut in two at the end of the stretch that is read is dropped, never passed on in part.
    const cut = vendorMessageFrom(`${'x '.repeat(1999)}jane@example.com`, redact) ?? '';
    expect(cut).not.toContain('jane');
    expect(cut).not.toContain('@');
  });

  it('drops a stack frame written inside a line, and keeps amounts after "at"', () => {
    expect(vendorMessageFrom('Bad value at com.vendor.internal.Foo.bar(Foo.java:12)', redact)).toBe('Bad value');
    expect(vendorMessageFrom('Price must be at 1.5 or more', redact)).toBe('Price must be at 1.5 or more');
  });

  it('redacts a secret before a source position is taken out, so no part of it is left', () => {
    const message = vendorMessageFrom(`Upload failed for ${SECRET}.js:3 please retry`, redact) ?? '';
    expect(message).not.toContain(SECRET.slice(0, 10));
    expect(message).toContain('Upload failed for ‹redacted›');
  });

  it('is cut short after it is cleaned', () => {
    const text = `${'a '.repeat(MAX_VENDOR_MESSAGE_LENGTH)}${SECRET}`;
    const message = vendorMessageFrom(text, redact) ?? '';
    expect([...message].length).toBeLessThanOrEqual(MAX_VENDOR_MESSAGE_LENGTH);
    expect(message).not.toContain(SECRET.slice(0, 6));
  });
});

describe('carriesVendorMessage and vendorMessageInForm', () => {
  it('hold for 400 and 422 only', () => {
    expect([400, 422].every(carriesVendorMessage)).toBe(true);
    for (const status of [401, 403, 404, 409, 429, 500, '400', undefined]) expect(carriesVendorMessage(status)).toBe(false);
    expect(vendorMessageInForm('x', 422)).toBe('x');
    expect(vendorMessageInForm('x', 409)).toBeUndefined();
    expect(vendorMessageInForm(42, 400)).toBeUndefined();
    expect(vendorMessageInForm(' \u0000 ', 400)).toBeUndefined();
    expect([...(vendorMessageInForm('y'.repeat(1000), 400) ?? '')].length).toBe(MAX_VENDOR_MESSAGE_LENGTH);
  });
});

describe('readVendorMessage', () => {
  it('reads a refusal and leaves every other answer unread', async () => {
    const json = (status: number) =>
      new Response(JSON.stringify({ message: 'name is required' }), { status, headers: { 'content-type': 'application/json' } });
    expect(await readVendorMessage(json(400), redact)).toBe('name is required');
    expect(await readVendorMessage(json(422), redact)).toBe('name is required');
    expect(await readVendorMessage(json(500), redact)).toBeUndefined();
    expect(await readVendorMessage(new Response(null, { status: 400 }), redact)).toBeUndefined();
  });

  it('drops the last word of an answer that was read only in part, so a cut secret never shows', async () => {
    const text = `Bad value${' '.repeat(MAX_VENDOR_ERROR_BYTES - 'Bad value '.length - 5)} ${SECRET}`;
    const message = await readVendorMessage(new Response(text, { status: 400 }), redact);
    expect(message).toBe('Bad value');
    expect(withoutCutWord('one two thr')).toBe('one two');
    expect(withoutCutWord('nospace')).toBe('');
  });

  it(`reads at most ${MAX_VENDOR_ERROR_BYTES} bytes`, async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(4096)));
      },
    });
    const message = await readVendorMessage(new Response(body, { status: 400 }), redact);
    expect(pulled).toBeLessThan(10);
    expect([...(message ?? '')].length).toBeLessThanOrEqual(MAX_VENDOR_MESSAGE_LENGTH);
  });
});
