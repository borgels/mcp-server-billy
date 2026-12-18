/** A MIME type in its plain form: `type/subtype`, lower case, no parameters. */
const MIME_TYPE = /^[a-z]+\/[a-z0-9.+-]+$/;

/**
 * A content type from Billy or its file storage, as `type/subtype` only: parameters (`; charset=...`) and white space
 * dropped, lower-cased. Anything else, or nothing, is `application/octet-stream`. Every type a file leaves this server
 * with passes here, so a header the host sets from it carries nothing else.
 */
export function plainContentType(value: unknown): string {
  const base = typeof value === 'string' ? (value.split(';')[0] ?? '').trim().toLowerCase() : '';
  return MIME_TYPE.test(base) ? base : 'application/octet-stream';
}
