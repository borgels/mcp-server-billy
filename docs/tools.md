# Tools

Every tool the server offers.

- No tool deletes anything approved, booked or sent, or any attachment, sends an e-invoice, moves money, or changes the chart of accounts, VAT rates, the company's details, users or bank details. The client sends only a fixed list of writes; its only DELETEs are of one invoice or one bill, sent after the tool has read it and found a draft that was never approved or sent.

Reads (on by default):

| Tool | Purpose |
|---|---|
| `billy_check_connection` | Check the token; returns the company id and name. |
| `billy_get_organization` | The company's details: name, address, CVR number, base currency, fiscal year, VAT period. Subscription, card and bank fields are left out. |
| `billy_list_contacts` | Customers and suppliers, filtered by kind and text. |
| `billy_get_contact` | One contact with its contact persons. The customer portal access code is left out. |
| `billy_list_products` / `billy_get_product` | Products with prices per currency. |
| `billy_list_invoices` / `billy_get_invoice` | Invoices and credit notes, with Billy's documented filters; one with its lines. |
| `billy_list_bills` / `billy_get_bill` | Bills from suppliers; one with its lines. |
| `billy_overdue_by_customer` | Who owes us money: the overdue, unpaid invoices summed per customer (number, name, amount left, count, oldest due date, days overdue) and by age (1-30, 31-60, 61-90, over 90 days). Fixed answer form (`outputSchema`). |
| `billy_key_figures` | The invoices now: unpaid and overdue in all, including VAT, in the base currency. Billy's API has no report of turnover or result, so none is given. Fixed answer form. |
| `billy_bills_due` | Bills falling due from a date (default today) to a date (default Sunday, at most 31 days): per day, and the largest with the supplier. Fixed answer form. |
| `billy_list_accounts` | The chart of accounts. Bank account numbers and IBANs only as their last four characters. |
| `billy_list_postings` | Postings, by account, transaction, dates and text. |
| `billy_list_daybooks` / `billy_list_daybook_transactions` | Daybooks (kassekladder) and their transactions with lines. |
| `billy_list_tax_rates` | VAT rates. |
| `billy_list_attachments` | The files attached to one bill, invoice or daybook transaction (`ownerReference`), or the inbox of documents waiting to be booked (`unhandled: true`), with each file's name, type and size (`GET /attachments` with `include=attachment.file`). A file's download address is never passed on. |
| `billy_get_attachment_file` | A short-lived link to the file of one attachment, made by the embedding host (`fileLinks`), with its name, type (`type/subtype` only) and size; a JPEG or PNG of at most 100 KB is also shown as an image. Reads `GET /attachments/{id}` and `GET /files/{fileId}`. When the person opens the link, the host streams the file through the gateway's `openFile`, from the download address Billy gives: only https, redirects refused, and the access token sent only to the API's own origin, never to a file storage elsewhere. The bytes and Billy's download address are never in an answer, an error or an audit record. Refused on the MCP server and without the host's `fileLinks`. |

