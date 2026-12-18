/**
 * Attachments: files into a tool and out of it, the same way in every server.
 *
 * This file is shared: it is the same in every borgels mcp-server-* repository (`node scripts/sync-shared.mjs` in
 * the template copies it), so it holds no server-specific text. Change it in the template.
 *
 * In: a tool that puts a file into the system takes it as `{ fileName, contentBase64, contentType? }` and passes it
 * through `decodeFileInput` with the tool's own rules (largest size, accepted types). The base64 is strict, the size
 * is checked from its length before anything is decoded, and the type is read from the first bytes, never taken from
 * the name or from the given content type. The tool's catalog entry carries a `file` mark that names the field, so
 * a host can fill it itself (a file it copies from another system, an upload of its own).
 *
 * Out: a tool that shows a file never puts its bytes in the answer. It asks the host for a short-lived link
 * (the `fileLinks` hook, given the file's ids) and answers with `fileReference`. When the link is opened the host
 * streams the file through the gateway's `openFile`. A small JPEG or PNG may also be shown in the answer as an image
 * (`inlineImage`). Nothing is kept: no cache, no disk.
 *
 * A file's bytes, its base64 and its name never go into an audit record or a log line. The messages here are short
 * English texts of our own and never repeat any of the input.
 */
import { Buffer } from 'node:buffer';

/** The file types a server can accept or show, by short name, with their MIME type. Each tool picks its own. */
export const FILE_TYPES = Object.freeze({
  pdf: 'application/pdf',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  tiff: 'image/tiff',
  gif: 'image/gif',
  webp: 'image/webp',
  xml: 'application/xml',
} as const);

export type FileType = keyof typeof FILE_TYPES;
export type FileContentType = (typeof FILE_TYPES)[FileType];

const FILE_TYPE_NAMES = Object.keys(FILE_TYPES) as FileType[];

/** Whether a value is one of the short names in FILE_TYPES. */
export function isFileType(value: unknown): value is FileType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(FILE_TYPES, value);
}

/** Other names a sender may give for the same type; compared after lower-casing and dropping parameters. */
const CONTENT_TYPE_ALIASES: Readonly<Record<string, FileType>> = Object.freeze({
  'image/jpg': 'jpeg',
  'image/pjpeg': 'jpeg',
  'image/heif': 'heic',
  'text/xml': 'xml',
});

/** The extension a fallback file name gets for each type. */
const EXTENSIONS: Readonly<Record<FileType, string>> = Object.freeze({
  pdf: 'pdf',
  jpeg: 'jpg',
  png: 'png',
  heic: 'heic',
  tiff: 'tif',
  gif: 'gif',
  webp: 'webp',
  xml: 'xml',
});

/** HEIF brands of a HEIC still image or sequence (ISO/IEC 23008-12). */
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);

function startsWith(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + prefix.length) return false;
  return prefix.every((byte, index) => bytes[offset + index] === byte);
}

function ascii(bytes: Uint8Array, from: number, to: number): string {
  return bytes.length < to ? '' : String.fromCharCode(...bytes.subarray(from, to));
}

/**
 * The type of a file, read from its first bytes (magic numbers), or undefined when it is none of FILE_TYPES. XML
 * must start with an XML declaration (`<?xml`, after an optional UTF-8 byte order mark and white space).
 */
export function sniffFileType(bytes: Uint8Array): FileType | undefined {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf'; // %PDF-
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  const six = ascii(bytes, 0, 6);
  if (six === 'GIF87a' || six === 'GIF89a') return 'gif';
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp';
  if (ascii(bytes, 4, 8) === 'ftyp' && HEIC_BRANDS.has(ascii(bytes, 8, 12))) return 'heic';
  let start = startsWith(bytes, [0xef, 0xbb, 0xbf]) ? 3 : 0;
  while (start < bytes.length && start < 256 && [0x20, 0x09, 0x0a, 0x0d].includes(bytes[start]!)) start += 1;
  if (ascii(bytes, start, start + 5) === '<?xml') return 'xml';
  return undefined;
}

/** A file as a tool takes it: its name, its content as base64 and, when the sender knows it, its MIME type. */
export interface FileInput {
  fileName: string;
  contentBase64: string;
  contentType?: string;
}

/** A tool's rules for a file: the largest size in bytes (decoded) and the types it accepts. */
export interface FileRules {
  maxBytes: number;
  types: readonly FileType[];
}

/** The outcome of decodeFileInput: the checked file, or a short message of our own that repeats none of the input. */
export type DecodedFile =
  | { ok: true; bytes: Uint8Array; contentType: FileContentType; fileName: string; sizeBytes: number }
  | { ok: false; message: string };

