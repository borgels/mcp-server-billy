/*
 * Answers the server composes itself, in a fixed form (src/billy/output-schemas.ts): who owes us money
 * (overdue_by_customer), the invoices as they are now (key_figures) and the bills falling due (bills_due). Built from
 * the approved, unpaid invoices and bills and what Billy gives as left to pay on each (`balance`, after part payments
 * and credit notes). Amounts are in the company's base currency, rounded to two decimals; a document in another
 * currency is never converted here, but counted in `notInBaseCurrency` and left out of every sum and count. Only sums,
 * dates and the contact's number and name leave here: no invoice lines, texts, addresses or payment details. Nothing is
 * kept between calls.
 */
import type { UpstreamClient } from './client.js';
import { baseCurrencyOf, contactNames, readOpen } from './resources.js';
import { isCurrency, isIsoDate } from './values.js';

/** The most customers overdue_by_customer lists. */
export const OVERDUE_MAX_LIMIT = 50;
/** The number of customers listed when the input gives no limit. */
export const OVERDUE_DEFAULT_LIMIT = 10;
/** The most bills bills_due lists. */
export const BILLS_MAX_LIMIT = 50;
/** The number of bills listed when the input gives no limit. */
export const BILLS_DEFAULT_LIMIT = 10;
/** The longest span bills_due reads, in days from fromDate to toDate, both counted. */
export const BILLS_MAX_DAYS = 31;

/** The age brackets, in days since the due date: 1-30, 31-60, 61-90 and over 90. */
export const OVERDUE_AGE_BRACKETS: readonly { fromDays: number; toDays: number | null }[] = [
  { fromDays: 1, toDays: 30 },
  { fromDays: 31, toDays: 60 },
  { fromDays: 61, toDays: 90 },
  { fromDays: 91, toDays: null },
];

type Json = Record<string, unknown>;

/**
 * An amount in whole hundredths (øre), rounded once per document, so every sum made of them adds up to the same total
 * whichever way it is grouped. toFixed(6) first, so 3125.555 is not read as 312555.4999.
 */
const toCents = (value: number): number => Math.round(Number((value * 100).toFixed(6)));
const fromCents = (cents: number): number => (cents === 0 ? 0 : cents / 100);

/** Today in Denmark, where Billy's dates are kept. */
export function todayInDenmark(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Whole days from one ISO date to another, counted on the calendar. */
export function daysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000);
}

/** The date a number of days later (or earlier, when negative). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** The Sunday that ends the (Monday to Sunday) week of a date. */
export function endOfWeek(date: string): string {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, weekday === 0 ? 0 : 7 - weekday);
}

/**
 * What is left to pay on an approved, unpaid document in the base currency, in hundredths: Billy's `balance` when the
 * document is in the base currency; undefined when it is in another currency (or the base currency is not known), as
 * it is never converted here; 0 when nothing is left (paid, overpaid or a credit) or Billy gives another state than
 * approved; null when Billy gives no balance, currency or state, so the answer says complete: false instead of reading
 * it as nothing owed.
 */
export function owedCents(record: Json, baseCurrency: string | null): number | null | undefined {
  if (record.isPaid === true) return 0;
  // Only a state Billy gives decides that a document is left out: without one, it may be open.
  if (typeof record.state === 'string' && record.state !== '' && record.state !== 'approved') return 0;
  // No balance on an approved, unpaid document: what is left is not known, which is not the same as nothing left.
  // The currency first: a document in another currency is counted in notInBaseCurrency, balance or not.
  const known = typeof record.balance === 'number' && Number.isFinite(record.balance);
  if (known && (record.balance as number) <= 0) return 0;
  if (baseCurrency === null) return undefined;
  // A document without a currency may or may not be in the base currency: not known, never left out as foreign.
  if (!isCurrency(record.currencyId)) return null;
  if (record.currencyId !== baseCurrency) return undefined;
  if (!known || record.state !== 'approved') return null;
  const cents = toCents(record.balance as number);
  return cents > 0 ? cents : 0;
}

/**
 * Whether the sums cover everything: every page was read, every document read had a balance and a due date, and the
 * base currency is known whenever there was something to sum (without it nothing can be summed).
 */
const isComplete = (options: { complete: boolean; baseCurrency: string | null }, unknownBalance: number, notInBase: number): boolean =>
  options.complete && unknownBalance === 0 && (options.baseCurrency !== null || notInBase === 0);

/** An ordinary invoice: a credit note is not something a customer owes. */
const isInvoice = (record: Json): boolean => record.type === undefined || record.type === null || record.type === 'invoice';

const contactOf = (record: Json): string | null =>
  typeof record.contactId === 'string' && record.contactId !== '' ? record.contactId : null;

