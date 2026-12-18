import { Buffer } from 'node:buffer';
import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import { BillyHttpError, describeUrl, parseRetryAfterMs, requestIdFrom, SecretRedactor, UpstreamRedirectError } from '../errors.js';
import { carriesVendorMessage, MAX_VENDOR_ERROR_BYTES, vendorMessageFrom, withoutCutWord } from '../vendor-message.js';
import { USER_AGENT } from '../version.js';

export interface BillyClientOptions {
  /** access token. When omitted, read from BILLY_ACCESS_TOKEN in `credentialEnv`. */
  accessToken?: string;
  /** API base URL. When omitted, read from BILLY_BASE_URL in `credentialEnv`, else DEFAULT_BASE_URL. */
  baseUrl?: string;
  /**
   * Where omitted credentials (accessToken, baseUrl) are read from. Defaults to
   * process.env for the standalone server. The gateway passes `{}`, so an
   * embedded instance only ever uses the credentials it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout covering headers and body (default 30 s, env BILLY_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Maximum number of concurrent upstream requests from this client (default 4, env BILLY_MAX_CONCURRENCY). */
  maxConcurrency?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env BILLY_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts for idempotent GETs on 429/502/503/504 and transient network errors (default 3). */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 500 ms). */
  retryBaseDelayMs?: number;
  /**
   * Total time one call may spend waiting between retries (default 10 s). A
   * Retry-After that does not fit in the remaining budget is not waited for;
   * the response is returned to the caller instead.
   */
  retryBudgetMs?: number;
  /** Allow a base URL outside UPSTREAM_HOST_SUFFIXES (env BILLY_ALLOW_CUSTOM_BASE_URL=true). */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export type QueryValue = string | number | boolean | null | undefined;

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** Header that carries the access token (https://www.billy.dk/api, "Authentication"); error text redaction follows it. */
export const API_KEY_HEADER = 'X-Access-Token';

/**
 * Hosts the access token may be sent to (exact host match, no subdomains). Billy's API
 * documentation gives https://api.billysbilling.com/v2 as the endpoint and
 * uses api.billy.dk in one example. Loopback http is always allowed for
 * local mocks.
 */
export const UPSTREAM_HOST_SUFFIXES: readonly string[] = ['api.billysbilling.com', 'api.billy.dk'];

/** The endpoint from Billy's API documentation. */
export const DEFAULT_BASE_URL = 'https://api.billysbilling.com/v2';

/**
 * The only writes the client sends: method and path (relative to the base
 * URL). Anything else is refused before it is sent, whatever a tool or a
 * policy says. The only DELETEs are of one invoice or one bill, which the
 * tools send only after reading it and finding a draft that was never sent.
 */
export const ALLOWED_WRITES: ReadonlyArray<{ method: 'POST' | 'PUT' | 'DELETE'; path: RegExp }> = [
  { method: 'POST', path: /^\/contacts$/ },
  { method: 'PUT', path: /^\/contacts\/[^/]+$/ },
  { method: 'POST', path: /^\/products$/ },
  { method: 'PUT', path: /^\/products\/[^/]+$/ },
  { method: 'POST', path: /^\/invoices$/ },
  { method: 'PUT', path: /^\/invoices\/[^/]+$/ },
  { method: 'POST', path: /^\/bankPayments$/ },
  { method: 'POST', path: /^\/daybookTransactions$/ },
  { method: 'POST', path: /^\/bills$/ },
  { method: 'PUT', path: /^\/bills\/[^/]+$/ },
  { method: 'POST', path: /^\/files$/ },
  { method: 'POST', path: /^\/attachments$/ },
  { method: 'POST', path: /^\/invoices\/[^/]+\/emails$/ },
  { method: 'DELETE', path: /^\/invoices\/[^/]+$/ },
  { method: 'DELETE', path: /^\/bills\/[^/]+$/ },
];

/** The one path a file's bytes are uploaded to (POST /v2/files). */
const FILES_PATH = '/files';

/** A file's bytes as an upload's body, with its type and name. */
class RawBody {
  constructor(
    readonly bytes: Uint8Array,
    readonly contentType: UploadContentType,
    readonly fileName: string,
    readonly options: UploadOptions = {},
  ) {}
}

/** The file types an upload may have, by the Content-Type sent. */
export type UploadContentType = 'application/pdf' | 'image/png' | 'image/jpeg';

/**
 * Billy's own switches on an upload (https://www.billy.dk/api, "Uploading files"): `createAttachment` sends
 * `x-create-attachment: true`, so the file lands as an attachment with no owner (the inbox of documents waiting to
 * become a bill, an invoice or a daybook transaction); `scan` sends `x-should-scan: true`, so Billy reads the amounts,
 * currency and supplier from the document.
 */
export interface UploadOptions {
  readonly createAttachment?: boolean;
  readonly scan?: boolean;
}

/** A file from Billy's file storage: the body as it arrives, its type and, when the storage said, its size. */
export interface UpstreamStream {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  sizeBytes?: number;
}

/** The stream stops with this text when the bytes hold the whole access token (in any of its forms). */
export const STREAM_KEY_REFUSED = 'The file was stopped: its content matches the key of this instance.';
/** The stream stops with this text when the file storage stops sending or the connection fails. */
export const STREAM_FAILED = "The file could not be read to the end from Billy's file storage.";
/** A file's download address that is not an https address without credentials, or that sends us elsewhere. */
export const DOWNLOAD_REFUSED = "Refused: Billy gave the file's download address in a form this server does not open (only https, no redirects).";

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/** Largest delay accepted by Node timers. */
const MAX_TIMER_MS = 2_147_483_647;
/** Error codes (on `error.cause`) of connection-level failures worth retrying. */
/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The client as handed to tool handlers. Read-only tools get a view whose
 * non-GET methods throw (see readOnlyClient), so the write gate does not
 * depend on tool annotations alone.
 */
export interface UpstreamClient {
  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T>;
  post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  /** DELETE of one record (only the paths in ALLOWED_WRITES). */
  delete<T>(path: string): Promise<T>;
  /**
   * POST of a file's raw bytes (Billy's POST /v2/files): the body is the
   * file, the name goes in X-Filename. Only the paths in ALLOWED_WRITES.
   */
  upload<T>(path: string, bytes: Uint8Array, contentType: UploadContentType, fileName: string, options?: UploadOptions): Promise<T>;
  /**
   * GET a file from the download address Billy gave for it (a file's `downloadUrl`), as a stream. Only https, no
   * redirects; the access token goes only to the API's own origin. The address is never quoted anywhere.
   */
  openDownload(downloadUrl: string): Promise<UpstreamStream>;
}

/**
 * A view of the client that only allows GET. A read-only tool that needs a
 * POST (e.g. a search endpoint that takes a body) should get an explicit,
 * named method here rather than the full client.
 */
export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  const refuse = (method: string) => async () => {
    throw new Error(`Read-only tool ${toolName} attempted an upstream ${method}; refused.`);
  };
  return {
    get: (path, query) => client.get(path, query),
    post: refuse('POST'),
    put: refuse('PUT'),
    delete: refuse('DELETE'),
    upload: refuse('POST'),
    openDownload: downloadUrl => client.openDownload(downloadUrl),
  };
}

