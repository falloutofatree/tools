# trello-board-peek `v2.0.0 · 2026-12-03`

Peek at a Trello board: list its open cards grouped by list, optionally filtered by one list or by due date. Read-only, no caching.

## What it does

Adds three slash commands:

- `/trello [board-url]` - full board view; defaults to your `TRELLO_DEFAULT_BOARD` if no URL given.
- `/trello-list <name>` - peek at one list (case-insensitive substring match).
- `/trello-due-soon [days]` - cards due within N days (default 7), with overdue items in a banner at the top.

Also bundles a `trello-board-peek` skill for natural-language discovery ("what's on my Trello board?").

## Requirements

Node.js 22.18+ on the 22 line, or 24.3+. The script is TypeScript run directly by Node's built-in type stripping, with no runtime dependencies and no build or install step. (Node 24.0-24.2 also work but print an experimental warning. Node 23 is end-of-life and unsupported.)

Behind an HTTPS proxy: Node's `fetch` ignores `HTTPS_PROXY` unless you also set `NODE_USE_ENV_PROXY=1` (Node 22.21+ / 24.5+).

## Credentials

Reads `TRELLO_API_KEY`, `TRELLO_TOKEN`, and (optional) `TRELLO_DEFAULT_BOARD` from `process.env`. Set them in your shell init — `~/.zshenv` is sourced by non-interactive shells, which is what slash command bash invocations run as:

```bash
export TRELLO_API_KEY="..."
export TRELLO_TOKEN="..."
export TRELLO_DEFAULT_BOARD="https://trello.com/b/yourshortlink"  # optional
```

Then `source ~/.zshenv` or open a new terminal.

Get the API key and token from a Power-Up at https://trello.com/power-ups/admin.

## Script reference

Source: `scripts/list_cards.ts` (entry point) and `scripts/lib.ts` (logic). Run it directly with `--help` for the full flag list.

Common invocations:

```bash
# Default board, all lists
node scripts/list_cards.ts

# Explicit board (overrides TRELLO_DEFAULT_BOARD)
node scripts/list_cards.ts "https://trello.com/b/NfmI6req"

# One list (case-insensitive substring match)
node scripts/list_cards.ts --list "Critical Path"

# Cards due within N days, overdue items in a banner at top
node scripts/list_cards.ts --due-within 7

# --due-within alone defaults to 7
node scripts/list_cards.ts --due-within

# Combine: due-soon items on a single list
node scripts/list_cards.ts --list "This week" --due-within 14
```

Key behaviors:

- Plain text output, grouped by list, with per-section card counts. Cards show due dates and labels when present.
- `--json` returns the board as JSON instead of formatted text. It honors `--list` and `--due-within`; when `--due-within` is set, overdue cards are pulled into a separate `overdue` key.
- Read-only; never mutates the board.
- Credentials are sent in the `Authorization` header (`OAuth oauth_consumer_key=..., oauth_token=...`), never in the request URL, so they stay out of proxy and server access logs.
- Archived/closed lists and cards are excluded.
- One API call per invocation. Trello rate limits: 300 req/10s per key, 100 req/10s per token.

## Development

Type checking needs dev dependencies (`typescript`, `@types/node`); runtime does not.

```bash
npm install
npm run typecheck
```

`scripts/*.ts` must use only erasable TypeScript syntax (no `enum`, `namespace`, or parameter properties) so Node can strip the types without a build. `tsconfig.json` enforces this with `erasableSyntaxOnly`.
