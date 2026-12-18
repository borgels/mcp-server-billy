/**
 * The vendor's own reason for refusing a call, for the caller only.
 *
 * An HTTP error otherwise carries nothing the upstream API wrote (src/errors.ts). The one exception is an answer that
 * proves the call was refused and nothing was done: HTTP 400 and 422 (VENDOR_MESSAGE_STATUSES). Without the vendor's
 * reason the caller only hears that the call failed and cannot put it right. For those two statuses the client reads
 * at most MAX_VENDOR_ERROR_BYTES of the answer and keeps only its message and the field messages ("field: message"),
 * cleaned and cut to MAX_VENDOR_MESSAGE_LENGTH characters:
 *
 * - the instance's secrets are redacted first (whole, from the whole text), then credential-shaped pairs, addresses (URLs,
 *   host names, IP addresses, file paths), e-mail addresses, long ids (UUIDs, hex values, long runs of letters and
 *   digits, nine digits or more), anything shaped like a personal number, stack traces and control characters;
 * - white space is folded and whole secrets redacted before anything is cut away; a word cut in two is dropped, and
 *   the message is cut to its length only after it is cleaned, so a cut secret can never slip through.
 *
 * The text goes on as `failure.vendorMessage` on a gateway error result and nowhere else: never in the error's own
 * message, an audit record or a log line. It is the vendor's text: a host passes it on as data, never as instructions.
 *
 * Shared by every server (scripts/sync-shared.mjs): no server-specific text belongs here.
 */

/** The statuses whose answer proves that the call was refused and nothing was done. Only these carry the message. */
export const VENDOR_MESSAGE_STATUSES: ReadonlySet<number> = new Set([400, 422]);

/** At most this much of an error answer is read; the rest is cancelled. */
export const MAX_VENDOR_ERROR_BYTES = 16 * 1024;

/** The longest message passed on, in characters. A validation message is a sentence or two. */
export const MAX_VENDOR_MESSAGE_LENGTH = 300;

/** At most this many field messages are passed on. */
const MAX_MESSAGES = 5;

const MARKER = '‹redacted›';

/** The keys a vendor's error object keeps its message under, in the order they are read. */
const MESSAGE_KEYS = ['message', 'Message', 'error_description', 'detail', 'title', 'error', 'msg', 'description', 'errorMessage', 'ErrorMessage'];

/** The keys a vendor keeps a list of field messages under. */
const LIST_KEYS = [
  'validationMessages',
  'validationErrors',
  'ValidationErrors',
  'fieldErrors',
  'errors',
  'Errors',
  'details',
  'issues',
  'violations',
  'Elements',
];

/** The keys a field message names its field under. */
const FIELD_KEYS = ['field', 'Field', 'path', 'property', 'propertyName', 'PropertyName', 'parameter', 'name', 'loc'];

/** Wrappers a vendor nests its error object in. */
const WRAPPER_KEYS = ['error', 'Error', 'body', 'response', 'data'];

/** A field name as it may be repeated: letters, digits, _, ., [] and -, as vendors write them. */
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.[\]-]{0,60}$/;

/** A credential written as name=value or name: value. */
const SECRET_ASSIGNED =
  /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|token|authorization|bearer|signature|session)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&)]+)/gi;
