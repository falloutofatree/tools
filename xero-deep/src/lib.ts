// Shared core: env config, token store, OAuth refresh, Xero API client, Python-compatible JSON.
// All diagnostics go to stderr: stdout is the MCP JSON-RPC channel.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

declare global {
  interface JSON {
    parse(text: string, reviver: (key: string, value: any, ctx: { source: string }) => any): any;
    rawJSON(text: string): { rawJSON: string };
  }
}

export const TOKEN_URL = "https://identity.xero.com/connect/token";
const CONNECTIONS_URL = "https://api.xero.com/connections";
const API_BASE = "https://api.xero.com/api.xro/2.0";
export const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;
const TIMEOUT_MS = 30_000;

// Error classes mirror the Python exception types the tools catch (RuntimeError, ValueError).
export class RuntimeErr extends Error {}
export class ValueErr extends Error {}
export class XeroError extends RuntimeErr {
  status: number | null;
  retryAfter: number | null;
  constructor(msg: string, status: number | null = null, retryAfter: number | null = null) {
    super(msg);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// ---- Python-compatible output, so tool results stay byte-identical to the 1.x Python server ----

/** Python float repr: shortest round-trip digits, exponent outside [1e-4, 1e16), else a ".0" suffix. */
export function pyFloat(x: number): string {
  if (Object.is(x, -0)) return "-0.0";
  const [m, e] = x.toExponential().split("e") as [string, string];
  const p = Number(e);
  if (p < -4 || p >= 16) return `${m}e${p < 0 ? "-" : "+"}${String(Math.abs(p)).padStart(2, "0")}`;
  const s = String(x);
  return s.includes(".") ? s : s + ".0";
}

/** Python repr() of a str. */
export function pyRepr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  const esc: Record<string, string> = { "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", [q]: "\\" + q };
  return q + s.replace(/[\\'"]|[\p{C}\p{Z}]/gu, (c) => {
    const n = c.codePointAt(0)!, hex = (w: number) => n.toString(16).padStart(w, "0");
    return esc[c] ?? (/[ '"]/.test(c) ? c : n < 0x100 ? `\\x${hex(2)}` : n < 0x10000 ? `\\u${hex(4)}` : `\\U${hex(8)}`);
  }) + q;
}

/** json.dumps(v, indent=2): JSON.stringify layout plus ensure_ascii escaping. */
export const pyDump = (v: unknown) =>
  JSON.stringify(v, null, 2).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/** JSON.parse where each number keeps Python's text for it (exact ints, float repr) as raw JSON. */
export const pyParse = (text: string) =>
  JSON.parse(text, (_k, v, ctx) =>
    typeof v === "number" ? JSON.rawJSON(/[.eE]/.test(ctx.source) ? pyFloat(v) : BigInt(ctx.source).toString()) : v);

/** Python str slice s[:n] (code points, not UTF-16 units). */
export const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");

/** Python d[k]: KeyError (message "'k'") when missing. */
export function key(d: any, k: string): any {
  if (d == null || typeof d !== "object" || !(k in d)) throw new Error(`'${k}'`);
  return d[k];
}

// ---- Config ----

/** Source ~/.zshenv when required vars are missing: GUI MCP clients don't pass shell env through. */
function loadZshEnv() {
  if (process.env.XERO_CLIENT_ID && process.env.XERO_CLIENT_SECRET) return;
  if (!existsSync(join(homedir(), ".zshenv"))) return;
  const r = spawnSync("/bin/zsh", ["-c", "source ~/.zshenv && env"], { encoding: "utf8", timeout: 5000 });
  if (r.error || r.status !== 0) return;
  for (const line of r.stdout.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)) {
    const i = line.indexOf("=");
    const k = line.slice(0, i);
    if (i >= 0 && k.startsWith("XERO_") && !(k in process.env)) process.env[k] = line.slice(i + 1);
  }
}

export function settings() {
  loadZshEnv();
  const e = process.env;
  const cid = (e.XERO_CLIENT_ID ?? "").trim(), cs = (e.XERO_CLIENT_SECRET ?? "").trim();
  if (!cid || !cs) {
    const missing = [!cid && "XERO_CLIENT_ID", !cs && "XERO_CLIENT_SECRET"].filter(Boolean).join(", ");
    throw new RuntimeErr(`Missing required env vars: ${missing}. See README.`);
  }
  const store = e.XERO_TOKEN_STORE_PATH ?? join(homedir(), ".xero-deep", "tokens.json");
  return {
    cid, cs,
    refreshToken: (e.XERO_REFRESH_TOKEN ?? "").trim(),
    tenantId: (e.XERO_TENANT_ID ?? "").trim() || null,
    store: store.replace(/^~(?=\/|$)/, homedir()),
  };
}

// ---- HTTP and auth ----

/** fetch with Python httpx's defaults: 30s timeout, no redirect following. */
export const http = (url: string, init: RequestInit = {}) =>
  fetch(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), ...init });