/**
 * Client for the upstream API. Authenticates with a single access token header.
 *
 * Redirects are never followed, so the key cannot be forwarded to another
 * origin. Idempotent GETs are retried with backoff on throttling, gateway
 * errors and transient network failures; other methods are never retried.
 * A missing access token or base URL only fails when a request is made, so the
 * tool list can be read without credentials.
 *
 * Each client owns a SecretRedactor holding its own key and key header;
 * errors raised by the client, and the audit and tool results of calls
 * made through it, are redacted with it.
 */
export class BillyClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  private readonly accessToken?: string;
  readonly baseUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly semaphore: Semaphore;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: BillyClientOptions = {}) {
    const credentialEnv = options.credentialEnv ?? process.env;
    this.accessToken = options.accessToken ?? readEnvString('BILLY_ACCESS_TOKEN', credentialEnv);
    this.redactor = new SecretRedactor().addHeader(API_KEY_HEADER).addSecret(this.accessToken);
    const baseUrl = options.baseUrl ?? readEnvString('BILLY_BASE_URL', credentialEnv) ?? DEFAULT_BASE_URL;
    {
      this.baseUrl = trimTrailingSlash(baseUrl);
      assertSafeBaseUrl(
        this.baseUrl,
        options.allowCustomBaseUrl ?? readEnvBoolean('BILLY_ALLOW_CUSTOM_BASE_URL', false),
      );
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'BILLY_TIMEOUT_MS', 30_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'BILLY_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.semaphore = new Semaphore(
      intOption('maxConcurrency', options.maxConcurrency, 'BILLY_MAX_CONCURRENCY', 4, 1, 64),
    );
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 500, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 10_000, 0, 600_000);
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  async get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('GET', this.buildUrl(path, query));
  }

  async post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('POST', this.buildUrl(path, query), body);
  }

  async put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PUT', this.buildUrl(path), body);
  }

  async delete<T>(path: string): Promise<T> {
    return this.request<T>('DELETE', this.buildUrl(path));
  }

  async upload<T>(path: string, bytes: Uint8Array, contentType: UploadContentType, fileName: string, options: UploadOptions = {}): Promise<T> {
    // The name goes in a header: only a plain name of printable ASCII, so nothing can be added to the request.
    if (!/^[A-Za-z0-9 ._()-]{1,100}$/.test(fileName)) {
      throw new Error('Refused: the file name must be letters, digits, spaces and . _ ( ) - only.');
    }
    return this.request<T>('POST', this.buildUrl(path), new RawBody(bytes, contentType, fileName, options));
  }

  /**
   * GET a file from its download address (a file's `downloadUrl`) as a stream, for a host that passes it on to a
   * person. Nothing is buffered and there is no size cap: the bytes go on as they arrive. Only an https address
   * without credentials is opened (loopback http only when the API itself is on loopback, for local mocks); the access
   * token is sent only when the address is on the API's own origin, never to a file storage elsewhere (the address
   * carries its own access). One attempt; the timeout covers the headers, and after that each chunk must arrive within
   * the same time, or the stream fails with STREAM_FAILED. A redirect is refused unread and never followed, and an
   * error status is a BillyHttpError naming only the origin. The stream fails with STREAM_KEY_REFUSED, before the
   * chunk that completes it is passed on, when the whole access token appears in the bytes. The address is never
   * quoted: not in an error, not in a result, not in an audit record.
   */
  async openDownload(downloadUrl: string): Promise<UpstreamStream> {
    const url = this.downloadAddress(downloadUrl);
    const sameOrigin = this.baseUrl !== undefined && url.origin === new URL(this.baseUrl).origin;
    const headers: Record<string, string> = sameOrigin
      ? { ...this.headers(), Accept: '*/*' }
      : { Accept: '*/*', 'User-Agent': USER_AGENT };
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      this.timeoutMs,
    );
    const release = await this.semaphore.acquire();
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), { method: 'GET', headers, redirect: 'manual', signal: controller.signal });
    } catch (error) {
      throw this.transportError('GET', url.origin, error);
    } finally {
      clearTimeout(timer);
      release();
    }
    if (isRedirect(response.status)) {
      await discardBody(response);
      throw new Error(DOWNLOAD_REFUSED);
    }
    if (!response.ok) {
      await discardBody(response);
      throw new BillyHttpError({
        status: response.status,
        url: url.origin,
        retryAfter: response.headers.get('retry-after') ?? undefined,
        requestId: requestIdFrom(response.headers),
      });
    }
    const declaredText = response.headers.get('content-length');
    const declared = declaredText === null ? Number.NaN : Number(declaredText);
    const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    return {
      body: guardedBody(response, controller, this.timeoutMs, this.redactor),
      contentType: this.redactor.matches(contentType) ? 'application/octet-stream' : contentType,
      ...(Number.isSafeInteger(declared) && declared >= 0 ? { sizeBytes: declared } : {}),
    };
  }

  /** The download address as a URL, when it is one this server opens; else DOWNLOAD_REFUSED. */
  private downloadAddress(downloadUrl: string): URL {
    let url: URL;
    try {
      url = new URL(downloadUrl);
    } catch {
      throw new Error(DOWNLOAD_REFUSED);
    }
    if (url.username !== '' || url.password !== '') throw new Error(DOWNLOAD_REFUSED);
    if (url.protocol === 'https:') return url;
    // Plain http only to loopback, and only when the API itself is a local mock on loopback.
    const apiOnLoopback = this.baseUrl !== undefined && isLocalHost(new URL(this.baseUrl).hostname);
    if (url.protocol === 'http:' && apiOnLoopback && isLocalHost(url.hostname)) return url;
    throw new Error(DOWNLOAD_REFUSED);
  }

  buildUrl(path: string, query?: Record<string, QueryValue>): string {
    if (!this.baseUrl) {
      throw new Error('Missing BILLY_BASE_URL. Set it in the MCP server environment.');
    }
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') {
        continue;
      }
      url.searchParams.set(key, String(value));
    }

    return url.toString();
  }

  private headers(): Record<string, string> {
    if (!this.accessToken) {
      throw new Error('Missing BILLY_ACCESS_TOKEN. Set it in the MCP server environment.');
    }
    return {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      [API_KEY_HEADER]: this.accessToken,
    };
  }

  private async request<T>(method: HttpMethod, url: string, body?: unknown | RawBody): Promise<T> {
    if (method !== 'GET') {
      // The fixed list of writes: anything else is refused before the token is put in a header.
      const path = new URL(url).pathname.slice(new URL(`${this.baseUrl}/`).pathname.length - 1);
      if (!ALLOWED_WRITES.some(entry => entry.method === method && entry.path.test(path))) {
        throw new Error(`Refused: ${method} to that Billy path is not among the writes this server sends.`);
      }
      // A file's bytes go only to /files, and /files takes only a file's bytes.
      if ((body instanceof RawBody) !== (path === FILES_PATH)) {
        throw new Error('Refused: a file is uploaded only to /files, and only a file is sent there.');
      }
    }
    const headers = this.headers();
    const init: RequestInit = { method, headers };
    if (body instanceof RawBody) {
      headers['Content-Type'] = body.contentType;
      headers['X-Filename'] = body.fileName;
      if (body.options.createAttachment === true) headers['x-create-attachment'] = 'true';
      if (body.options.scan === true) headers['x-should-scan'] = 'true';
      init.body = body.bytes as unknown as RequestInit['body'];
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    return this.execute(method, url, init, async response => {
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response, method, url)), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }

      if (!response.ok) {
        // The body is the vendor's text: it is never read into an error's message, a result or an audit record. Only a
        // refusal that proves nothing was done (400, 422) keeps Billy's message, cleaned, for the caller alone
        // (src/vendor-message.ts); any other body is cancelled unread.
        const vendorMessage = await readBillyVendorMessage(response, text => this.redactor.redact(text));
        throw new BillyHttpError({
          status: response.status,
          url: describeUrl(url),
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
          ...(vendorMessage === undefined ? {} : { vendorMessage }),
        });
      }

      return (await readResponseBody(response, this.maxResponseBytes)) as T;
    });
  }

  /**
   * Run one logical request: limit concurrency, apply the timeout, and retry
   * idempotent GETs on retryable statuses and transient network errors
   * within the retry budget. `handle` runs while the concurrency slot is
   * held, so body reads count against it.
   */
  private async execute<R>(
    method: HttpMethod,
    url: string,
    init: RequestInit,
    handle: (response: Response) => Promise<R>,
  ): Promise<R> {
    const maxAttempts = method === 'GET' ? this.maxAttempts : 1;
    let slept = 0;

    for (let attempt = 1; ; attempt += 1) {
      const canRetry = attempt < maxAttempts;
      let delayMs: number | undefined;
      const release = await this.semaphore.acquire();
      try {
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response | undefined;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          delayMs = canRetry && isTransientNetworkError(error) ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) {
            throw this.transportError(method, url, error);
          }
        }

        if (response) {
          if (canRetry && RETRYABLE_STATUS.has(response.status)) {
            delayMs = this.retryDelay(attempt, parseRetryAfterMs(response.headers.get('retry-after')), slept);
          }
          if (delayMs === undefined) {
            try {
              return await handle(response);
            } catch (error) {
              // Failures while reading the body surface as raw fetch errors.
              if (isTimeoutError(error)) {
                throw this.transportError(method, url, error);
              }
              if (!isTransientNetworkError(error)) {
                throw error;
              }
              delayMs = canRetry ? this.retryDelay(attempt, undefined, slept) : undefined;
              if (delayMs === undefined) {
                throw this.transportError(method, url, error);
              }
            }
          }
          await discardBody(response);
        }
      } finally {
        release();
      }
      // Wait outside the concurrency slot.
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  /**
   * Delay before the next attempt: exponential backoff with jitter, or the
   * server's Retry-After if longer. Undefined when the wait would exceed the
   * remaining retry budget (the caller then gives up).
   */
  private retryDelay(attempt: number, retryAfterMs: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfterMs ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  // Our own words with the method only: the address is configuration and is not quoted.
  private transportError(method: HttpMethod, _url: string, error: unknown): Error {
    if (isTimeoutError(error)) {
      return new Error(this.redactor.redact(`Billy API request timed out after ${this.timeoutMs} ms (${method}).`));
    }
    // Only a system error code (ECONNREFUSED, ENOTFOUND, ...) from the cause, never its message.
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    return new Error(this.redactor.redact(`Network error calling the Billy API (${method})${shown}.`), { cause: error });
  }
}