/** A login in a connection text (Pwd=..., User Id=...). Only with "=", so "username: must not be blank" keeps its words. */
const LOGIN_ASSIGNED = /\b(pwd|pass|passphrase|user\s?id|uid|user\s?name|user|login|credentials?|private_?key)(\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s,;&)]+)/gi;
/** "Bearer <value>" and "Basic <value>". */
const SCHEME_VALUE = /\b(Bearer|Basic)\s+[A-Za-z0-9+/._~-]{6,}=*/gi;
/** A URL of any scheme. */
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
/** A login written before a host without a scheme (name:password@host). */
const USERINFO = /(?<![\w.%+-])[^\s"'<>@/:]+:[^\s"'<>/]+@(?=[\w[])/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
/** A host with a path. */
const HOST_PATH = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s"'<>)]*/gi;
/** A host name on its own, ending in a common or an internal top-level domain. */
const HOST =
  /\b(?:[a-z0-9-]+\.)+(?:local|localdomain|localhost|internal|intern|lan|corp|home|test|example|invalid|com|net|org|info|biz|io|co|dk|no|se|fi|is|de|at|ch|nl|be|lu|fr|es|it|pt|eu|uk|ie|pl|cz|ee|lv|lt|gr|hu|ro|bg|hr|si|sk|ru|ua|tr|us|ca|mx|br|au|nz|za|jp|cn|in|gov|edu|mil|int|cloud|app|dev|ai|xyz|online|site|tech|me|tv)\b/gi;
/** A file path: with a file ending, under a system folder, on a Windows drive or on a network share. */
const FILE_PATH =
  /(?:\\\\[^\s"'<>\\]+(?:\\[^\s"'<>]*)?|\b[A-Za-z]:\\[^\s"'<>]+|(?<![\w.])\/(?:etc|var|srv|home|usr|opt|app|tmp|root|mnt|data|run|proc)\/[^\s"'<>]*|(?<![\w.])\/[\w.-]+(?:\/[\w.-]+)*\.(?:ya?ml|json|env|conf|cfg|ini|pem|key|crt|log|properties|xml|sql|sh|js|ts|py|java|cs|php|rb|go)\b)/g;
const IP = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g;
const IPV6 = /(?:\b[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b|(?:\b[0-9a-f]{1,4})?(?::[0-9a-f]{1,4})*::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?\b/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b(?:0x)?[0-9a-f]{16,}\b/gi;
/** A long run of letters and digits with both: a token, a key or an id. */
const MIXED = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}\b/g;
/** A JSON Web Token or another dotted token. */
const DOTTED_TOKEN = /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
/** Six digits and four more: the shape of a Danish personal number. */
const PERSONAL_NUMBER = /\b\d{6}-?\d{4}\b/g;
const DIGITS = /\b\d{9,}\b/g;
/** Control and direction characters, which could hide or reorder text. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
/** A line of a stack trace, or where one begins. */
const STACK_LINE = /^\s*(?:at\s+\S|File\s+"|Traceback\b|Caused by:|\.{3}\s*\d+\s+more\b|[\w$.]+(?:Exception|Error):\s*$)/;
/** A stack frame written inside a line: "at" and a dotted name, with or without its position in brackets. */
const INLINE_FRAME = /\bat\s+[A-Za-z_$][\w$<>]*(?:\.[A-Za-z_$][\w$<>]*)+(?:\s*\([^)]*\))?/g;
/** A source position (file.ts:12 or file.java:12:3). */
const SOURCE_POSITION = /\(?[\w./\\-]+\.(?:java|kt|cs|js|mjs|ts|py|rb|php|go):\d+(?::\d+)?\)?/g;

type Redact = (text: string) => string;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether an answer with this status carries the vendor's message. */
export function carriesVendorMessage(status: unknown): boolean {
  return typeof status === 'number' && VENDOR_MESSAGE_STATUSES.has(status);
}

/** The first message under a message key of an object. */
function messageOf(value: Record<string, unknown>, depth = 0): string | undefined {
  if (depth > 3) return undefined;
  for (const key of MESSAGE_KEYS) {
    const entry = value[key];
    if (typeof entry === 'string' && entry.trim() !== '') return entry;
    if (isRecord(entry)) {
      const inner = messageOf(entry, depth + 1);
      if (inner) return inner;
    }
  }
  return undefined;
}

/** The field a field message is about, when it is named plainly. */
function fieldOf(value: Record<string, unknown>): string | undefined {
  for (const key of FIELD_KEYS) {
    const entry = value[key];
    const name = Array.isArray(entry)
      ? entry.filter(part => typeof part === 'string' || typeof part === 'number').join('.')
      : entry;
    if (typeof name === 'string' && FIELD_NAME.test(name)) return name;
  }
  return undefined;
}

/** The field messages of an error object: "field: message", or the message alone. */
function fieldMessages(value: Record<string, unknown>, depth = 0): string[] {
  if (depth > 3) return [];
  for (const key of LIST_KEYS) {
    const list = value[key];
    if (Array.isArray(list)) {
      const out: string[] = [];
      for (const item of list.slice(0, MAX_MESSAGES)) {
        if (typeof item === 'string') out.push(item);
        else if (isRecord(item)) {
          const nested = messageOf(item) ?? fieldMessages(item, depth + 1)[0];
          const field = fieldOf(item);
          if (nested) out.push(field && !nested.startsWith(`${field}:`) ? `${field}: ${nested}` : nested);
        }
      }
      if (out.length > 0) return out;
    }
    if (isRecord(list)) {
      // { errors: { field: ["message"] } }, or a nested error object.
      const nested = fieldMessages(list, depth + 1);
      if (nested.length > 0) return nested;
      const out: string[] = [];
      for (const [field, entry] of Object.entries(list).slice(0, MAX_MESSAGES)) {
        const message = Array.isArray(entry) ? entry.find(item => typeof item === 'string') : entry;
        if (typeof message === 'string' && FIELD_NAME.test(field)) out.push(`${field}: ${message}`);
      }
      if (out.length > 0) return out;
    }
  }
  for (const key of WRAPPER_KEYS) {
    const entry = value[key];
    if (isRecord(entry)) {
      const nested = fieldMessages(entry, depth + 1);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

/** The parts of a structured error worth passing on: its message and its field messages, without repeats. */
function partsOfObject(value: Record<string, unknown>): string[] {
  const parts: string[] = [];
  const top = messageOf(value);
  if (top) parts.push(top);
  for (const message of fieldMessages(value)) if (!parts.includes(message)) parts.push(message);
  return parts;
}

/** The parts of an answer: a JSON error read as the object it is, a plain text as it is, an HTML page not at all. */
export function vendorMessageParts(body: unknown): string[] {
  if (isRecord(body)) return partsOfObject(body);
  if (Array.isArray(body)) {
    return body
      .slice(0, MAX_MESSAGES)
      .flatMap(item => (isRecord(item) ? partsOfObject(item) : typeof item === 'string' ? [item] : []));
  }
  if (typeof body !== 'string') return [];
  const trimmed = body.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return vendorMessageParts(JSON.parse(trimmed) as unknown);
    } catch {
      // Cut short or not JSON after all: a fragment of a structure is no message, and is never passed on as text.
      return [];
    }
  }
  // An HTML or XML page is no validation message.
  if (trimmed === '' || trimmed.startsWith('<')) return [];
  return [trimmed];
}

/** One part without a stack trace: the lines before the trace begins, without frames or source positions. */
function withoutTrace(part: string): string {
  const kept: string[] = [];
  for (const line of part.split(/\r?\n/)) {
    if (STACK_LINE.test(line)) break;
    kept.push(line.replace(SOURCE_POSITION, '').replace(INLINE_FRAME, ''));
  }
  return kept.join(' ');
}

/** The longest stretch of one part the patterns run over: far more than a validation message ever needs. */
const MAX_PART_LENGTH = 4000;

/**
 * One part made safe. Control characters and runs of white space are folded first, and the instance's whole secrets
 * redacted from the whole part, so nothing that is cut away can move a secret into the text that is kept. Only then is
 * the part cut to MAX_PART_LENGTH, at a space (a word cut in two is dropped: it could be the start of an address or a
 * secret), and only then do the patterns run, over that stretch alone.
 */
function clean(part: string, redact: Redact): string {
  // Redacted before the trace is taken out too: taking out a source position must never cut a secret in two.
  let text = redact(withoutTrace(redact(part)).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim());
  if (text.length > MAX_PART_LENGTH) {
    const stretch = text.slice(0, MAX_PART_LENGTH);
    const lastSpace = stretch.lastIndexOf(' ');
    text = lastSpace > 0 ? stretch.slice(0, lastSpace) : '';
  }
  return text
    .replace(SCHEME_VALUE, (_all, scheme: string) => `${scheme} ${MARKER}`)
    .replace(SECRET_ASSIGNED, (all, name: string, separator: string) =>
      all.endsWith(MARKER) ? all : `${name}${separator}${MARKER}`,
    )
    .replace(LOGIN_ASSIGNED, (all, name: string, separator: string) =>
      all.endsWith(MARKER) ? all : `${name}${separator}${MARKER}`,
    )
    .replace(ADDRESS, MARKER)
    .replace(USERINFO, `${MARKER}@`)
    .replace(EMAIL, MARKER)
    .replace(HOST_PATH, MARKER)
    .replace(FILE_PATH, MARKER)
    .replace(HOST, MARKER)
    .replace(IP, MARKER)
    .replace(IPV6, MARKER)
    .replace(UUID, MARKER)
    .replace(DOTTED_TOKEN, MARKER)
    .replace(HEX, MARKER)
    .replace(MIXED, MARKER)
    .replace(PERSONAL_NUMBER, MARKER)
    .replace(DIGITS, MARKER)
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A text cut to MAX_VENDOR_MESSAGE_LENGTH characters, with an ellipsis when it was longer. */
function cut(text: string): string {
  const chars = [...text];
  return chars.length > MAX_VENDOR_MESSAGE_LENGTH
    ? `${chars.slice(0, MAX_VENDOR_MESSAGE_LENGTH - 1).join('').trimEnd()}…`
    : text;
}

/**
 * The vendor's message in an error answer (parsed JSON or text), cleaned and cut short, or undefined when there is
 * none worth passing on. `redact` is the instance's redactor for what goes back to the caller (whole secrets only, as
 * everywhere else a result is redacted: redacting pieces would show the caller which pieces are part of a secret).
 */
export function vendorMessageFrom(body: unknown, redact: Redact): string | undefined {
  const parts: string[] = [];
  for (const part of vendorMessageParts(body)) {
    // A very long text is no validation message: only its beginning is read.
    const cleaned = clean(part, redact);
    if (cleaned !== '' && !parts.includes(cleaned)) parts.push(cleaned);
  }
  // A part with nothing left but what was taken out says nothing.
  const useful = parts.filter(part => part.split(MARKER).join('').replace(/[\s.,:;'"()[\]{}-]/g, '') !== '');
  if (useful.length === 0) return undefined;
  // Redacted once more after the parts are joined: a secret split between two parts must not come together whole.
  return cut(redact(useful.slice(0, MAX_MESSAGES + 1).join('. ').replace(/\.\s*\./g, '.')));
}

/**
 * The message as it may stand on a gateway error result, after the result's own redaction: a string for one of
 * VENDOR_MESSAGE_STATUSES, without control characters and cut short again; anything else is dropped.
 */
export function vendorMessageInForm(value: unknown, status: unknown): string | undefined {
  if (!carriesVendorMessage(status) || typeof value !== 'string') return undefined;
  const text = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return text === '' ? undefined : cut(text);
}

/**
 * A text read only in part, without its last word: the word may be cut in two, and the start of a secret, an address or
 * an id is not recognised as one. Everything after the last white space is dropped.
 */
export function withoutCutWord(text: string): string {
  const match = /\s(?=\S*$)/.exec(text);
  return match ? text.slice(0, match.index) : '';
}

/**
 * Read the vendor's message from an error answer with one of VENDOR_MESSAGE_STATUSES: at most MAX_VENDOR_ERROR_BYTES
 * of the body, the rest cancelled. Gives undefined for any other status (the body is then cancelled unread), and when
 * the body cannot be read or says nothing worth passing on.
 */
export async function readVendorMessage(response: Response, redact: Redact): Promise<string | undefined> {
  if (!carriesVendorMessage(response.status) || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = MAX_VENDOR_ERROR_BYTES - total;
      chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
      total += Math.min(value.byteLength, room);
      if (total >= MAX_VENDOR_ERROR_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder().decode(bytes);
    return vendorMessageFrom(total >= MAX_VENDOR_ERROR_BYTES ? withoutCutWord(text) : text, redact);
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
}
