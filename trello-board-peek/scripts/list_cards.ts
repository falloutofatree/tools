#!/usr/bin/env node
/**
 * trello-board-peek: list open cards on a Trello board, grouped by list.
 *
 * Reads TRELLO_API_KEY, TRELLO_TOKEN, and (optionally) TRELLO_DEFAULT_BOARD from
 * the environment. Runs on Node 22.18+ / 24.3+ via native type stripping, so only
 * erasable TypeScript syntax is allowed here. No runtime dependencies.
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

import { parseArgs } from "node:util";

const API_BASE = "https://api.trello.com/1";
const SHORT_LINK_RE = /(?:trello\.com\/b\/)?([A-Za-z0-9_-]{6,})/;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DUE_WITHIN = 7;
const TIMEOUT_MS = 20_000;
// Printable ASCII except space and double quote: safe inside the quoted auth header.
const HEADER_SAFE_RE = /^[!#-~]+$/;

const HELP = `usage: list_cards.ts [-h] [-l NAME] [-d [DAYS]] [-j] [board]

List open cards on a Trello board, grouped by list.

  board                    Board URL or short link. Falls back to TRELLO_DEFAULT_BOARD.
  -l, --list NAME          Filter to lists whose name contains NAME (case-insensitive).
  -d, --due-within [DAYS]  Cards due within DAYS (default ${DEFAULT_DUE_WITHIN} if no value). Overdue in a banner at top.
  -j, --json               Emit JSON instead of formatted text. Honors --list and --due-within;
                           when --due-within is set, overdue cards are returned under an 'overdue' key.
  -h, --help               Show this help and exit.
`;

interface Card {
  id: string;
  name: string;
  idList: string;
  due?: string | null;
  labels?: { name?: string }[];
}

interface List {
  id: string;
  name: string;
  pos?: number;
}

interface Board {
  name?: string;
  shortUrl?: string;
  lists?: List[];
  cards?: Card[];
  overdue?: Card[];
}

function die(msg: string, code = 1): never {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function parseCli() {
  // --due-within takes an optional value, which util.parseArgs can't express:
  // supply the default when the flag is last or followed by another option.
  const args = process.argv.slice(2);
  const i = args.findIndex((a) => a === "-d" || a === "--due-within");
  if (i >= 0 && (args[i + 1] === undefined || args[i + 1]!.startsWith("-"))) {
    args.splice(i + 1, 0, String(DEFAULT_DUE_WITHIN));
  }
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        list: { type: "string", short: "l" },
        "due-within": { type: "string", short: "d" },
        json: { type: "boolean", short: "j" },
      },
    });
  } catch (err) {
    die((err as Error).message, 2);
  }
}

function getCredentials(): { key: string; token: string } {
  const creds = {
    TRELLO_API_KEY: (process.env.TRELLO_API_KEY ?? "").trim(),
    TRELLO_TOKEN: (process.env.TRELLO_TOKEN ?? "").trim(),
  };
  const entries = Object.entries(creds);
  const missing = entries.filter(([, v]) => !v).map(([n]) => n);
  if (missing.length) die(`missing env var(s): ${missing.join(", ")}.`);
  // Name the variable only, never echo the value.
  const malformed = entries.filter(([, v]) => !HEADER_SAFE_RE.test(v)).map(([n]) => n);
  if (malformed.length) {
    die(`invalid character in env var(s): ${malformed.join(", ")} (spaces, quotes and control characters are not allowed).`);
  }
  return { key: creds.TRELLO_API_KEY, token: creds.TRELLO_TOKEN };
}

function describeNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === "TimeoutError") return "timed out";
  return err.cause instanceof Error ? err.cause.message : err.message;
}

/** One call: board metadata + open lists + open cards on each list. */
async function fetchBoard(shortLink: string, key: string, token: string): Promise<Board> {
  const params = new URLSearchParams({
    lists: "open",
    list_fields: "name,pos",
    cards: "open",
    card_fields: "name,idList,due,shortUrl,labels",
    fields: "name,shortUrl",
  });

  // Like Python's urlopen(timeout=20), the limit applies to each wait (connect,
  // headers, every body chunk), not to the whole download.
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(new DOMException("timed out", "TimeoutError")), TIMEOUT_MS);
  };

  let ok = false;
  let status = 0;
  let text = "";
  try {
    arm();
    const resp = await fetch(`${API_BASE}/boards/${encodeURIComponent(shortLink)}?${params}`, {
      // Credentials go in the header, never the URL, so they stay out of access logs.
      headers: {
        Accept: "application/json",
        Authorization: `OAuth oauth_consumer_key="${key}", oauth_token="${token}"`,
      },
      signal: ac.signal,
    });
    ({ ok, status } = resp);
    if (status === 401) die("401 Unauthorized: check TRELLO_API_KEY/TRELLO_TOKEN and board access.");
    if (status === 404) die(`404: board '${shortLink}' not found or inaccessible.`);
    if (resp.body) {
      const decoder = new TextDecoder();
      for await (const chunk of resp.body) {
        arm();
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
    }
  } catch (err) {
    die(`network error: ${describeNetworkError(err)}`);
  } finally {
    clearTimeout(timer);
  }

  if (!ok) die(`API error ${status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text) as Board;
  } catch {
    die("API returned a response that is not valid JSON.");
  }
}

/** Trello returns due dates as ISO 8601 strings. null if no due set or unparseable. */
function parseDue(card: Card): number | null {
  if (!card.due) return null;
  const t = Date.parse(card.due);
  return Number.isNaN(t) ? null : t;
}

function formatCardLine(card: Card): string {
  const bits = [`- ${card.name}`];
  if (card.due) bits.push(`(due ${card.due.slice(0, 10)})`);
  const labels = (card.labels ?? []).map((l) => l.name).filter(Boolean);
  if (labels.length) bits.push(`[${labels.join(", ")}]`);
  return bits.join(" ");
}

/**
 * Apply --list and --due-within, returning a board with filtered `lists` and
 * `cards`. When dueWithinDays is set, past-due cards are pulled out under an
 * `overdue` key so text and JSON output share one view.
 */
function filterBoard(board: Board, listFilter: string | undefined, dueWithinDays: number | undefined): Board {
  const rawLists = [...(board.lists ?? [])].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));
  let lists = rawLists;
  if (listFilter) {
    const needle = listFilter.toLowerCase();
    lists = rawLists.filter((l) => l.name.toLowerCase().includes(needle));
    if (!lists.length) die(`no list matches '${listFilter}'.`);
  }

  const keptListIds = new Set(lists.map((l) => l.id));
  const cards = (board.cards ?? []).filter((c) => keptListIds.has(c.idList));

  if (dueWithinDays === undefined) return { ...board, lists, cards };

  const now = Date.now();
  const cutoff = now + dueWithinDays * DAY_MS;
  const within: Card[] = [];
  const overdue: Card[] = [];
  for (const c of cards) {
    const due = parseDue(c);
    if (due === null) continue;
    if (due < now) overdue.push(c);
    else if (due <= cutoff) within.push(c);
  }
  // Plain code-unit comparison, not localeCompare: ISO strings sort correctly as-is.
  overdue.sort((a, b) => ((a.due ?? "") < (b.due ?? "") ? -1 : (a.due ?? "") > (b.due ?? "") ? 1 : 0));
  return { ...board, lists, cards: within, overdue };
}

function formatText(board: Board, dueWithinDays: number | undefined): string {
  const lines: string[] = [];
  const lists = board.lists ?? [];
  const cardsByList = new Map<string, Card[]>();
  for (const c of board.cards ?? []) {
    cardsByList.set(c.idList, [...(cardsByList.get(c.idList) ?? []), c]);
  }
  const overdue = board.overdue ?? [];

  const visibleTotal = lists.reduce((n, l) => n + (cardsByList.get(l.id)?.length ?? 0), 0);
  const summary =
    dueWithinDays !== undefined
      ? `${plural(lists.length, "list")}, ${plural(visibleTotal, "card")} due within ${dueWithinDays}d`
      : `${plural(lists.length, "list")}, ${plural(visibleTotal, "open card")}`;
  let header = `Board: ${board.name ?? "(unnamed board)"}`;
  if (board.shortUrl) header += ` (${board.shortUrl})`;
  lines.push(`${header} - ${summary}`, "");

  if (overdue.length) {
    lines.push(`!! OVERDUE (${overdue.length}) !!`, ...overdue.map(formatCardLine), "");
  }

  // When filtering by due date, hide empty lists so the output stays focused.
  const hideEmpty = dueWithinDays !== undefined;
  let renderedAny = false;
  for (const lst of lists) {
    const bucket = cardsByList.get(lst.id) ?? [];
    if (hideEmpty && !bucket.length) continue;
    renderedAny = true;
    lines.push(`== ${lst.name} (${bucket.length}) ==`);
    lines.push(...(bucket.length ? bucket.map(formatCardLine) : ["(empty)"]), "");
  }

  if (hideEmpty && !renderedAny && !overdue.length) {
    lines.push(`(no cards due within ${dueWithinDays}d and nothing overdue)`, "");
  }

  return lines.join("\n").trimEnd() + "\n";
}

const { values, positionals } = parseCli();
if (values.help) {
  process.stdout.write(HELP);
} else {
  if (positionals.length > 1) die(`unrecognized arguments: ${positionals.slice(1).join(" ")}`, 2);
  const rawDue = values["due-within"];
  if (rawDue !== undefined && !/^-?\d+$/.test(rawDue.trim())) die(`invalid --due-within value: '${rawDue}'`, 2);
  const dueWithin = rawDue === undefined ? undefined : Number.parseInt(rawDue, 10);

  const boardArg = positionals[0] || (process.env.TRELLO_DEFAULT_BOARD ?? "").trim();
  if (!boardArg) die("no board specified and TRELLO_DEFAULT_BOARD is not set.");
  if (!boardArg.trim()) die("empty board identifier");
  const shortLink = SHORT_LINK_RE.exec(boardArg.trim())?.[1] ?? die(`can't parse short link from: '${boardArg.trim()}'`);

  const { key, token } = getCredentials();
  const board = filterBoard(await fetchBoard(shortLink, key, token), values.list, dueWithin);
  process.stdout.write(values.json ? JSON.stringify(board, null, 2) + "\n" : formatText(board, dueWithin));
}
