# Changelog

## 0.9.0

Files in and out, the same way as every server (`src/attachments.ts`, shared
from the template 0.10.0). Against answers shaped as Billy's API documentation
shows them; not tried against a live company.

- `billy_attach_bill_file` checks the file with `decodeFileInput`: strict
  base64 (a `data:` prefix is refused), at most 10 MB judged from the length
  before it is decoded, the type from the first bytes (PDF, PNG or JPEG), and a
  new optional `contentType` that must name the same type. The fields are the
  same as before. The name no longer has to be plain ASCII with a matching
  ending: the name sent in `X-Filename` is made plain (other characters become
  `_`, at most 100 characters) and gets the ending of the file's type.
- New: `billy_attach_invoice_file` (a file on a sales invoice or credit note)
  and `billy_attach_daybook_transaction_file` (the voucher on a daybook
  transaction), both refusing a voided record, and `billy_upload_inbox_file`
  (a file in the inbox, `x-create-attachment`, read by Billy with
  `x-should-scan` unless `scan` is false).
- New: `billy_list_attachments` (the files of a bill, an invoice or a daybook
  transaction, or the inbox with `unhandled`) and `billy_get_attachment_file`
  (a short-lived link from the host's `fileLinks`, with a small JPEG or PNG
  shown as an image in `shown`). `gateway.openFile` streams the file from
  Billy's download address: only https, no redirects, the access token only
  to the API's own origin, and the stream stopped if it holds the token.
  Billy's download address and the bytes are never in an answer.
- The four tools that take a file carry the catalog mark `file`
  (`GatewayFileField`). A content type that leaves the server is
  `type/subtype` only (`src/billy/content-type.ts`).
- The audit no longer keeps a hash of a file name: no file, name or type is
  audited. `attachmentId` and `daybookTransactionId` are audited as record
  pseudonyms.
- No tool deletes an attachment or a file.
- Shared files synced from the template 0.10.0 (`src/attachments.ts`,
  `src/functions.ts`, CI and release workflows, the conformance test). The
  weekly rebuild comment keeps `node:26-alpine`, the image this server uses.

## 0.8.0

- Billy's message on a refusal (`src/vendor-message.ts`, shared with every
  server): for HTTP 400 and 422 only, the answers that prove the call was
  refused and nothing was done, the client reads at most 16 KB of the answer
  and keeps Billy's message and field names (`field: message`). Billy's own
  form (`errorMessage`, and `validationErrors` by record and attribute) is
  read into the common form first, so a field is named as
  `invoice.entryDate`; `errorCode` is never kept. The message is cleaned of
  the access token (whole and in pieces, as every Billy result is, from the
  whole text before anything is cut away), credentials, addresses, e-mail
  addresses, long ids, personal numbers, stack traces and control
  characters, and cut to 300 characters after it is cleaned.
- A gateway error result carries it as `failure.vendorMessage`, so the
  caller can put the call right. It is never in the error text, an audit
  record or a log line, and never read for any other status. On the error
  it is not enumerable, so it is not there when the error is serialised or
  printed. A refusal is still never retried.
- New `test/vendor-message.test.ts`; `test/gateway-failure.test.ts` covers
  Billy's validation errors, a message that is cleaned, other statuses and the
  audit.

## 0.7.0

Overviews in a fixed answer form (MCP `outputSchema`), in the same form as the
matching tools of the other accounting servers, so a host can draw the same
card from each. Against answers shaped as Billy's API documentation shows them;
not tried against a live company.

- New read tool `overdue_by_customer`: who owes us money. The approved, unpaid
  invoices due before today in Denmark, summed per customer (the customer's
  number and name, what is left to pay, the number of invoices, the oldest due
  date and days overdue), largest first, at most `limit` (default 10, at most
  50); totals for all customers, and the amount by age (1-30, 31-60, 61-90,
  over 90 days).
