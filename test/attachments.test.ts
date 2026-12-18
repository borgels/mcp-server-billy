// Attachments in and out (src/attachments.ts). Shared: the same in every server, with made-up files only.
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  decodeFileInput,
  FILE_LINK_REFUSED,
  FILE_TYPES,
  fileLinkIdsInForm,
  fileReference,
  imagesOf,
  inlineImage,
  MAX_FILE_LINK_IDS,
  MAX_INLINE_IMAGE_BYTES,
  readStreamUpTo,
  safeFileName,
  sniffFileType,
  withImages,
  type FileType,
} from '../src/attachments.js';

const bytes = (...parts: Array<string | number[]>): Uint8Array =>
  new Uint8Array(Buffer.concat(parts.map(part => (typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part)))));
const b64 = (value: Uint8Array): string => Buffer.from(value).toString('base64');

/** Small made-up files: only their first bytes matter. */
const FILES: Record<FileType, Uint8Array> = {
  pdf: bytes('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'),
  jpeg: bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JFIF', [0x00, 0xff, 0xd9]),
  png: bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d], 'IHDR', [0, 0, 0, 1, 0, 0, 0, 1]),
  heic: bytes([0x00, 0x00, 0x00, 0x18], 'ftypheic', [0, 0, 0, 0], 'mif1heic'),
  tiff: bytes([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
  gif: bytes('GIF89a', [1, 0, 1, 0, 0, 0, 0]),
  webp: bytes('RIFF', [0x1a, 0, 0, 0], 'WEBPVP8 '),
  xml: bytes([0xef, 0xbb, 0xbf], '\n  <?xml version="1.0" encoding="UTF-8"?><Invoice/>'),
};

const ALL = Object.keys(FILE_TYPES) as FileType[];
const rules = (types: readonly FileType[] = ALL, maxBytes = 1024) => ({ maxBytes, types });

describe('sniffFileType', () => {
  it('knows every type by its first bytes', () => {
    for (const type of ALL) expect(sniffFileType(FILES[type]), type).toBe(type);
    expect(sniffFileType(bytes([0x4d, 0x4d, 0x00, 0x2a]))).toBe('tiff');
  });

  it('knows nothing else, and nothing from too few bytes', () => {
    for (const other of [bytes('hello'), bytes('<html><body/>'), bytes('PK\u0003\u0004'), bytes([0xff, 0xd8]), bytes(''), bytes('RIFF1234WAVE')]) {
      expect(sniffFileType(other)).toBeUndefined();
    }
  });
});

describe('decodeFileInput', () => {
  it('decodes a file of an accepted type, with its type from the content', () => {
    const result = decodeFileInput({ fileName: 'kvittering.pdf', contentBase64: b64(FILES.pdf) }, rules(['pdf', 'png']));
    expect(result).toEqual({
      ok: true,
      bytes: FILES.pdf,
      contentType: 'application/pdf',
      fileName: 'kvittering.pdf',
      sizeBytes: FILES.pdf.byteLength,
    });
  });

  it('accepts a given contentType that names the same type, also by another name or with parameters', () => {
    for (const contentType of ['image/jpeg', 'IMAGE/JPG', 'image/jpeg; charset=binary']) {
      expect(decodeFileInput({ fileName: 'a.jpg', contentBase64: b64(FILES.jpeg), contentType }, rules()).ok, contentType).toBe(true);
    }
    expect(decodeFileInput({ fileName: 'a.xml', contentBase64: b64(FILES.xml), contentType: 'text/xml' }, rules()).ok).toBe(true);
  });

  it('refuses a contentType that does not match the content, without repeating it', () => {
    const result = decodeFileInput({ fileName: 'a.pdf', contentBase64: b64(FILES.png), contentType: 'application/x-secret-type' }, rules());
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain('png');
    expect(JSON.stringify(result)).not.toContain('x-secret-type');
  });

  it('refuses a type the tool does not accept, and content of no known type', () => {
    const png = decodeFileInput({ fileName: 'a.png', contentBase64: b64(FILES.png) }, rules(['pdf']));
    expect(png).toEqual({ ok: false, message: 'The file is not one of the accepted types: pdf.' });
    const text = decodeFileInput({ fileName: 'a.pdf', contentBase64: b64(bytes('just some text')) }, rules());
    expect(text.ok).toBe(false);
  });

  it('accepts strict base64 only', () => {
    const good = b64(FILES.pdf);
    const bad = [
      `${good.slice(0, 8)}\n${good.slice(8)}`,
      ` ${good}`,
      good.replace(/=+$/, ''),
      good.replace(/\+/g, '-').replace(/\//g, '_').replace(/^./, '-'),
      'JVBERi0x====',
      'JVBERi0xLjc=x',
      // Unused bits set: the same bytes, but not their one encoding.
      'JVB=',
      'JR==',
    ];
    for (const contentBase64 of bad) {
      const result = decodeFileInput({ fileName: 'a.pdf', contentBase64 }, rules());
      expect(result.ok, JSON.stringify(contentBase64)).toBe(false);
    }
    expect(decodeFileInput({ fileName: 'a.pdf', contentBase64: '' }, rules()).ok).toBe(false);
  });

  it('checks the size from the length before decoding, exactly at the limit', () => {
    const file = bytes('%PDF-', 'x'.repeat(95));
    expect(file.byteLength).toBe(100);
    expect(decodeFileInput({ fileName: 'a.pdf', contentBase64: b64(file) }, rules(['pdf'], 100)).ok).toBe(true);
    const over = decodeFileInput({ fileName: 'a.pdf', contentBase64: b64(bytes('%PDF-', 'x'.repeat(96))) }, rules(['pdf'], 100));
    expect(over).toEqual({ ok: false, message: 'The file is larger than the limit of 100 bytes.' });
    // Far too long is refused from the length alone, even when it is not base64 at all.
    const huge = decodeFileInput({ fileName: 'a.pdf', contentBase64: '!'.repeat(10_000) }, rules(['pdf'], 100));
    expect(huge).toEqual({ ok: false, message: 'The file is larger than the limit of 100 bytes.' });
  });

  it('never repeats the content or the name in a refusal', () => {
    const name = 'Fortroligt-navn.pdf';
    for (const input of [
      { fileName: name, contentBase64: b64(bytes('Fortroligt indhold')) },
      { fileName: name, contentBase64: 'Fortroligt indhold' },
      { fileName: name, contentBase64: b64(FILES.pdf), contentType: 'Fortroligt/type' },
    ]) {
      const result = decodeFileInput(input, rules(['pdf']));
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/Fortroligt|Rm9ydHJvbGln/);
    }
  });

  it('makes the name safe, or gives one from the type', () => {
    const name = (fileName: string) => {
      const result = decodeFileInput({ fileName, contentBase64: b64(FILES.png) }, rules());
      return result.ok ? result.fileName : undefined;
    };
    expect(name('../../etc/billede.png')).toBe('billede.png');
    expect(name('D:\\bilag\\billede.png')).toBe('billede.png');
    expect(name('bil\u0000lede\u202e.png')).toBe('billede.png');
    expect(name('..')).toBe('attachment.png');
    expect(name('')).toBe('attachment.png');
    expect(name(`${'a'.repeat(300)}.png`)).toHaveLength(200);
  });

  it('refuses rules that cannot be kept', () => {
    expect(() => decodeFileInput({ fileName: 'a', contentBase64: 'AAAA' }, { maxBytes: 0, types: ['pdf'] })).toThrow();
    expect(() => decodeFileInput({ fileName: 'a', contentBase64: 'AAAA' }, { maxBytes: 10, types: [] })).toThrow();
    expect(() => decodeFileInput({ fileName: 'a', contentBase64: 'AAAA' }, { maxBytes: 10, types: ['exe' as FileType] })).toThrow();
  });
});

describe('safeFileName', () => {
  it('keeps a plain name and falls back for nothing usable', () => {
    expect(safeFileName('Faktura 2026-001.pdf')).toBe('Faktura 2026-001.pdf');
    expect(safeFileName('dir/')).toBe('attachment');
    expect(safeFileName(42, 'bilag')).toBe('bilag');
  });
});

describe('file links', () => {
  it('takes 1 to 8 short, plain ids', () => {
    expect(fileLinkIdsInForm({ invoiceId: 'INV-2026.001', attachmentId: 'a:1' })).toEqual({ invoiceId: 'INV-2026.001', attachmentId: 'a:1' });
    const many = Object.fromEntries(Array.from({ length: MAX_FILE_LINK_IDS + 1 }, (_, i) => [`id${i}`, String(i)]));
    for (const ids of [{}, many, { id: '' }, { id: 'a b' }, { id: 'a/b' }, { 'bad key': '1' }, { id: 'x'.repeat(101) }, { id: 1 }, ['a'], null]) {
      expect(fileLinkIdsInForm(ids), JSON.stringify(ids)).toBeUndefined();
    }
  });

  it('gives the fixed form of a file in an answer', () => {
    const link = { url: 'https://host.test/fil/abc', expiresAt: '2026-12-18T12:15:00Z' };
    expect(fileReference({ fileName: '../kvittering.pdf', contentType: 'application/pdf', sizeBytes: 1234 }, link)).toEqual({
      fileName: 'kvittering.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1234,
      url: link.url,
      expiresAt: link.expiresAt,
    });
    expect(fileReference({ fileName: 'a.pdf', contentType: '', sizeBytes: -1 }, link)).toEqual({
      fileName: 'a.pdf',
      contentType: 'application/octet-stream',
      url: link.url,
      expiresAt: link.expiresAt,
    });
  });

  it('refuses a link that is not https with an expiry', () => {
    const file = { fileName: 'a.pdf', contentType: 'application/pdf' };
    for (const link of [
      { url: 'http://host.test/fil/abc', expiresAt: '2026-12-18T12:15:00Z' },
      { url: 'javascript:alert(1)', expiresAt: '2026-12-18T12:15:00Z' },
      { url: 'https://host.test/fil/abc', expiresAt: 'soon' },
      { url: 'https://host.test/fil/abc' },
      null,
    ]) {
      expect(() => fileReference(file, link as never), JSON.stringify(link)).toThrow(FILE_LINK_REFUSED);
    }
  });
});

describe('images in an answer', () => {
  it('shows a small JPEG or PNG only', () => {
    expect(inlineImage(FILES.png)).toEqual({ type: 'image', data: b64(FILES.png), mimeType: 'image/png' });
    expect(inlineImage(FILES.jpeg)?.mimeType).toBe('image/jpeg');
    for (const other of [FILES.pdf, FILES.gif, FILES.heic, new Uint8Array(0)]) expect(inlineImage(other)).toBeUndefined();
    const big = new Uint8Array(MAX_INLINE_IMAGE_BYTES + 1);
    big.set(FILES.png);
    expect(inlineImage(big)).toBeUndefined();
    expect(inlineImage(big.subarray(0, MAX_INLINE_IMAGE_BYTES))?.mimeType).toBe('image/png');
  });

  it('carries images next to the data, never in its JSON', () => {
    const image = inlineImage(FILES.png)!;
    const data = withImages({ fileName: 'a.png' }, [image]);
    expect(imagesOf(data)).toEqual([image]);
    expect(JSON.stringify(data)).toBe('{"fileName":"a.png"}');
    expect(imagesOf(withImages({}, []))).toBeUndefined();
    expect(imagesOf(null)).toBeUndefined();
  });
});

describe('readStreamUpTo', () => {
  const stream = (...chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

  it('reads a stream within the limit and stops one over it', async () => {
    expect(await readStreamUpTo(stream(bytes('abc'), bytes('def')), 6)).toEqual(bytes('abcdef'));
    expect(await readStreamUpTo(stream(bytes('abc'), bytes('defg')), 6)).toBeUndefined();
  });
});
