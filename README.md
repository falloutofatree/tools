# tools

Personal AI tools, installable as a plugin marketplace.

## Plugins

- [`ai-sync`](ai-sync/) - tools for keeping AI preferences, instructions, and config in sync across AI apps and agents.
- [`gsc-domain-verify`](gsc-domain-verify/) - verify a domain in Google Search Console via the Site Verification API and a DNS TXT record. Requires browser interaction.
- [`handoff`](handoff/) - write or update a terse handoff `.md` file capturing the current work, so it's easy to understand and pick up later; also surfaces gotchas inline as they arise.
- [`trello-board-peek`](trello-board-peek/) - peek at a Trello board: list its open cards grouped by list, optionally filtered.
- [`xero-deep`](xero-deep/) - slash commands for invoice-level and per-customer data from Xero. Requires the xero-deep MCP server to also be registered (see its README).

## MCP servers

- [`xero-deep`](xero-deep/) - invoice-level and per-customer data from Xero. Complementary to the official Xero MCP connector at mcp.xero.com. Also available as a plugin (above) for slash command support.

## Install

### Plugins

In Claude (Cowork or Claude Code; these commands are Claude-specific), add this marketplace by GitHub URL, then install a plugin:

```bash
claude plugin marketplace add https://github.com/falloutofatree/tools.git
claude plugin install trello-board-peek@tools
```

### MCP servers

MCP servers are installed per-server, not via the marketplace. See each server's README for setup - e.g. [`xero-deep/README.md`](xero-deep/README.md) covers the Node.js install (`npm ci`) and the `claude mcp add` registration step.

## License

[MIT](LICENSE).