/** Option value if given (validated), else the environment variable (if any), else the default. */
function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      // The value is not quoted: an option may hold a secret put there by mistake.
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next(); // hand the slot over directly
      } else {
        this.active -= 1;
      }
    };
  }
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The redirect's Location is the vendor's text and is never quoted; only the status and our own request. */
function redirectRefusedMessage(response: Response, method: HttpMethod, _url: string): string {
  return (
    `Billy API responded with a redirect (HTTP ${response.status}) for ${method}; ` +
    'redirects are not followed. Check BILLY_BASE_URL.'
  );
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** fetch reports connection failures as TypeError with a coded cause; only those are retried. */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) {
    return [];
  }
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') {
    codes.push(code);
  }
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      codes.push(...causeCodes(entry, depth + 1));
    }
  }
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

/** Read at most `limit` bytes of the body; cancels the rest and reports whether it was longer. */
async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

/** At most this many of Billy's field messages are read from validationErrors. */
const MAX_BILLY_FIELD_MESSAGES = 5;

/** Keys in Billy's validationErrors that only group the fields of a record, and are no part of a field's name. */
const BILLY_GROUP_KEYS: ReadonlySet<string> = new Set(['attributes', 'records']);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The field messages under Billy's validationErrors: a field message as text, or an object with its errorMessage. */
function billyFieldMessages(value: unknown, path: readonly string[], out: Array<{ field?: string; message: string }>, depth = 0): void {
  if (depth > 6 || out.length >= MAX_BILLY_FIELD_MESSAGES) return;
  const field = path.length > 0 ? path.join('.') : undefined;
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push({ ...(field === undefined ? {} : { field }), message: value });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, MAX_BILLY_FIELD_MESSAGES)) billyFieldMessages(item, path, out, depth + 1);
    return;
  }
  if (!isPlainRecord(value)) return;
  if (typeof value.errorMessage === 'string') {
    if (value.errorMessage.trim() !== '') out.push({ ...(field === undefined ? {} : { field }), message: value.errorMessage });
    return;
  }
  for (const [key, entry] of Object.entries(value).slice(0, 20)) {
    if (key === 'errorCode') continue;
    billyFieldMessages(entry, BILLY_GROUP_KEYS.has(key) ? path : [...path, key], out, depth + 1);
  }
}

