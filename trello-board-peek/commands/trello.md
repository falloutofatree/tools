---
description: List open cards on the default Trello board (or a board URL if passed), grouped by list
argument-hint: [board-url-or-shortlink]
---

Run this on the user's local shell (Desktop Commander or equivalent host-execution tool), NOT the workspace sandbox. The script needs Node.js >= 22.18, the user's shell env (`TRELLO_API_KEY`, `TRELLO_TOKEN`) and network access to `api.trello.com`. Show the output verbatim.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/list_cards.ts" "$ARGUMENTS"
```