Writes (off unless `BILLY_ENABLE_WRITES=true`, or `enableWrites` in a host's policy):

| Tool | What it does |
|---|---|
| `billy_create_contact` / `billy_update_contact` | Create a customer or supplier (with contact persons), or change the fields given. Payment terms (`paymentTermsDays`) are required on create, as Billy documents the field as required without a default. Contacts in Billy have no bank details. |
| `billy_create_product` / `billy_update_product` | Create a product, or change the fields given; prices, when given, replace the product's prices. |
| `billy_create_draft_invoice` | Create an invoice as a draft, with currency and payment terms given explicitly. Billy gives it a number from the company's number model when it is created. It is not approved, e-mailed or sent. |
| `billy_update_invoice_draft` | Change a draft invoice (`PUT /invoices/{id}`): date, payment terms, VAT mode, message or lines; only the fields given are sent, and lines, when given, replace all its lines. Reads the invoice just before and refuses unless it is an ordinary invoice in state `draft` with no approval time (a draft credit note is deleted and made again). `state` is never sent. The customer cannot be changed: Billy's documentation marks `contact` immutable, so the draft is deleted and created again. The documentation also says of `entryDate` and `lines` that they "must not be set if the invoice has already been created", while marking neither immutable and describing how lines given on an update replace the existing ones; they are sent, and Billy's status is returned if it refuses them. Not tried against a live company. |
| `billy_approve_invoice` | Approve (book) a draft invoice or credit note. Refuses anything but a draft. It cannot return to draft, only be credited. Not e-mailed or sent. |
| `billy_send_invoice` | E-mail an approved invoice to one contact person of its customer (`POST /invoices/{id}/emails`, with subject and text). Reads the invoice and the contact person first and refuses unless the invoice is approved and the contact person belongs to its customer and has an e-mail address. Not sent as an e-invoice. |
| `billy_create_credit_note` | Credit an approved invoice with a draft credit note (`POST /invoices` with `type: creditNote` and `creditedInvoiceId`), for the whole invoice or for chosen lines, each with at most its quantity and unit price on the invoice. Billy's documentation names the type only as "an invoice or a credit note" without its literal values; `creditNote` is assumed and has not been checked against a live company. Customer, currency, VAT mode, exchange rate and payment terms (`paymentTermsMode` and `paymentTermsDays`) are the invoice's; lines keep positive quantities and prices. Reads the invoice first and refuses unless it is an ordinary invoice in state `approved`; a whole credit is refused when the invoice already has a credit note that is not voided (`GET /invoices?creditedInvoiceId=`, every page; refused when there are more than 5000), and a line with a discount can only be credited whole. Approved with `billy_approve_invoice` and e-mailed with `billy_send_invoice`. Moves no money. |
| `billy_delete_draft_invoice` | Delete a draft invoice that was never approved or sent (state `draft`, no approval time, sent state exactly `unsent`). Read first; anything else is refused without a request. Billy's answer must name it under `meta.deletedRecords`. |
| `billy_create_draft_bill` | Create a bill (purchase voucher) as a draft, with lines of account, VAT rate, text and amount. Not approved; moves no money. `paymentDate` and `paymentAccount` (a bill paid at once) are not sent, although the bills table marks `paymentDate` required, as it does fields Billy fills itself; this has not been tried against a live company. |
| `billy_attach_bill_file` | Attach the supplier's invoice or a receipt to a bill that is not voided: `POST /files` with the raw bytes and `X-Filename`, then `POST /attachments` with `ownerReference: bill:<id>`. See "Files in" below. |
| `billy_attach_invoice_file` | Attach a file (an order, a delivery note) to a sales invoice or credit note that is not voided, as for bills, with `ownerReference: invoice:<id>`. The invoice is not changed. |
| `billy_attach_daybook_transaction_file` | Attach the voucher to a daybook transaction that is not voided, as for bills, with `ownerReference: daybookTransaction:<id>`. The transaction is not changed or approved. |
| `billy_upload_inbox_file` | Put a file in the inbox of documents waiting to become a bill, an invoice or a daybook transaction: one `POST /files` with `x-create-attachment: true`, and `x-should-scan: true` unless `scan` is false, so Billy reads the amounts, date and supplier. Nothing is booked. |
| `billy_approve_bill` | Approve (book) a draft bill. Refuses anything but a draft. Moves no money. |
| `billy_delete_draft_bill` | Delete a draft bill that was never approved, as for invoices. |
| `billy_register_payment` | Register that an approved invoice or bill was paid, on a payment account. Moves no money. Refuses an amount above the positive outstanding balance, a paid or unapproved invoice or bill, a document that does not carry the company's id (`organizationId`), anything but an ordinary invoice (`type: invoice`) or bill (`type: bill`, not crediting another bill) so a credit note or a missing or unknown type is refused, an unknown currency, an account that is not a payment account, or another currency. Billy's documentation lists the bill `type` as an enum without its values; `bill` is assumed by analogy with invoices and has not been checked against a live company, so a bill payment may be refused until it is. Registrations of one document run one at a time in this process, keyed on the company's Billy id (from `GET /organization`) and the document id, so two tokens or API hosts of the same company share the lock; a payment registered in Billy by someone else at the same moment is not seen, and Billy may then put an overpayment on the contact's balance. Moves no money, so it is not marked `requiresConfirmation`. |
| `billy_create_daybook_transaction` | Put a transaction with lines in a daybook as a draft. A person approves it in Billy. |

Files in: every tool that takes a file has the fields `fileName`, `contentBase64` and an optional `contentType`, and the catalog mark `file: { field: 'contentBase64', nameField: 'fileName', typeField: 'contentType', maxBytes: 10485760, types: ['pdf', 'png', 'jpeg'] }`, so a host can fill them itself. The file is checked before anything is read or sent (`decodeFileInput`, `src/attachments.ts`): strict base64 (no `data:` prefix), at most 10 MB, judged from the length before it is decoded, the type read from the first bytes (PDF, PNG or JPEG), and a given `contentType` must name the same type. The name sent in `X-Filename` is the last part of the given name, with every character other than letters, digits, spaces and `. _ ( ) -` replaced by `_`, at most 100 characters, ending in an extension of the file's type (added when it has another). The file's download address and the given name are never returned, and no file, name or type is written to an audit record. No tool deletes or replaces an attachment: a record keeps every file it has.

Changes in batch (writes, off like the others): each takes `items`, 1 to 200 rows, each with the input of its row tool, and runs every row as that tool. A batch tool is off whenever its row tool is turned off (`disabledTools` or `BILLY_DISABLED_TOOLS`).

| Tool | Rows of |
|---|---|
| `billy_register_payments` | `billy_register_payment` |
| `billy_approve_invoices` | `billy_approve_invoice` |
| `billy_send_invoices` | `billy_send_invoice` |
| `billy_approve_bills` | `billy_approve_bill` |
| `billy_create_daybook_transactions` | `billy_create_daybook_transaction` |
| `billy_update_products` | `billy_update_product` |
| `billy_create_contacts` | `billy_create_contact` |
| `billy_update_contacts` | `billy_update_contact` |

Every row is checked before anything is sent: its fields against the row tool's schema, the row tool's own check, and no two rows on the same record. One bad row and nothing is sent; the error names the row (`items[3]`). Billy has no batch endpoint, so the rows are then sent one at a time, at most 4 at once; after a 401, 403 or 429 (on a row's read or its write) no more rows are sent. The answer has `total`, `ok`, `failed`, `unknown` and `items`, one outcome per row by its `index`: `ok` (with what the row tool returns), `failed` (certainly not carried out: refused or failed before its write, or Billy refused the write with a 4xx other than 408) or `unknown` (a timeout, a 3xx, 408 or 5xx on the write, or an answer without the record after it: it may have been carried out, so check it before repeating it). The text says that nothing changed only when every row failed, and only then is the result an error.

An answer without the root key the documentation describes (`{ invoice: ... }`, `{ invoices: [...] }`), a record without an id or with another id than the one asked for, an object or a list where Billy's documentation has a single value, a list (also an embedded one: lines, contact persons, prices) with any entry that is not a record, or a write answer without the changed record, is an error, not an empty or partial result.

Lists without documented filters in Billy (contacts, products, accounts, daybooks, VAT rates) are read to the end, at most 5,000 records, and filtered by the server; `complete` is false when there were more. Billy ignores unknown query parameters rather than refusing them, so the server sends only the filters Billy documents.

The three summaries read the approved, unpaid invoices or bills (at most 20 pages of 1000; `complete` is false past that), take Billy's `balance` (what is left after part payments and credit notes) in the company's base currency, and never convert: a document in another currency is counted in `notInBaseCurrency` and left out of the sums. Amounts are numbers rounded to two decimals, dates YYYY-MM-DD, numbers the company chose strings, and a value Billy does not give null. The forms are in `src/billy/output-schemas.ts` and published as `outputSchema` in the gateway catalog.