export interface OverdueCustomerRow {
  customerNumber: string | null;
  name: string | null;
  overdueRemainder: number;
  invoiceCount: number;
  oldestDueDate: string | null;
  daysOverdue: number | null;
}

export interface OverdueByCustomer {
  currency: string | null;
  asOf: string;
  complete: boolean;
  notInBaseCurrency: number;
  totals: { overdueRemainder: number; invoiceCount: number; customerCount: number };
  byAge: { fromDays: number; toDays: number | null; overdueRemainder: number; invoiceCount: number }[];
  ageUnknown: { overdueRemainder: number; invoiceCount: number };
  customers: OverdueCustomerRow[];
}

interface Group {
  contactId: string | null;
  cents: number;
  count: number;
  oldest: string | null;
}

/**
 * Groups the overdue invoices (approved, unpaid, due before today) per customer. Names are filled in afterwards, for
 * the customers listed only. An invoice without a due date cannot be placed as overdue or not: it is not counted, and
 * the answer says complete: false (Billy gives one on every approved invoice, so ageUnknown stays at zero).
 */
export function overdueByCustomer(
  invoices: readonly Json[],
  options: { today: string; baseCurrency: string | null; complete: boolean; limit: number },
): { result: OverdueByCustomer; contactIds: (string | null)[] } {
  const groups = new Map<string, Group>();
  const ages = OVERDUE_AGE_BRACKETS.map(() => ({ cents: 0, count: 0 }));
  let notInBaseCurrency = 0;
  let unknownBalance = 0;
  for (const invoice of invoices) {
    if (!isInvoice(invoice)) continue;
    if (!isIsoDate(invoice.dueDate)) {
      if (owedCents(invoice, options.baseCurrency) !== 0) unknownBalance += 1;
      continue;
    }
    if (invoice.dueDate >= options.today) continue;
    const cents = owedCents(invoice, options.baseCurrency);
    if (cents === null) {
      unknownBalance += 1;
      continue;
    }
    if (cents === undefined) {
      notInBaseCurrency += 1;
      continue;
    }
    if (cents === 0) continue;
    const contactId = contactOf(invoice);
    // Invoices without a customer are never taken to be the same customer: each is its own row, and the count of
    // customers is not certain, so the answer says complete: false.
    if (contactId === null) unknownBalance += 1;
    const key = contactId ?? `\u0000${groups.size}`;
    const group = groups.get(key) ?? { contactId, cents: 0, count: 0, oldest: null };
    group.cents += cents;
    group.count += 1;
    if (group.oldest === null || invoice.dueDate < group.oldest) group.oldest = invoice.dueDate;
    groups.set(key, group);
    const days = daysBetween(invoice.dueDate, options.today);
    const bracket = ages[OVERDUE_AGE_BRACKETS.findIndex(b => b.toDays === null || days <= b.toDays)]!;
    bracket.cents += cents;
    bracket.count += 1;
  }
  const sorted = [...groups.values()].sort(
    (a, b) => b.cents - a.cents || (a.oldest ?? '9999').localeCompare(b.oldest ?? '9999') || (a.contactId ?? '').localeCompare(b.contactId ?? ''),
  );
  const shown = sorted.slice(0, options.limit);
  return {
    contactIds: shown.map(group => group.contactId),
    result: {
      currency: options.baseCurrency,
      asOf: options.today,
      complete: isComplete(options, unknownBalance, notInBaseCurrency),
      notInBaseCurrency,
      totals: {
        overdueRemainder: fromCents(sorted.reduce((sum, group) => sum + group.cents, 0)),
        invoiceCount: sorted.reduce((sum, group) => sum + group.count, 0),
        customerCount: sorted.length,
      },
      byAge: OVERDUE_AGE_BRACKETS.map((b, i) => ({ ...b, overdueRemainder: fromCents(ages[i]!.cents), invoiceCount: ages[i]!.count })),
      ageUnknown: { overdueRemainder: 0, invoiceCount: 0 },
      customers: shown.map(group => ({
        customerNumber: null,
        name: null,
        overdueRemainder: fromCents(group.cents),
        invoiceCount: group.count,
        oldestDueDate: group.oldest,
        daysOverdue: group.oldest === null ? null : daysBetween(group.oldest, options.today),
      })),
    },
  };
}

/**
 * Without the base currency, open documents cannot be summed: the totals would read 0 for amounts that are not known.
 * The form has no room for an unknown total, so the answer is refused instead (Billy gives every company one).
 */
function refuseWithoutBaseCurrency(result: { currency: string | null; notInBaseCurrency: number }): void {
  if (result.currency === null && result.notInBaseCurrency > 0) {
    throw new Error("Billy gave no base currency for the company, so the open amounts cannot be summed. Try again later, or read the documents with the list tools.");
  }
}

