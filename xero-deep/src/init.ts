#!/usr/bin/env node
// One-shot bootstrap for the initial Xero refresh token (OAuth PKCE). See README step 3.

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { RuntimeErr, TOKEN_URL, basicAuth, http, key, saveTokens, settings, withStoreLock } from "./lib.ts";

const REDIRECT_URI = "http://localhost:5005/callback";
const SCOPES = "offline_access accounting.invoices.read accounting.contacts.read accounting.settings.read";
const die = (msg: string): never => { console.error(msg); process.exit(1); };

let s!: ReturnType<typeof settings>;
try { s = settings(); } catch (e) { if (e instanceof RuntimeErr) die(e.message); throw e; }

const verifier = randomBytes(48).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(16).toString("base64url");
const url = "https://login.xero.com/identity/connect/authorize?" + new URLSearchParams({
  response_type: "code", client_id: s.cid, redirect_uri: REDIRECT_URI, scope: SCOPES, state,
  code_challenge: challenge, code_challenge_method: "S256",
});
console.log(`\nOpen this URL in a browser signed into Xero, approve consent:\n\n${url}\n`);

/** Bind localhost:5005, wait (10 min max) for a request carrying code or error, return its params. */
const cap = await new Promise<Record<string, string | null> | null>((resolve) => {
  const srv = createServer((req, res) => {
    const qs = URL.parse(req.url ?? "/", "http://localhost")?.searchParams ?? new URLSearchParams();
    const get = (k: string) => qs.getAll(k).find((v) => v !== "") ?? null; // parse_qs drops blanks
    const hit = get("code") !== null || get("error") !== null;
    const v = Object.fromEntries(["code", "state", "error", "error_description"].map((k) => [k, get(k)]));
    res.writeHead(200, { Connection: "close" }).end("Captured. You can close this tab.");
    if (hit) res.on("close", () => done(v)); // after the reply is flushed, or the client drops
  });
  const timer = setTimeout(() => done(null), 600_000);
  let finished = false;
  function done(v: Record<string, string | null> | null) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    srv.close();
    srv.closeAllConnections();
    resolve(v);
  }
  srv.listen(5005, "127.0.0.1");
});

if (!cap) die("Timed out (10 min).");
if (cap!.error) die(`Xero error: ${cap!.error} - ${cap!.error_description ?? "None"}`);
if (cap!.state !== state) die("OAuth state mismatch.");
if (!cap!.code) die("No code returned.");

const r = await http(TOKEN_URL, {
  method: "POST",
  headers: { Authorization: basicAuth(s.cid, s.cs), "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code: cap!.code!, redirect_uri: REDIRECT_URI,
    code_verifier: verifier, client_id: s.cid }),
});
if (r.status !== 200) die(`Exchange failed: ${r.status} ${r.text}`);
const d = JSON.parse(r.text);
const tokens = {
  access_token: key(d, "access_token"),
  refresh_token: key(d, "refresh_token"),
  expires_at: Date.now() / 1000 + Number(d.expires_in ?? 1800),
};
await withStoreLock(s.store, async () => saveTokens(s.store, tokens));
console.log(`\nDone. Token saved to ${s.store}.`);
// The refresh token is a secret: point at it rather than printing it.
console.log(`\nOptional bootstrap fallback: set XERO_REFRESH_TOKEN to the "refresh_token" value in that file.`);