export const basicAuth = (cid: string, cs: string) => "Basic " + Buffer.from(`${cid}:${cs}`).toString("base64");

type Tokens = { access_token: string; refresh_token: string; expires_at: number };

/** Atomic write to the token store (tmp file, chmod 0600, rename). */
export function saveTokens(path: string, t: Tokens) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, pyDump({ ...t, expires_at: JSON.rawJSON(pyFloat(t.expires_at)) }));
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, path);
}

/** FIFO async semaphore; n=1 is a lock (asyncio.Semaphore / asyncio.Lock). */
class Gate {
  n: number;
  q: (() => void)[] = [];
  constructor(n: number) { this.n = n; }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.n > 0) this.n--;
    else await new Promise<void>((r) => this.q.push(r));
    try { return await fn(); } finally {
      const next = this.q.shift();
      if (next) next(); else this.n++;
    }
  }
}

export class XeroAuth {
  s = settings();
  tenant = this.s.tenantId;
  lock = new Gate(1);
  tokens: Tokens;

  constructor() {
    // Load tokens from disk; fall back to the env-var bootstrap.
    let t = null;
    try { if (existsSync(this.s.store)) t = JSON.parse(readFileSync(this.s.store, "utf8")); } catch {}
    if (t == null) {
      if (!this.s.refreshToken) throw new RuntimeErr("No refresh token; run xero-deep-init.");
      t = { refresh_token: this.s.refreshToken, access_token: "", expires_at: 0 };
    }
    this.tokens = t;
  }

  // Xero rotates the refresh token on every refresh: callers hold the lock, and the new
  // set is in memory and on disk before the access token is returned.
  async refresh() {
    const r = await http(TOKEN_URL, {
      method: "POST",
      headers: { Authorization: basicAuth(this.s.cid, this.s.cs), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: key(this.tokens, "refresh_token") }),
    });
    const text = await r.text();
    if (r.status !== 200) throw new RuntimeErr(`Refresh failed: HTTP ${r.status} ${cut(text, 200)}`);
    const d = JSON.parse(text), exp = Number(d.expires_in ?? 1800);
    // Validate everything before replacing the in-memory tokens (Python raises first, too).
    if (!Number.isFinite(exp)) throw new ValueErr(`could not convert string to float: ${pyRepr(String(d.expires_in))}`);
    this.tokens = {
      access_token: key(d, "access_token"),
      refresh_token: key(d, "refresh_token"),
      expires_at: Date.now() / 1000 + exp,
    };
    saveTokens(this.s.store, this.tokens);
  }

  /** Single-flight: concurrent callers queue on the lock and reuse the refreshed token. */
  accessToken(force = false): Promise<string> {
    return this.lock.run(async () => {
      if (force || (this.tokens.expires_at ?? 0) - 60 < Date.now() / 1000) await this.refresh();
      return key(this.tokens, "access_token");
    });
  }

  async tenantId(): Promise<string> {
    if (this.tenant) return this.tenant;
    const r = await http(CONNECTIONS_URL, {
      headers: { Authorization: `Bearer ${await this.accessToken()}`, Accept: "application/json" },
    });
    const text = await r.text();
    if (r.status !== 200) throw new RuntimeErr(`Tenants lookup failed: HTTP ${r.status}`);
    const conns = JSON.parse(text);
    if (!conns?.length) throw new RuntimeErr("No Xero tenants connected; re-run xero-deep-init.");
    return (this.tenant = key(conns[0], "tenantId"));
  }
}

