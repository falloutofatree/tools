# xero-deep `v2.0.0 · 2026-12-04`

MCP server and plugin exposing invoice-level and per-customer data from Xero. Complementary to the [official Xero MCP connector](https://mcp.xero.com). Works with Claude and other MCP-compatible AI clients; the plugin and its slash commands are for Claude.

## What it does

Adds three slash commands (requires the plugin to be installed — see [Install as a plugin](#install-as-a-plugin)):

- `/xero-invoices [status] [date_from] [date_to]` - filterable invoice list.
- `/xero-customers <name-or-email>` - search customers by name or email.
- `/xero-revenue <customer-id|name|email> <date_from> <date_to>` - total PAID revenue for one customer in a timeframe.

Also exposes three read-only MCP tools (available to your AI client directly once the MCP server is registered), naming follows the official connector's `get_*` convention:

- `get_invoices(customer_id?, status?, date_from?, date_to?, page?, page_size?)` - filterable invoice list. Dates are `YYYY-MM-DD`. `page_size` is `1-1000` (default `100`).
- `get_customer_revenue(customer_id, date_from, date_to)` - sum of `PAID` invoices for one customer in the timeframe.
- `get_customers(name?, email?, include_archived?, all_contacts?, page?, page_size?)` - search Xero Contacts and return `customer_id`, name, email, status. Filters AND together; at least one is required. Defaults to `IsCustomer=true` only; pass `all_contacts=true` to include suppliers/vendors.

`customer_id` maps to Xero's `ContactID`.

## Install as a plugin

To get the slash commands, install xero-deep as a plugin from the `tools` marketplace (Claude-specific commands):

```bash
claude plugin marketplace add https://github.com/falloutofatree/tools.git
claude plugin install xero-deep@tools
```

The plugin does not bundle the MCP server — you still need to complete the [Setup](#setup) steps below and register the server separately.

## Migrating from 1.x (Python)

2.0.0 is a TypeScript port with identical tools, outputs, env vars and token store. Only the install and launch commands change:

1. In your checkout, pull and run `npm ci` (see [Install](#2-install)). The old `.venv` can be deleted.
2. Re-register the MCP server with the absolute paths to `node` and `src/server.ts` (see [Running](#running)), replacing the old `.venv/bin/xero-deep` entry.

The token store (`~/.xero-deep/tokens.json`) carries over as-is; no need to re-run init. Error messages that pointed at `xero-deep-init` now name `node src/init.ts`, and HTTP timeouts are now 30s without progress (waiting for headers, or between body chunks) rather than 30s total. The old commands map to `xero-deep` -> `node src/server.ts`, `xero-deep-init` -> `node src/init.ts`, `xero-deep-smoke` -> `node src/smoke.ts`.

## Setup

### 1. Register a Xero app

- Visit https://developer.xero.com/app/manage and click `New app`.
- Name your app. Can't contain the word `Xero`.
- App type: `Web app`.
- Agree to requirements.
- OAuth 2.0 redirect URI: `http://localhost:5005/callback`.
- Note the `Client id` and generate a `Client secret`.

### 2. Install

Node.js 22.18+ on the 22 line, or 24.3+. The `.ts` files run directly via Node's built-in type stripping, with no build step. (Node 24.0-24.2 also work but print an experimental warning. Node 23 is end-of-life and unsupported.)

```bash
cd path/to/xero-deep
npm ci
```

Runtime dependencies: `@modelcontextprotocol/sdk` and `zod`. Commands below run from the `xero-deep` directory.

Behind an HTTPS proxy: Node's `fetch` ignores `HTTPS_PROXY` unless you also set `NODE_USE_ENV_PROXY=1` (Node 22.21+ / 24.5+). The 1.x Python version (httpx) honored `HTTPS_PROXY` by default. Custom CAs go in `NODE_EXTRA_CA_CERTS`.

### 3. Mint the initial refresh token

- Export the `Client id` and `Client secret` from step 1 as `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET`.
- Run `node src/init.ts`.
- Open the URL it shows in a browser signed into Xero.
- Pick your organization and click `Allow access`.

Under the hood, `node src/init.ts`:

- Generates the PKCE verifier and challenge.
- Builds the Xero authorize URL and starts a local listener on `http://localhost:5005/callback`.
- Catches Xero's redirect after you approve consent and validates the OAuth `state` to prevent CSRF.
- Exchanges the authorization code for an access token + refresh token.
- Writes the token set atomically to `~/.xero-deep/tokens.json` (mode `0600`). It does not print the refresh token; copy it from that file if you want the `XERO_REFRESH_TOKEN` fallback.

### 4. Persist env vars

Required:

```bash
export XERO_CLIENT_ID="..."
export XERO_CLIENT_SECRET="..."
```

Optional:

```bash
export XERO_REFRESH_TOKEN="..."        # fallback if ~/.xero-deep/tokens.json goes missing
export XERO_TENANT_ID="..."            # your specific Xero organization (set if you have more than one)
export XERO_TOKEN_STORE_PATH="..."     # override default ~/.xero-deep/tokens.json
```

Put these in `~/.zshenv` (macOS/Linux). Cowork and Claude Code read from the same place (as can other MCP clients) — Claude Code inherits your shell env directly, and xero-deep falls back to sourcing `~/.zshenv` itself when launched by a GUI app that doesn't pass shell env through. No need to duplicate secrets into any MCP client's config.

If you're on bash/fish or Windows, export them however your shell/OS prefers. xero-deep will use them as long as they're in its process env at startup.

`XERO_TOKEN_STORE_PATH` is for cases where you want the token file somewhere other than `~/.xero-deep/tokens.json` - e.g. alongside the project (`./.xero_tokens.json`), a shared `/Users/Shared/` location, a directory backed up differently, or a per-environment path on a CI worker. Most setups never need to set it.

### 5. Smoke test

```bash
node src/smoke.ts
node src/smoke.ts --name "Acme"           # also exercises get_customers
```

The basic invocation walks a timeframe of recent paid invoices and totals one customer's revenue. To pin a specific customer with `--customer-id <ContactID>`, grab a `ContactID` from the JSON output of the previous run, or call `get_customers` (via your AI client or `node src/smoke.ts --name`).

## Running

xero-deep runs as an MCP server over stdio - JSON-RPC messages on stdin/stdout, logs on stderr.

```bash
node src/server.ts
node src/server.ts --version
```

To stop the server in a terminal, press **Ctrl+C**, or **Ctrl+D** to close stdin (it exits once any in-flight request finishes).

GUI MCP clients don't have your shell's `PATH`, so every registration below uses two absolute paths:

- the `node` binary: run `which node` (with nvm/fnm/Volta this is a version-specific path; re-register after switching Node versions);
- the entry script: run `echo "$PWD/src/server.ts"` from the `xero-deep` directory.

### Register with Cowork

Edit `~/Library/Application Support/Claude/claude_desktop_config.json`:

```jsonc
{
  "mcpServers": {
    "xero-deep": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/xero-deep/src/server.ts"]
    }
  }
}
```

Use the absolute paths from above. No `env` block is needed; xero-deep sources `~/.zshenv` itself at startup when env vars aren't already in its process env. Quit and relaunch Cowork after editing.

### Register with Claude Code

```bash
claude mcp add xero-deep --scope user -- /absolute/path/to/node /absolute/path/to/xero-deep/src/server.ts
claude mcp list
```

Or, from the `xero-deep` directory, let the shell fill in both paths:

```bash
claude mcp add xero-deep --scope user -- "$(which node)" "$PWD/src/server.ts"
```

If you registered 1.x, remove it first with `claude mcp remove xero-deep --scope user`.

### Register with other MCP clients

Any MCP client that supports stdio servers can run xero-deep. Use the absolute `node` path as the command and the absolute `src/server.ts` path as its only argument (same as above) in that client's MCP server configuration.

## What's cached

- **Refresh tokens**, in `~/.xero-deep/tokens.json` (mode 0600). Xero rotates the refresh token every time xero-deep exchanges it for a fresh access token, which happens whenever the cached access token is within 60 seconds of expiry (~30 min lifetime). The new value is written to a fresh `0600` tmp file, fsynced and renamed into place, so a crash mid-rotation can't leave a partial or world-readable file. Refreshes are serialized across processes by a `tokens.json.lock` file, so several clients (e.g. Cowork and Claude Code) can share one store: a process that finds a newer token on disk adopts it instead of refreshing again. Concurrent 401s trigger a single forced refresh. The exported `XERO_REFRESH_TOKEN` is only used to bootstrap the store if the file is missing.
- **Tenant ID**, in memory for the process lifetime. Resolved once via `/connections` on the first API call (concurrent first calls share one lookup).

No invoice or customer data is cached. Every `get_*` call hits Xero.

## Rate limits

Xero allows:

- 60 calls per minute per tenant
- 5,000 calls per day per tenant
- 5 concurrent calls per tenant
- 10,000 calls per minute app-wide

The client caps in-flight requests at 5, honors `Retry-After` on every 429, and retries up to 5 times for waits under ~65s. Longer waits surface as a structured error with `retry_after_s`.

## Future ideas

- Basic caching of the customer directory.
- Initiating changes in Xero - create/update invoices, payments, customers.