/**
 * Billy's error answer ({ errorCode, errorMessage, validationErrors }) in the common form the shared reader knows
 * ({ message, errors: [{ field, message }] }). validationErrors names the fields by record and attribute, as
 * { invoice: { attributes: { entryDate: { errorCode, errorMessage } } } } or { fileName: "message" }; the field is
 * named by its path without the grouping keys (invoice.entryDate). errorCode is never kept. Any other answer is
 * passed on as it is.
 */
export function billyErrorForm(body: unknown): unknown {
  if (!isPlainRecord(body)) return body;
  const message = typeof body.errorMessage === 'string' && body.errorMessage.trim() !== '' ? body.errorMessage : undefined;
  const errors: Array<{ field?: string; message: string }> = [];
  if (body.validationErrors !== undefined) billyFieldMessages(body.validationErrors, [], errors);
  if (message === undefined && errors.length === 0) return body;
  return { ...(message === undefined ? {} : { message }), ...(errors.length === 0 ? {} : { errors }) };
}

/**
 * Read Billy's message from an error answer with one of the statuses that carry one (400, 422): at most
 * MAX_VENDOR_ERROR_BYTES of the body, the rest cancelled, in Billy's own form (billyErrorForm), cleaned and cut short
 * by the shared reader (vendorMessageFrom). Any other body is cancelled unread. Never throws: a body that cannot be
 * read gives undefined, so a refusal is never retried because of it.
 */
