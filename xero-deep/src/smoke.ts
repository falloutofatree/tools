#!/usr/bin/env node
// Read-only smoke test for xero-deep: calls the tool functions directly (no MCP transport).

import { parseArgs } from "node:util";
import { getCustomerRevenue, getCustomers, getInvoices } from "./tools.ts";

const USAGE = "usage: xero-deep-smoke [-h] [--date-from DATE_FROM] [--date-to DATE_TO] [--customer-id CUSTOMER_ID] [--name NAME]";
const ymd = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n, i) => String(n).padStart(i ? 2 : 4, "0")).join("-");
const today = new Date(), from = new Date(today);
from.setDate(from.getDate() - 365 * 3);

let a;
try {
  a = parseArgs({ options: {
    "date-from": { type: "string", default: ymd(from) }, "date-to": { type: "string", default: ymd(today) },
    "customer-id": { type: "string" }, name: { type: "string" }, help: { type: "boolean", short: "h" },
  } }).values;
} catch (e) {
  console.error(`${USAGE}\nxero-deep-smoke: error: ${(e as Error).message}`);
  process.exit(2);
}
if (a.help) { console.log(USAGE); process.exit(0); }
const { "date-from": df, "date-to": dt, "customer-id": cid = null, name } = a;

const check = (tool: string, p: any) => {
  if ("error" in p) { console.error(`FAIL ${tool}: ${p.error}`); process.exit(1); }
  return p;
};

console.log(`Timeframe: ${df} -> ${dt}\n`);
const invs = check("get_invoices", JSON.parse(await getInvoices({ customer_id: cid, status: "PAID", date_from: df, date_to: dt }))).invoices;
console.log(`[1] ${invs.length} invoices`);

const target = cid || (invs.length ? invs[0].Customer.ContactID : null);
if (target) {
  const p = check("get_customer_revenue", JSON.parse(await getCustomerRevenue({ customer_id: target, date_from: df, date_to: dt })));
  console.log(`[2] invoice_count=${p.invoice_count}, total=${p.total}`);
}
if (name) console.log(`[3] ${check("get_customers", JSON.parse(await getCustomers({ name }))).count} customers`);
console.log("OK");
