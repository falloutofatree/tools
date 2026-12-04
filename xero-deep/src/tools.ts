// The three MCP tools. Each returns a JSON string; handled failures return {"error": ...} JSON.

import { DEFAULT_PAGE_SIZE, RuntimeErr, ValueErr, XeroClient, XeroError, pyDump, pyFloat, pyRepr, type Ymd } from "./lib.ts";

const STATUSES = ["AUTHORISED", "DELETED", "DRAFT", "PAID", "SUBMITTED", "VOIDED"]; // sorted, as in error text
const INV_F = ["InvoiceID", "InvoiceNumber", "Type", "Status", "SubTotal", "TotalTax",
  "Total", "AmountDue", "AmountPaid", "AmountCredited", "Reference"];
const INV_D = ["Date", "DueDate", "FullyPaidOnDate", "UpdatedDateUTC"];
const CUST_F = ["Name", "EmailAddress", "ContactStatus"];
const DATE_RE = /^\/Date\((-?\d+)/;

let client: XeroClient | null = null;
const cli = () => (client ??= new XeroClient());

/** Xero "/Date(ms+0000)/" to YYYY-MM-DD; other strings truncated to 10 chars. */
function iso(v: any): string | null {
  if (!v) return null;
  const m = DATE_RE.exec(v);
  if (m) {
    const d = new Date(Number(m[1]));
    const y = d.getUTCFullYear();
    return y >= 1 && y <= 9999 ? d.toISOString().slice(0, 10) : v;
  }
  return v.length >= 10 ? v.slice(0, 10) : v;
}

const pick = (r: any, ks: string[]) => Object.fromEntries(ks.map((k) => [k, r[k] ?? null]));
function slimInvoice(r: any) {
  const c = r.Contact || {};
  return { ...pick(r, INV_F), ...Object.fromEntries(INV_D.map((k) => [k, iso(r[k])])),
    Customer: { ContactID: c.ContactID ?? null, Name: c.Name ?? null } };
}
const slimCustomer = (r: any) => ({ customer_id: r.ContactID ?? null, ...pick(r, CUST_F) });

const err = (msg: string, extra = {}) => pyDump({ error: msg, ...extra });

/** Mirror Python's `except (ValueError?, XeroError, RuntimeError)`: JSON error, else rethrow. */
function caught(e: unknown, valueErrors: boolean): string {
  if (e instanceof XeroError) {
    return err(e.message, { ...(e.status && { status_code: e.status }),
      ...(e.retryAfter && { retry_after_s: JSON.rawJSON(pyFloat(e.retryAfter)) }) });
  }
  if (e instanceof RuntimeErr || (valueErrors && (e instanceof ValueErr || e instanceof SyntaxError))) return err(e.message);
  throw e;
}

/** date.fromisoformat (YYYY-MM-DD or YYYYMMDD) with Python's error text. */
function parseDate(v: string | null, name: string): Ymd | null {
  if (v == null) return null;
  const m = /^(\d{4})(?:-(\d\d)-(\d\d)|(\d\d)(\d\d))$/.exec(v);
  const y = Number(m?.[1]), mo = Number(m?.[2] ?? m?.[4]), d = Number(m?.[3] ?? m?.[5]);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] ?? 0;
  if (!m || y < 1 || d < 1 || d > dim) throw new ValueErr(`${name} must be YYYY-MM-DD, got ${pyRepr(v)}`);
  return { y, m: mo, d };
}

// Exact decimal arithmetic (like Python's Decimal) on [coefficient, exponent] pairs.
type Dec = [bigint, number];
const DEC_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
function dec(s: string): Dec | null {
  const m = DEC_RE.exec(s.trim());
  if (!m || !(m[2] || m[3])) return null;
  const frac = m[3] ?? "";
  return [BigInt(m[1]! + m[2]! + frac), Number(m[4] ?? 0) - frac.length];
}
const add = ([a, x]: Dec, [b, y]: Dec): Dec =>
  x <= y ? [a + b * 10n ** BigInt(y - x), x] : [a * 10n ** BigInt(x - y) + b, y];
/** f"{Decimal:.2f}": round half-even to 2 places. */
function fmt2([c, e]: Dec): string {
  const a = c < 0n ? -c : c;
  let q: bigint;
  if (e >= -2) q = a * 10n ** BigInt(e + 2);
  else {
    const div = 10n ** BigInt(-2 - e), r2 = (a % div) * 2n;
    q = a / div;
    if (r2 > div || (r2 === div && q % 2n === 1n)) q++;
  }
  const s = q.toString().padStart(3, "0");
  return `${c < 0n ? "-" : ""}${s.slice(0, -2)}.${s.slice(-2)}`;
}