- New read tool `key_figures`: `invoicesNow` (unpaid and overdue in all,
  including VAT, with counts). Billy's API has no report of turnover or result,
  so no figures for a period are given.
- New read tool `bills_due`: the approved, unpaid bills due from `fromDate`
  (default today) to `toDate` (default the Sunday that ends the week, at most
  31 days), per day for every day in the span, and the largest with the
  supplier's number and name.
- Amounts are Billy's `balance` (after part payments and credit notes) in the
  company's base currency, rounded to two decimals; a document in another
  currency is never converted, but counted in `notInBaseCurrency`. At most 20
  pages of 1000 are read, and `complete` is true only when the whole list came
  on one page: Billy's API gives no snapshot, so a list read over several pages
  may have changed between them (a document seen twice is counted once). `complete` is also
  false when a document has no state, balance, currency or due date (it is never read
  as nothing owed), when a document has no customer or supplier (each is then
  counted on its own, never merged), or when the base currency is unknown and
  documents were left out. Every open document is read and filtered by date
  here, so one without a due date is not hidden by a filter at Billy. Without a
  page count, reading goes on past a full page; an empty page before the page
  count ends, or an answer for another page, gives `complete: false`. Nothing
  is kept between calls.
- A figure that is not known is never 0: in `key_figures` it is `null`
  (unpaid when an open invoice has no balance, overdue also when one has no
  due date), and without a base currency `overdue_by_customer` and
  `bills_due` refuse instead of showing 0.
- `outputSchema` on these three tools in the catalog, on the gateway and on
  the stdio and HTTP servers; every successful answer is `structuredContent`
  in that form (the text holds the same JSON). An answer that no longer fits
  its form after redaction (a value shared a piece with the key) is withheld
  whole, on both. Without a page count, the page size and total Billy gives
  decide whether more pages follow.

## 0.6.0