// ---- API client: auth + tenant headers, pagination, 429/5xx backoff ----

export type Ymd = { y: number; m: number; d: number };
type Params = Record<string, string | number>;
type Page = { page?: number | null; pageSize?: number };
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const esc = (v: string) => v.replaceAll('"', '""');
const clamp = (n: number) => Math.max(1, Math.min(Math.trunc(n), MAX_PAGE_SIZE));

export class XeroClient {
  auth = new XeroAuth();
  sem = new Gate(5);

  async request(path: string, params: Params, attempt = 0): Promise<any> {
    const r = await this.sem.run(async () => {
      const tok = await this.auth.accessToken(), tid = await this.auth.tenantId();
      try {
        const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string]));
        const res = await http(`${API_BASE}${path}?${qs}`, {
          headers: { Authorization: `Bearer ${tok}`, "Xero-tenant-id": tid, Accept: "application/json" },
        });
        return { status: res.status, retryAfter: res.headers.get("Retry-After"), text: await res.text() };
      } catch (e) {
        if ((e as Error)?.name === "TimeoutError") throw new XeroError(`timeout: ${(e as Error).message}`);
        throw e;
      }
    });
    if (r.status === 401 && attempt === 0) {
      await this.auth.accessToken(true);
      return this.request(path, params, attempt + 1);
    }
    if (r.status === 429) {
      const h = r.retryAfter || "0", n = Number(h);
      if (Number.isNaN(n)) throw new ValueErr(`could not convert string to float: ${pyRepr(h)}`);
      const ra = n || null;
      if (attempt >= 5 || (ra && ra > 65)) {
        throw new XeroError(`rate limited; Retry-After=${ra ? pyFloat(ra) : "None"}s`, 429, ra);
      }
      await sleep(ra || Math.min(2 ** attempt, 30));
      return this.request(path, params, attempt + 1);
    }
    if (r.status >= 400) {
      if (r.status >= 500 && attempt < 2) {
        await sleep(Math.min(2 ** attempt, 5));
        return this.request(path, params, attempt + 1);
      }
      throw new XeroError(`HTTP ${r.status} ${cut(r.text, 200)}`, r.status);
    }
    return pyParse(r.text);
  }

  async *paginate(path: string, base: Params, k: string, page: number | null, pageSize: number) {
    let n = page ?? 1;
    while (true) {
      const items = (await this.request(path, { ...base, page: n }))?.[k] || [];
      yield* items;
      if (page != null || items.length < pageSize) return;
      n++;
    }
  }

  invoices(o: Page & { contactId?: string | null; statuses?: string[] | null; dateFrom?: Ymd | null; dateTo?: Ymd | null }) {
    const ps = clamp(o.pageSize ?? DEFAULT_PAGE_SIZE);
    const base: Params = { pageSize: ps };
    if (o.statuses?.length) base.Statuses = o.statuses.filter((s) => s?.trim()).map((s) => s.trim().toUpperCase()).join(",");
    if (o.contactId) base.ContactIDs = o.contactId;
    const w = [o.dateFrom && `Date>=DateTime(${o.dateFrom.y}, ${o.dateFrom.m}, ${o.dateFrom.d})`,
               o.dateTo && `Date<=DateTime(${o.dateTo.y}, ${o.dateTo.m}, ${o.dateTo.d})`].filter(Boolean).join("&&");
    if (w) base.where = w;
    return this.paginate("/Invoices", base, "Invoices", o.page ?? null, ps);
  }

  contacts(o: Page & { name?: string | null; email?: string | null; includeArchived?: boolean; allContacts?: boolean }) {
    const ps = clamp(o.pageSize ?? DEFAULT_PAGE_SIZE);
    const base: Params = { pageSize: ps };
    const wp = [!o.allContacts && "IsCustomer==true", o.name && `Name.Contains("${esc(o.name)}")`,
                o.email && `EmailAddress.Contains("${esc(o.email)}")`].filter(Boolean);
    if (wp.length) base.where = wp.join("&&");
    if (o.includeArchived) base.includeArchived = "true";
    return this.paginate("/Contacts", base, "Contacts", o.page ?? null, ps);
  }
}