/** overdue_by_customer: reads the open invoices and the base currency, then the listed customers' number and name. */
export async function overdueByCustomerAnswer(client: UpstreamClient, input: { limit?: number }): Promise<OverdueByCustomer> {
  const today = todayInDenmark();
  // Every open invoice, not only those Billy finds due before today: a date filter would hide an invoice without a due
  // date, which must make the answer say complete: false. Filtered here.
  const { records, complete } = await readOpen(client, 'invoices');
  const baseCurrency = await baseCurrencyOf(client);
  const { result, contactIds } = overdueByCustomer(records, { today, baseCurrency, complete, limit: input.limit ?? OVERDUE_DEFAULT_LIMIT });
  refuseWithoutBaseCurrency(result);
  const names = await contactNames(client, contactIds.filter((id): id is string => id !== null));
  result.customers.forEach((row, i) => {
    const id = contactIds[i];
    const contact = id === null || id === undefined ? undefined : names.get(id);
    row.customerNumber = contact?.contactNo ?? null;
    row.name = contact?.name ?? null;
  });
  return result;
}

export interface KeyFigures {
  currency: string | null;
  asOf: string;
  complete: boolean;
  notInBaseCurrency: number;
  invoicesNow: { unpaidGross: number | null; unpaidCount: number | null; overdueGross: number | null; overdueCount: number | null };
}

/**
 * The approved, unpaid invoices now: all of them, and those due before today. Amounts include VAT. A figure that cannot
 * be known is null, never 0: unpaid when an open invoice has no balance (or the base currency is not known and there
 * are open invoices), overdue also when an open invoice has no due date or one before today without a balance. Past
 * the pages read the figures cover only those read, and complete is false.
 */
export function invoicesNow(
  invoices: readonly Json[],
  options: { today: string; baseCurrency: string | null; complete: boolean },
): KeyFigures {
  let unpaid = 0;
  let unpaidCount = 0;
  let overdue = 0;
  let overdueCount = 0;
  let notInBaseCurrency = 0;
  let unknownBalance = 0;
  let unpaidUnknown = false;
  let overdueUnknown = false;
  for (const invoice of invoices) {
    if (!isInvoice(invoice)) continue;
    const cents = owedCents(invoice, options.baseCurrency);
    if (cents === null) {
      unknownBalance += 1;
      unpaidUnknown = true;
      if (!isIsoDate(invoice.dueDate) || invoice.dueDate < options.today) overdueUnknown = true;
      continue;
    }
    if (cents === undefined) {
      notInBaseCurrency += 1;
      continue;
    }
    if (cents === 0) continue;
    unpaid += cents;
    unpaidCount += 1;
    if (!isIsoDate(invoice.dueDate)) {
      // Whether it is overdue is not known: the overdue sum is not known either.
      unknownBalance += 1;
      overdueUnknown = true;
    } else if (invoice.dueDate < options.today) {
      overdue += cents;
      overdueCount += 1;
    }
  }
  // Without the base currency nothing open could be summed: every figure is unknown.
  if (options.baseCurrency === null && notInBaseCurrency > 0) unpaidUnknown = overdueUnknown = true;
  return {
    currency: options.baseCurrency,
    asOf: options.today,
    complete: isComplete(options, unknownBalance, notInBaseCurrency),
    notInBaseCurrency,
    invoicesNow: {
      unpaidGross: unpaidUnknown ? null : fromCents(unpaid),
      unpaidCount: unpaidUnknown ? null : unpaidCount,
      overdueGross: overdueUnknown ? null : fromCents(overdue),
      overdueCount: overdueUnknown ? null : overdueCount,
    },
  };
}

/** key_figures: the open invoices and the base currency. */
export async function keyFiguresAnswer(client: UpstreamClient): Promise<KeyFigures> {
  const today = todayInDenmark();
  const { records, complete } = await readOpen(client, 'invoices');
  const baseCurrency = await baseCurrencyOf(client);
  return invoicesNow(records, { today, baseCurrency, complete });
}

export interface BillsDue {
  currency: string | null;
  asOf: string;
  fromDate: string;
  toDate: string;
  complete: boolean;
  notInBaseCurrency: number;
  totals: { remainder: number; billCount: number; supplierCount: number };
  byDay: { date: string; remainder: number; billCount: number }[];
  bills: { supplierNumber: string | null; name: string | null; remainder: number; dueDate: string }[];
}