/** A character outside the standard base64 alphabet (RFC 4648): white space and URL-safe characters included. */
const NOT_BASE64 = /[^A-Za-z0-9+/]/;
/** The last character before `==` may carry no unused bits, nor the one before `=`: one encoding per file. */
const LAST_BEFORE_TWO_PADS = /[AQgw]$/;
const LAST_BEFORE_ONE_PAD = /[AEIMQUYcgkosw048]$/;

/** Strict base64: padded to a multiple of 4, the standard alphabet only, and no unused bits set. */
function isStrictBase64(base64: string): boolean {
  if (base64.length % 4 !== 0) return false;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const body = base64.slice(0, base64.length - padding);
  // A search for one bad character, not a pattern over the whole text: linear, whatever the size.
  if (NOT_BASE64.test(body)) return false;
  if (padding === 2) return LAST_BEFORE_TWO_PADS.test(body);
  if (padding === 1) return LAST_BEFORE_ONE_PAD.test(body);
  return true;
}

/** The decoded size of strict base64, from its length alone. */
function decodedLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

function checkRules(rules: FileRules): void {
  if (
    !rules ||
    !Number.isSafeInteger(rules.maxBytes) ||
    rules.maxBytes < 1 ||
    !Array.isArray(rules.types) ||
    rules.types.length === 0 ||
    !rules.types.every(isFileType)
  ) {
    throw new Error('File rules need a positive maxBytes and at least one known type.');
  }
}

/** The MIME type a sender gave, as a FileType, or undefined when it is none of them. */
function givenType(contentType: string): FileType | undefined {
  const base = contentType.split(';')[0]!.trim().toLowerCase();
  const direct = FILE_TYPE_NAMES.find(type => FILE_TYPES[type] === base);
  return direct ?? CONTENT_TYPE_ALIASES[base];
}

/**
 * Check and decode a file given as base64. In this order: the base64 is strict; the size, computed from its length
 * before anything is decoded, is within `rules.maxBytes`; the first bytes are one of `rules.types`; a given
 * `contentType` names the same type. The file name is made safe (safeFileName). The message of a refusal is a
 * short English text of our own and never repeats the content, the name or the given type.
 */
export function decodeFileInput(input: FileInput, rules: FileRules): DecodedFile {
  checkRules(rules);
  const value = (input && typeof input === 'object' ? input : {}) as Partial<Record<keyof FileInput, unknown>>;
  const base64 = value.contentBase64;
  if (typeof base64 !== 'string' || base64 === '') {
    return { ok: false, message: 'The file has no content: contentBase64 is empty.' };
  }
  // The size first, from the length alone, so an oversized file is refused before it is read any further.
  if (base64.length > Math.ceil(rules.maxBytes / 3) * 4) {
    return { ok: false, message: `The file is larger than the limit of ${rules.maxBytes} bytes.` };
  }
  if (!isStrictBase64(base64)) {
    return { ok: false, message: 'contentBase64 is not valid base64 (standard alphabet, padded, no white space).' };
  }
  const size = decodedLength(base64);
  if (size > rules.maxBytes) {
    return { ok: false, message: `The file is larger than the limit of ${rules.maxBytes} bytes.` };
  }
  if (size === 0) {
    return { ok: false, message: 'The file has no content: contentBase64 is empty.' };
  }
  const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
  const type = sniffFileType(bytes);
  if (type === undefined || !rules.types.includes(type)) {
    return { ok: false, message: `The file is not one of the accepted types: ${rules.types.join(', ')}.` };
  }
  if (value.contentType !== undefined && value.contentType !== null && value.contentType !== '') {
    if (typeof value.contentType !== 'string' || givenType(value.contentType) !== type) {
      return { ok: false, message: `The given contentType does not match the file, which is ${type}.` };
    }
  }
  return {
    ok: true,
    bytes,
    contentType: FILE_TYPES[type],
    fileName: safeFileName(value.fileName, `attachment.${EXTENSIONS[type]}`),
    sizeBytes: bytes.byteLength,
  };
}

/** Longest file name kept, in characters. */
export const MAX_FILE_NAME_LENGTH = 200;

/**
 * A plain file name: the last part of a path only, no control or direction-changing characters, at most 200
 * characters. When nothing usable is left (empty, `.`, `..`), the fallback, which must be a fixed text of ours.
 */
export function safeFileName(value: unknown, fallback = 'attachment'): string {
  const text = typeof value === 'string' ? value : '';
  const last = text.split(/[/\\]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = last.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '').trim();
  const cut = Array.from(cleaned).slice(0, MAX_FILE_NAME_LENGTH).join('').trim();
  return cut === '' || cut === '.' || cut === '..' ? fallback : cut;
}