Changes in batch (#25), with `src/batch.ts` from the server template: one call
changes many rows.

- New write tools `register_payments`, `approve_invoices`, `send_invoices`,
  `approve_bills`, `create_daybook_transactions`, `update_products`,
  `create_contacts` and `update_contacts` take `items`, 1 to 200 rows, each
  with the input of `register_payment`, `approve_invoice`, `send_invoice`,
  `approve_bill`, `create_daybook_transaction`, `update_product`,
  `create_contact` or `update_contact`, and run every row as that tool: the
  same reads, refusals and single write. Same risk level and annotations as
  the row tool, off until writes are enabled, and off whenever the row tool
  is turned off (the host's `disabledTools` or `BILLY_DISABLED_TOOLS`).
- Every row is checked before anything is sent (the schema, the row tool's own
  check, and no two rows on the same record); one bad row and nothing is sent,
  and the error names the row (`items[3]`). Billy has no batch endpoint, so the
  rows then go one at a time, at most 4 at once. After a 401, 403 or 429 (on a
  row's read or its write) no more rows are sent.
- The answer has one outcome per row: `ok`, `failed` (certainly not carried
  out: refused or failed before its write, or the write refused with a 4xx
  other than 408) or `unknown` (a timeout, a 3xx, 408 or 5xx on the write, or
  an answer without the record after it: may have been carried out). Only a
  batch in which every row failed is an error. A withheld batch result says
  that its rows may have been carried out.
- Catalog: `batch: { itemsField: 'items', maxItems, rowTool, itemLogFields }`
  on a batch tool (`itemLogFields` are the row tool's own `logFields`), and
  `resolveBillyBatchChange` (or `gateway.resolveBatchChange`) with each row's
  values, so a host can log every row before the call. The audit has one
  record per call with the number of rows and the counts per outcome.

## 0.5.0

Credit an approved invoice and change a draft invoice (#20), after Billy's API
documentation (https://www.billy.dk/api: the invoices and invoiceLines
resources, "Updating a record"). Not tried against a live company.

- `create_credit_note`: a credit note as a draft for an approved invoice,
  whole or for chosen lines (each at most the quantity and unit price on the
  invoice): `POST /invoices` with `type: "creditNote"` and
  `creditedInvoiceId`. The documentation names the type only as "an invoice
  or a credit note" without its literal values; `creditNote` is assumed.
  Refused unless the source is an approved, ordinary invoice; a whole credit
  is refused when a credit note that is not voided already exists (every page
  of the invoice's credit notes is read; more than 5000 is refused). Payment
  terms are copied as `paymentTermsMode` and `paymentTermsDays`. Approve it
  with `approve_invoice` and e-mail it with `send_invoice`, unchanged.
- `update_invoice_draft`: change a draft invoice's date, payment terms, VAT
  mode, message or lines with `PUT /invoices/{id}`, read just before; anything
  but an ordinary draft is refused. The customer is not changed: the
  documentation marks `contact` immutable. The documentation also says of
  `entryDate` and `lines` that they "must not be set if the invoice has already
  been created", while marking neither immutable and describing how lines
  given on an update replace the existing ones; they are sent, and Billy's
  status is returned if it refuses them.
- No new write: both use `POST /invoices` and `PUT /invoices/{id}`, already in
  the client's fixed list. Both are `write` and move no money.

## 0.4.1

- Licensor and copyright holder corrected to Borgels Services ApS in `LICENSE`,
  `NOTICE` and `CONTRIBUTING.md`. The license is unchanged (FSL-1.1-ALv2).

## 0.4.0

- License changed from Apache-2.0 to the Functional Source License, Version 1.1,
  ALv2 Future License (FSL-1.1-ALv2). You may read, run, modify and use the code
  internally and contribute changes; offering it as a competing commercial
  product or service is not allowed. Each version becomes Apache-2.0 two years
  after its release. Versions released before 0.4.0 remain under Apache-2.0
  (see `NOTICE`).

## 0.3.0

- Gateway error results carry failure metadata: when the upstream API
  answered with an HTTP error (or a redirect, which is refused), the result has `failure: { httpStatus,
  requestId? }`, so a host can count failures by status without reading
  their text. `requestId` is the vendor's own id from a response header
  (`REQUEST_ID_HEADERS`, the vendor's documented header first), kept only
  when it is a hex id of 8 to 64 characters (one run of hex digits,
  or groups of four or more joined by single hyphens, as in a UUID) and does not hold the
  shape of a personal number. It is checked again after redaction, so an id
  that shared a piece with the key is dropped. Never the body, the vendor's
  error code or message. The shared helpers are in `src/errors.ts`
  (`vendorRequestId`, `requestIdFrom`, `failureMetadata`).

## 0.2.1

- `register_payment` is no longer marked `requiresConfirmation`. It records a
  payment in the books and moves no money, so a host carries it out as its
  role allows, like any other write. The mark is meant for a call that moves
  money, and no tool here does; `requiresConfirmation` is now false for every
  tool. Nothing else changes: the same checks before the payment is
  registered, and the same `change` with `movesMoney: false`.

## 0.2.0

Bookkeeper's everyday work (#9), after Billy's API documentation
(https://www.billy.dk/api: "Creating and using attachments", "Sending emails
for invoices", "Deleting a record", and the bills, billLines, files,
attachments and contactPersons resources). Not tried against a live company.

- `create_draft_bill`: a bill (purchase voucher) as a draft, with lines of
  account, VAT rate, text and amount.
- `attach_bill_file`: the supplier's invoice or a receipt (PDF, PNG, JPEG, at
  most 10 MB, base64) to a bill that is not voided: `POST /files` with the raw
  bytes, then `POST /attachments` with `ownerReference: bill:<id>`. The type
  is read from the file's first bytes; the name is plain ASCII and its ending
  must match. Only `/files` takes a file's bytes, and only a file is sent
  there. The download address and the file name are never returned.
- `approve_bill`: approve (book) a draft bill; anything else is refused.
- `create_draft_bill` sends no `paymentDate` or `paymentAccount` (a bill paid
  at once); the documentation marks `paymentDate` required, as it marks fields
  Billy fills itself. Not tried against a live company.
- `send_invoice`: e-mail an approved invoice to a contact person of its
  customer who has an e-mail address. Not an e-invoice.
- `delete_draft_invoice` and `delete_draft_bill`: only a draft that was never
  approved or sent (an invoice's sent state exactly `unsent`), read first; Billy's answer must name the record under
  `meta.deletedRecords`. The client's only DELETEs are these two paths. In the
  gateway they are ordinary writes (`riskLevel: write`, a new optional
  `riskLevel` on a tool definition); their MCP annotations say
  `destructiveHint`.
- `change` actions `send`, `attach`, `delete` and the record `bill`; the
  e-mail's subject and the file name are hashed in the server's own audit, the
  contact person's id is a pseudonym, and the file and the e-mail's text are
  never logged.

## 0.1.0

First version, built from `mcp-server-template` after Billy's public API
documentation (https://www.billy.dk/api, API v2).

- Access with one company's access token (`X-Access-Token`), only to
  `api.billysbilling.com` and `api.billy.dk`. One gateway instance per
  company; the token is never read from the environment by a gateway.
- Read tools: connection check, company details (without subscription, card
  and bank fields), contacts, products, invoices, bills, chart of accounts
  (bank numbers as the last four characters), postings, daybooks and their
  transactions, VAT rates.
- Write tools, off by default: create and update contacts and products,
  create a draft invoice, approve a draft invoice, register a payment of an
  invoice or a bill in the books (no money moves; refused above the balance,
  for a paid or unapproved invoice or bill, a non-payment account or another
  currency), and put a draft transaction in a daybook.
- No DELETE, no sending of invoices (e-mail or e-invoice), no changes to the
  chart of accounts, VAT rates, the company or bank details: the client
  sends only a fixed list of writes.
- Gateway catalog with `requiresConfirmation` (register_payment) and
  `change` per write tool, and `resolveBillyChange` for a host that logs a
  change before it is sent.
- After review: the standalone MCP server redacts results like the
  gateway; payment registrations are serialised per company and document,
  refuse credit notes, non-positive balances and unknown currencies; rejected
  calls are audited with fixed codes and known field names only; the change
  resolution runs the tool's own checks (`gateway.resolveChange` also drops
  values holding the token); exact host match; answers without the
  documented root key or changed record are errors; a draft invoice takes
  currency and payment terms explicitly.
- After the second review: payment registrations are serialised per company
  (its Billy id from `GET /organization`) and document, whatever token or
  host the call uses, and the document must carry that company id; a bill
  must have type `bill` and credit no other bill; records must have an id and
  a list with an invalid entry is refused whole; `create_contact` requires
  `paymentTermsDays`.
- After the third review: a record must have the id asked for; an object
  where a value should be, or an embedded entry that is not a record,
  refuses the answer; the audit keeps the caller only as a pseudonym
  (`policy.pseudonymKey`).
- After the fourth review: the request id is kept only as a pseudonym too,
  and the pseudonym key is redacted like the access token. An embedded list
  (lines, contact persons, prices) that is there but is not a list refuses
  the answer instead of being left out, and every field passed on must have
  the type of Billy's property tables (amounts and counts numbers, flags
  booleans, the rest strings; null allowed).
- After the fifth review: the pseudonym key is at least 32 characters or
  bytes, admitted like the access token, and known to the error guard before
  anything is validated; integer fields must be whole numbers; records read
  to the end (products with their prices) are checked before they are
  filtered or cut at the limit; registering the pseudonym key cannot throw
  (text that is not valid UTF-16 included); record ids are logged in
  the audit only as pseudonyms.
- Not yet run against a live Billy company: the tests use answers shaped as
  the documentation shows them.
