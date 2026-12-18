import { BatchRowNotSentError, errorStatus, rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError } from '../errors.js';
import type { UpstreamClient } from './client.js';
import { redactInScope } from './policy.js';

/**
 * Changes in batch for Billy (src/batch.ts). Billy's API has no batch endpoint that answers per row, so every row runs
 * as its row tool's own handler, one row at a time, a few at once (BATCH_CONCURRENCY): the same reads, the same
 * refusals and the same single write as one call of that tool.
 */

/** Our text for a row's error, redacted with the call's redactor. Never the input. */
export const describeRowError = (error: unknown): string => redactInScope(formatUnknownError(error));

/**
 * A row that ended before its write: nothing was sent for it, so it is `failed`. It keeps the HTTP status of a read that
 * failed (errorStatus reads `status`), so a 401, 403 or 429 on a read stops the rows not yet sent, as on a write.
 */
export class RowNotSentError extends BatchRowNotSentError {
  readonly status: number | undefined;

  constructor(message: string, status: number | undefined) {
    super(message);
    this.name = 'RowNotSentError';
    this.status = status;
  }
}

/**
 * Runs one row as its row tool's handler, on a view of the client whose write methods (POST, PUT, DELETE, upload) are
 * wrapped in rowWrite. Every handler batched here reads first (or not at all) and makes exactly one write, as its last
 * request:
 *
 * - an error before the write (a refusal, a record in the wrong state, a failed read) sent nothing: `failed`;
 * - the write itself refused with a 4xx other than 408: `failed` (rowWrite);
 * - anything else on or after the write (a timeout, a 5xx, an answer without the record): `unknown`.
 */
export async function sendRow<I>(
  client: UpstreamClient,
  handler: (client: UpstreamClient, input: I) => Promise<unknown>,
  item: I,
): Promise<unknown> {
  let written = false;
  const write = <T>(request: () => Promise<T>): Promise<T> => {
    written = true;
    return rowWrite(request());
  };
  const view: UpstreamClient = {
    get: (path, query) => client.get(path, query),
    post: (path, body, query) => write(() => client.post(path, body, query)),
    put: (path, body) => write(() => client.put(path, body)),
    delete: path => write(() => client.delete(path)),
    upload: (path, bytes, contentType, fileName, options) => write(() => client.upload(path, bytes, contentType, fileName, options)),
    openDownload: downloadUrl => client.openDownload(downloadUrl),
  };
  try {
    return await handler(view, item);
  } catch (error) {
    if (written) throw error;
    throw new RowNotSentError(describeRowError(error), errorStatus(error));
  }
}

/** Checks every row (`check`), then runs each as the row tool's handler, a few at a time, with one outcome per row. */
export async function runRows<I>(
  client: UpstreamClient,
  items: readonly I[],
  handler: (client: UpstreamClient, input: I) => Promise<unknown>,
  check: (item: I, index: number) => string | undefined,
): Promise<BatchOutcome> {
  return runBatch(items, {
    check,
    sendOne: item => sendRow(client, handler, item),
    describeError: describeRowError,
  });
}