/** The checked span of bills_due: from today to the end of this week unless given. A refusal is a text. */
export function billsSpan(input: { fromDate?: string; toDate?: string }, today: string): { fromDate: string; toDate: string } | string {
  const fromDate = input.fromDate ?? today;
  const toDate = input.toDate ?? endOfWeek(fromDate);
  if (toDate < fromDate) return 'toDate must be on or after fromDate.';
  if (daysBetween(fromDate, toDate) + 1 > BILLS_MAX_DAYS) return `The span can be at most ${BILLS_MAX_DAYS} days, both counted.`;
  return { fromDate, toDate };
}

/** Sums the approved, unpaid bills due in the span per day and lists the largest. Suppliers are filled in afterwards. */
export function billsDue(
  bills: readonly Json[],
  options: { today: string; fromDate: string; toDate: string; baseCurrency: string | null; complete: boolean; limit: number },
): { result: BillsDue; contactIds: (string | null)[]; contactNamesOnBills: (string | null)[] } {
  const days = daysBetween(options.fromDate, options.toDate) + 1;
  const byDay = Array.from({ length: days }, (_, i) => ({ date: addDays(options.fromDate, i), cents: 0, count: 0 }));
  const rows: { contactId: string | null; contactName: string | null; cents: number; dueDate: string; id: string }[] = [];
  const suppliers = new Set<string>();
  let notInBaseCurrency = 0;
  let unknownBalance = 0;
  for (const bill of bills) {
    if (bill.type === 'creditNote') continue;
    if (!isIsoDate(bill.dueDate)) {
      // When it falls due is not known: it may belong in the span.
      if (owedCents(bill, options.baseCurrency) !== 0) unknownBalance += 1;
      continue;
    }
    if (bill.dueDate < options.fromDate || bill.dueDate > options.toDate) continue;
    const cents = owedCents(bill, options.baseCurrency);
    if (cents === null) {
      unknownBalance += 1;
      continue;
    }
    if (cents === undefined) {
      notInBaseCurrency += 1;
      continue;
    }
    if (cents === 0) continue;
    const day = byDay[daysBetween(options.fromDate, bill.dueDate)]!;
    day.cents += cents;
    day.count += 1;
    const contactId = contactOf(bill);
    // Bills without a supplier are never taken to be the same supplier; the count is then not certain.
    if (contactId === null) unknownBalance += 1;
    suppliers.add(contactId ?? `\u0000${rows.length}`);
    const contactName = typeof bill.contactName === 'string' && bill.contactName.trim() !== '' ? bill.contactName.trim() : null;
    rows.push({ contactId, contactName, cents, dueDate: bill.dueDate, id: String(bill.id) });
  }
  rows.sort((a, b) => b.cents - a.cents || a.dueDate.localeCompare(b.dueDate) || a.id.localeCompare(b.id));
  const shown = rows.slice(0, options.limit);
  return {
    contactIds: shown.map(row => row.contactId),
    contactNamesOnBills: shown.map(row => row.contactName),
    result: {
      currency: options.baseCurrency,
      asOf: options.today,
      fromDate: options.fromDate,
      toDate: options.toDate,
      complete: isComplete(options, unknownBalance, notInBaseCurrency),
      notInBaseCurrency,
      totals: { remainder: fromCents(rows.reduce((sum, row) => sum + row.cents, 0)), billCount: rows.length, supplierCount: suppliers.size },
      byDay: byDay.map(day => ({ date: day.date, remainder: fromCents(day.cents), billCount: day.count })),
      bills: shown.map(row => ({ supplierNumber: null, name: row.contactName, remainder: fromCents(row.cents), dueDate: row.dueDate })),
    },
  };
}

/** bills_due: reads the open bills due in the span and the base currency, then the listed suppliers' number and name. */
export async function billsDueAnswer(
  client: UpstreamClient,
  input: { fromDate?: string; toDate?: string; limit?: number },
): Promise<BillsDue> {
  const today = todayInDenmark();
  const span = billsSpan(input, today);
  if (typeof span === 'string') throw new Error(span);
  // Every open bill, filtered here: a date filter at Billy would hide a bill without a due date, which must make the
  // answer say complete: false.
  const { records, complete } = await readOpen(client, 'bills');
  const baseCurrency = await baseCurrencyOf(client);
  const { result, contactIds, contactNamesOnBills } = billsDue(records, {
    today,
    ...span,
    baseCurrency,
    complete,
    limit: input.limit ?? BILLS_DEFAULT_LIMIT,
  });
  refuseWithoutBaseCurrency(result);
  const names = await contactNames(client, contactIds.filter((id): id is string => id !== null));
  result.bills.forEach((row, i) => {
    const id = contactIds[i];
    const contact = id === null || id === undefined ? undefined : names.get(id);
    row.supplierNumber = contact?.contactNo ?? null;
    row.name = contact?.name ?? contactNamesOnBills[i] ?? null;
  });
  return result;
}