async function readBillyVendorMessage(response: Response, redact: (text: string) => string): Promise<string | undefined> {
  if (!carriesVendorMessage(response.status) || !response.body) {
    await discardBody(response);
    return undefined;
  }
  try {
    const { bytes, exceeded } = await readUpTo(response, MAX_VENDOR_ERROR_BYTES);
    // An answer read only in part loses its last word: it may be the start of a secret, cut in two.
    const decoded = new TextDecoder().decode(bytes);
    const text = (exceeded ? withoutCutWord(decoded) : decoded).trim();
    if (!text.startsWith('{') && !text.startsWith('[')) return vendorMessageFrom(text, redact);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      // Cut short or not JSON after all: a fragment of a structure is no message.
      return undefined;
    }
    return vendorMessageFrom(billyErrorForm(parsed), redact);
  } catch {
    await discardBody(response);
    return undefined;
  }
}

/**
 * The body of a download, passed on chunk by chunk: each chunk must arrive within `timeoutMs`, and the stream stops
 * (STREAM_KEY_REFUSED) before a chunk is passed on when the bytes so far, as Latin-1 text, hold a whole secret of the
 * instance. The token is printable ASCII, so its bytes are the same in every ASCII-based encoding. A file that only
 * shares some bytes with the token is passed on as it came.
 */