type Args = Record<string, any>;

export async function getInvoices({ customer_id = null, status = null, date_from = null, date_to = null,
  page = null, page_size = DEFAULT_PAGE_SIZE }: Args): Promise<string> {
  let s: string | null = null;
  const invs = [];
  try {
    s = status ? status.trim().toUpperCase() : null;
    if (s && !STATUSES.includes(s)) {
      return err(`Invalid status ${pyRepr(status)}. Must be one of: [${STATUSES.map(pyRepr).join(", ")}]`);
    }
    const df = parseDate(date_from, "date_from"), dt = parseDate(date_to, "date_to");
    for await (const i of cli().invoices({ contactId: customer_id, statuses: s ? [s] : null,
      dateFrom: df, dateTo: dt, page, pageSize: page_size })) invs.push(slimInvoice(i));
  } catch (e) { return caught(e, true); }
  const out: Args = { count: invs.length, page, page_size,
    filters: { customer_id, status: s, date_from, date_to }, invoices: invs };
  if (page != null && invs.length === page_size) out.note = `Single page of ${page_size}. Call with page+=1 for more.`;
  return pyDump(out);
}

export async function getCustomerRevenue({ customer_id, date_from, date_to }: Args): Promise<string> {
  let total: Dec = [0n, 0], n = 0;
  try {
    const df = parseDate(date_from, "date_from"), dt = parseDate(date_to, "date_to");
    for await (const inv of cli().invoices({ contactId: customer_id, statuses: ["PAID"], dateFrom: df, dateTo: dt })) {
      n += 1;
      // Numbers arrive as raw JSON holding Python's str(float); unparseable Totals are skipped.
      const t = inv.Total, d = dec(typeof t === "string" ? t : typeof t?.rawJSON === "string" ? t.rawJSON : "");
      if (d) total = add(total, d);
    }
  } catch (e) { return caught(e, true); }
  return pyDump({ customer_id, date_from, date_to, invoice_count: n, total: fmt2(total) });
}

export async function getCustomers({ name = null, email = null, include_archived = false, all_contacts = false,
  page = null, page_size = DEFAULT_PAGE_SIZE }: Args): Promise<string> {
  if (!name && !email) return err("Provide at least one filter (name or email).");
  const custs = [];
  try {
    for await (const x of cli().contacts({ name, email, includeArchived: include_archived,
      allContacts: all_contacts, page, pageSize: page_size })) custs.push(slimCustomer(x));
  } catch (e) { return caught(e, false); }
  return pyDump({ count: custs.length, page, page_size,
    filters: { name, email, include_archived, all_contacts }, customers: custs });
}

// MCP definitions. Schemas are generated in the exact shape the Python (pydantic) server listed.
type Param = [name: string, type: "string" | "integer" | "boolean", dflt?: null | number | boolean];
const opt = (n: string, t: Param[1] = "string"): Param => [n, t, null];
const PAGING: Param[] = [opt("page", "integer"), ["page_size", "integer", DEFAULT_PAGE_SIZE]];
export const TOOLS: Record<string, { title: string; description: string; params: Param[]; fn: (a: Args) => Promise<string> }> = {
  get_invoices: {
    title: "Get Xero Invoices",
    description: "Filtered list of Xero invoices. customer_id=ContactID; status one of DRAFT/SUBMITTED/AUTHORISED/PAID/VOIDED/DELETED; dates YYYY-MM-DD; page 1-based (omit to merge all); page_size 1-1000.",
    params: [opt("customer_id"), opt("status"), opt("date_from"), opt("date_to"), ...PAGING],
    fn: getInvoices,
  },
  get_customer_revenue: {
    title: "Get Customer Revenue (PAID invoices in timeframe)",
    description: "Sum PAID invoice Totals for one customer in a timeframe. Dates YYYY-MM-DD. Returns JSON.",
    params: [["customer_id", "string"], ["date_from", "string"], ["date_to", "string"]],
    fn: getCustomerRevenue,
  },
  get_customers: {
    title: "Get Xero Customers (search by name or email)",
    description: "Search customers by name and/or email (substring). Returns JSON. At least one filter required. By default only customers (IsCustomer=true); set all_contacts=true to include suppliers/vendors.",
    params: [opt("name"), opt("email"), ["include_archived", "boolean", false], ["all_contacts", "boolean", false], ...PAGING],
    fn: getCustomers,
  },
};
