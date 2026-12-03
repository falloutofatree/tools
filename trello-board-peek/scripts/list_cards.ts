#!/usr/bin/env node
/**
 * trello-board-peek CLI entry point. Requires Node >= 22.18 (native type stripping).
 *
 * Usage:
 *     list_cards.ts [BOARD] [--list NAME] [--due-within [DAYS]] [--json]
 *
 * Examples:
 *     list_cards.ts                                  # uses TRELLO_DEFAULT_BOARD
 *     list_cards.ts https://trello.com/b/a1BPiyZO    # explicit override
 *     list_cards.ts --list "Critical Path"           # default board, one list
 *     list_cards.ts --due-within 7                   # cards due in next week
 */

import { main } from "./lib.ts";

process.exitCode = await main(process.argv.slice(2));