function guardedBody(
  response: Response,
  controller: AbortController,
  timeoutMs: number,
  redactor: SecretRedactor,
): ReadableStream<Uint8Array> {
  const reader = response.body?.getReader();
  const lookBack = redactor.longestSecretLength();
  let tail = '';
  const stop = (out: { error(reason?: unknown): void }, text: string) => {
    controller.abort();
    reader?.cancel().catch(() => undefined);
    out.error(new Error(text));
  };
  return new ReadableStream<Uint8Array>({
    async pull(out) {
      if (!reader) {
        out.close();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(STREAM_FAILED)), timeoutMs);
          }),
        ]);
        if (next.done) {
          out.close();
          return;
        }
        const chunk = next.value;
        const text = tail + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1');
        if (redactor.holdsWholeSecret(text)) {
          stop(out, STREAM_KEY_REFUSED);
          return;
        }
        tail = lookBack > 0 ? text.slice(-lookBack) : '';
        out.enqueue(chunk);
      } catch {
        stop(out, STREAM_FAILED);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel() {
      controller.abort();
      return reader?.cancel().catch(() => undefined);
    },
  });
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/** Successful bodies are read up to maxBytes; a larger response is an error, not a truncated result. */
async function readResponseBody(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`Billy API response of ${declared} bytes exceeds the ${maxBytes} byte limit (BILLY_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    // A timeout or a dropped connection goes on to execute(), which reports it as a transport error. Anything else
    // thrown while reading the body is replaced by a fixed text: its message is not ours.
    if (isTimeoutError(error) || isTransientNetworkError(error)) {
      throw error;
    }
    throw new Error('The Billy API response could not be read.');
  }
  const { bytes, exceeded } = read;
  if (exceeded) {
    throw new Error(`Billy API response exceeds the ${maxBytes} byte limit (BILLY_MAX_RESPONSE_BYTES).`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function assertSafeBaseUrl(baseUrl: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError('BILLY_BASE_URL is not a valid URL.');
  }

  if (parsed.username || parsed.password || baseUrl.includes('?') || baseUrl.includes('#')) {
    throw new ConfigError('BILLY_BASE_URL must not contain credentials, a query string or a fragment.');
  }

  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return;
  }

  if (parsed.protocol !== 'https:') {
    throw new ConfigError(
      // The scheme is not quoted: it is part of a configuration value.
      'Refusing to send the access token over a scheme other than https://. Use https:// (loopback http:// is allowed for local mocks).',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (
    UPSTREAM_HOST_SUFFIXES.length === 0 ||
    allowCustomHost ||
    UPSTREAM_HOST_SUFFIXES.some(suffix => host === suffix)
  ) {
    return;
  }

  // The host is not quoted: it is a configuration value.
  throw new ConfigError(
    `Refusing to send the access token to that host: BILLY_BASE_URL must be on ${UPSTREAM_HOST_SUFFIXES.join(', ')}. ` +
      'Set BILLY_ALLOW_CUSTOM_BASE_URL=true to allow another host.',
  );
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