/** The file a host is asked to make a link for (the `fileLinks` hook). */
export interface FileLinkRequest {
  /** The gateway name of the tool that shows the file (without the server's prefix); openFile takes the same. */
  tool: string;
  /** The file's ids in the system: 1 to 8 short, plain values (fileLinkIdsInForm). openFile takes the same. */
  ids: Record<string, string>;
  fileName: string;
  contentType: string;
  sizeBytes?: number;
}

/** The host's link: an absolute https URL and when it stops working (ISO 8601). */
export interface FileLinkResult {
  url: string;
  expiresAt: string;
}

/** Embedding-host hook: make a short-lived link that opens the file through the host (and the gateway's openFile). */
export type FileLinks = (file: FileLinkRequest) => Promise<FileLinkResult>;

/** The refusal of a tool that shows a file when the host has given no `fileLinks` hook (and on the MCP server). */
export const FILE_LINKS_UNAVAILABLE = 'File links are not available from this host.';
/** The host's answer was not an https link with an expiry. */
export const FILE_LINK_REFUSED = 'The host did not give a usable link for the file.';

/** At most this many ids per file, each a short, plain value. The same rule as the host's. */
export const MAX_FILE_LINK_IDS = 8;
export const FILE_LINK_ID = /^[A-Za-z0-9._:-]{1,100}$/;

/** The ids as a fresh plain object when they keep the rule (1 to 8, names and values FILE_LINK_ID), else undefined. */
export function fileLinkIdsInForm(ids: unknown): Record<string, string> | undefined {
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)) return undefined;
  const entries = Object.entries(ids as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_FILE_LINK_IDS) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!FILE_LINK_ID.test(name) || typeof value !== 'string' || !FILE_LINK_ID.test(value)) return undefined;
    out[name] = value;
  }
  return out;
}

/** An attachment in a tool's answer: what it is, and the host's link to open it. Never its bytes. */
export interface FileReference {
  fileName: string;
  contentType: string;
  sizeBytes?: number;
  url: string;
  expiresAt: string;
}

/** Whether the host's answer is an absolute https URL and an ISO 8601 time. */
function isUsableLink(link: unknown): link is FileLinkResult {
  if (!link || typeof link !== 'object') return false;
  const { url, expiresAt } = link as Partial<Record<keyof FileLinkResult, unknown>>;
  if (typeof url !== 'string' || typeof expiresAt !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The fixed form of an attachment in a tool's answer: `{ fileName, contentType, sizeBytes?, url, expiresAt }`. The
 * name is made safe, a size is kept only as a whole number of bytes, and a link that is not https with an ISO 8601
 * expiry is refused (throws FILE_LINK_REFUSED).
 */
export function fileReference(
  file: { fileName: string; contentType: string; sizeBytes?: number },
  link: FileLinkResult,
): FileReference {
  if (!isUsableLink(link)) throw new Error(FILE_LINK_REFUSED);
  const size = file.sizeBytes;
  return {
    fileName: safeFileName(file.fileName),
    contentType: typeof file.contentType === 'string' && file.contentType.trim() !== '' ? file.contentType.trim() : 'application/octet-stream',
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
    url: link.url,
    expiresAt: link.expiresAt,
  };
}

/** The largest image shown in an answer, in bytes: about 137 000 characters of base64, inside what AI apps take. */
export const MAX_INLINE_IMAGE_BYTES = 100 * 1024;

/** An image in an answer, in MCP content form: base64 JPEG or PNG. */
export interface InlineImage {
  type: 'image';
  data: string;
  mimeType: 'image/jpeg' | 'image/png';
}

/** A small JPEG or PNG (by its first bytes, at most MAX_INLINE_IMAGE_BYTES) as an image block, else undefined. */
export function inlineImage(bytes: Uint8Array): InlineImage | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES) return undefined;
  const type = sniffFileType(bytes);
  if (type !== 'jpeg' && type !== 'png') return undefined;
  return { type: 'image', data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'), mimeType: FILE_TYPES[type] };
}

/**
 * Read a stream up to `maxBytes`. Returns the bytes, or undefined when the stream is longer (the rest is cancelled
 * and not read).
 */
export async function readStreamUpTo(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Where the images of an answer travel next to its data (a symbol: JSON never carries it). */
const SHOWN_IMAGES = Symbol.for('mcp-server.shownImages');

/** The data with images to show next to it. The data itself, its JSON included, is unchanged. */
export function withImages<T extends object>(data: T, images: readonly InlineImage[]): T {
  if (images.length > 0) Object.defineProperty(data, SHOWN_IMAGES, { value: [...images], enumerable: false });
  return data;
}

/** The images to show next to an answer's data, or undefined when it has none. */
export function imagesOf(data: unknown): InlineImage[] | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const images = (data as Record<symbol, unknown>)[SHOWN_IMAGES];
  return Array.isArray(images) && images.length > 0 ? (images as InlineImage[]) : undefined;
}
