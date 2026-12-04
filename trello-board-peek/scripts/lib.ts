/**
 * trello-board-peek: list open cards on a Trello board, grouped by list.
 *
 * Reads TRELLO_API_KEY, TRELLO_TOKEN, and (optionally) TRELLO_DEFAULT_BOARD from
 * the environment. Zero runtime dependencies; runs on Node >= 22.18 via native
 * type stripping, so only erasable TypeScript syntax is allowed here.
 */

import { parseArgs } from "node:util";

export const API_BASE = "https://api.trello.com/1";
const SHORT_LINK_RE = /(?:trello\.com\/b\/)?([A-Za-z0-9_-]{6,})/;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DUE_WITHIN = 7;
const TIMEOUT_MS = 20_000;
// Printable ASCII except space and double quote.
const HEADER_SAFE_RE = /^[!#-~]+$/;

export interface TrelloLabel {
  name?: string;
  [key: string]: unknown;
}

export interface TrelloCard {
  id: string;
  name: string;
  idList: string;
  due?: string | null;
  shortUrl?: string;
  labels?: TrelloLabel[];
  [key: string]: unknown;
}

export interface TrelloList {
  id: string;
  name: string;
  pos?: number;
  [key: string]: unknown;
}

export interface Board {
  name?: string;
  shortUrl?: string;
  lists?: TrelloList[];
  cards?: TrelloCard[];
  [key: string]: unknown;
}

export interface FilteredBoard extends Board {
  lists: TrelloList[];
  cards: TrelloCard[];
  overdue?: TrelloCard[];
}

/** Expected failure: printed as `error: <message>` and exits with `code`. */
export class CliError extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Pick the board: explicit CLI arg wins, else TRELLO_DEFAULT_BOARD. */
export function resolveBoard(cliValue: string | undefined, env: NodeJS.ProcessEnv): string {
  if (cliValue) return cliValue;
  const fromEnv = (env.TRELLO_DEFAULT_BOARD ?? "").trim();
  if (fromEnv) return fromEnv;
  throw new CliError("no board specified and TRELLO_DEFAULT_BOARD is not set.");
}

/** Extract the board short link from a URL or pass through a bare one. */
export function parseShortLink(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new CliError("empty board identifier");
  const m = SHORT_LINK_RE.exec(trimmed);
  if (!m) throw new CliError(`can't parse short link from: ${JSON.stringify(trimmed)}`);
  return m[1]!;
}

export function getCredentials(env: NodeJS.ProcessEnv): { key: string; token: string } {
  const key = (env.TRELLO_API_KEY ?? "").trim();
  const token = (env.TRELLO_TOKEN ?? "").trim();
  const missing = (
    [
      ["TRELLO_API_KEY", key],
      ["TRELLO_TOKEN", token],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([n]) => n);
  if (missing.length) throw new CliError(`missing env var(s): ${missing.join(", ")}.`);
  // Values go inside a quoted header; reject anything that could break it.
  // Name the variable only, never echo the value.
  const malformed = (
    [
      ["TRELLO_API_KEY", key],
      ["TRELLO_TOKEN", token],
    ] as const
  )
    .filter(([, v]) => !HEADER_SAFE_RE.test(v))
    .map(([n]) => n);
  if (malformed.length) {
    throw new CliError(`invalid character in env var(s): ${malformed.join(", ")} (spaces, quotes and control characters are not allowed).`);
  }
  return { key, token };
}

/** Trello key+token auth via header, so credentials never appear in the URL. */
export function authHeader(key: string, token: string): string {
  return `OAuth oauth_consumer_key="${key}", oauth_token="${token}"`;
}

/** One call: board metadata + open lists + open cards on each list. */
export async function fetchBoard(
  shortLink: string,
  key: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Board> {
  const params = new URLSearchParams({
    lists: "open",
    list_fields: "name,pos",
    cards: "open",
    card_fields: "name,idList,due,shortUrl,labels",
    fields: "name,shortUrl",
  });
  const url = `${API_BASE}/boards/${encodeURIComponent(shortLink)}?${params}`;

  // Like Python's urlopen(timeout=20), the limit applies to each wait (connect,
  // headers, every body chunk), not to the whole download.
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(new DOMException("timed out", "TimeoutError")), TIMEOUT_MS);
  };

  try {
    let resp: Response;
    let text: string;
    try {
      arm();
      resp = await fetchImpl(url, {
        headers: { Accept: "application/json", Authorization: authHeader(key, token) },
        signal: ac.signal,
      });
      if (resp.status === 401) {
        throw new CliError("401 Unauthorized: check TRELLO_API_KEY/TRELLO_TOKEN and board access.");
      }
      if (resp.status === 404) {
        throw new CliError(`404: board '${shortLink}' not found or inaccessible.`);
      }
      text = await readBody(resp, arm);
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`network error: ${describeNetworkError(err)}`);
    }

    if (!resp.ok) throw new CliError(`API error ${resp.status}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text) as Board;
    } catch {
      throw new CliError("API returned a response that is not valid JSON.");
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Read the body as UTF-8, re-arming the idle timeout on every chunk. */
async function readBody(resp: Response, arm: () => void): Promise<string> {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    arm();
    text += decoder.decode(value, { stream: true });
  }
}

function describeNetworkError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError") return "timed out";
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return cause.message;
    return err.message;
  }
  return String(err);
}

/** Trello returns due dates as ISO 8601 strings. null if no due set or unparseable. */
export function parseDue(card: TrelloCard): Date | null {
  if (!card.due) return null;
  const t = Date.parse(card.due);
  return Number.isNaN(t) ? null : new Date(t);
}

export function formatCardLine(card: TrelloCard): string {
  const bits = [`- ${card.name}`];
  if (card.due) bits.push(`(due ${card.due.slice(0, 10)})`);
  const labels = (card.labels ?? []).map((l) => l.name).filter((n): n is string => Boolean(n));
  if (labels.length) bits.push(`[${labels.join(", ")}]`);
  return bits.join(" ");
}

/**
 * Apply --list and --due-within, returning a board with filtered `lists` and
 * `cards`. When dueWithinDays is set, past-due cards are pulled out under an
 * `overdue` key so text and JSON output share one view.
 */
export function filterBoard(
  board: Board,
  listFilter: string | undefined,
  dueWithinDays: number | undefined,
  now: Date = new Date(),
): FilteredBoard {
  const rawLists = [...(board.lists ?? [])].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));
  let lists = rawLists;
  if (listFilter) {
    const needle = listFilter.toLowerCase();
    lists = rawLists.filter((l) => l.name.toLowerCase().includes(needle));
    if (!lists.length) throw new CliError(`no list matches '${listFilter}'.`);
  }

  const keptListIds = new Set(lists.map((l) => l.id));
  const cards = (board.cards ?? []).filter((c) => keptListIds.has(c.idList));

  if (dueWithinDays === undefined) return { ...board, lists, cards };

  const nowMs = now.getTime();
  const cutoffMs = nowMs + dueWithinDays * DAY_MS;
  const within: TrelloCard[] = [];
  const overdue: TrelloCard[] = [];
  for (const c of cards) {
    const due = parseDue(c);
    if (due === null) continue;
    const dueMs = due.getTime();
    if (dueMs < nowMs) overdue.push(c);
    else if (dueMs <= cutoffMs) within.push(c);
  }
  // Plain code-unit comparison, not localeCompare: ISO strings sort correctly as-is.
  overdue.sort((a, b) => {
    const x = a.due ?? "";
    const y = b.due ?? "";
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return { ...board, lists, cards: within, overdue };
}

export function formatText(board: FilteredBoard, dueWithinDays: number | undefined): string {
  const lines: string[] = [];
  const { lists } = board;
  const cardsByList = new Map<string, TrelloCard[]>();
  for (const c of board.cards) {
    const bucket = cardsByList.get(c.idList);
    if (bucket) bucket.push(c);
    else cardsByList.set(c.idList, [c]);
  }
  const overdue = board.overdue ?? [];

  const boardName = board.name ?? "(unnamed board)";
  const shortUrl = board.shortUrl ?? "";
  const visibleTotal = lists.reduce((n, l) => n + (cardsByList.get(l.id)?.length ?? 0), 0);
  const summary =
    dueWithinDays !== undefined
      ? `${plural(lists.length, "list")}, ${plural(visibleTotal, "card")} due within ${dueWithinDays}d`
      : `${plural(lists.length, "list")}, ${plural(visibleTotal, "open card")}`;
  let header = `Board: ${boardName}`;
  if (shortUrl) header += ` (${shortUrl})`;
  lines.push(`${header} - ${summary}`, "");

  if (overdue.length) {
    lines.push(`!! OVERDUE (${overdue.length}) !!`);
    for (const c of overdue) lines.push(formatCardLine(c));
    lines.push("");
  }

  // When filtering by due date, hide empty lists so the output stays focused.
  const hideEmpty = dueWithinDays !== undefined;
  let renderedAny = false;
  for (const lst of lists) {
    const bucket = cardsByList.get(lst.id) ?? [];
    if (hideEmpty && !bucket.length) continue;
    renderedAny = true;
    lines.push(`== ${lst.name} (${bucket.length}) ==`);
    if (!bucket.length) lines.push("(empty)");
    else for (const c of bucket) lines.push(formatCardLine(c));
    lines.push("");
  }

  if (hideEmpty && !renderedAny && !overdue.length) {
    lines.push(`(no cards due within ${dueWithinDays}d and nothing overdue)`, "");
  }

  return lines.join("\n").trimEnd() + "\n";
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const PROG = "list_cards.ts";

export const USAGE = `usage: ${PROG} [-h] [-l NAME] [-d [DAYS]] [-j] [board]`;

export const HELP = `${USAGE}

List open cards on a Trello board, grouped by list.

positional arguments:
  board                 Board URL or short link. Falls back to TRELLO_DEFAULT_BOARD.

options:
  -h, --help            show this help message and exit
  -l, --list NAME       Filter to lists whose name contains NAME (case-insensitive).
  -d, --due-within [DAYS]
                        Cards due within DAYS (default ${DEFAULT_DUE_WITHIN} if no value). Overdue in a banner at top.
  -j, --json            Emit JSON instead of formatted text. Honors --list and --due-within;
                        when --due-within is set, overdue cards are returned under an 'overdue' key.
`;

export interface CliArgs {
  board: string | undefined;
  listFilter: string | undefined;
  dueWithin: number | undefined;
  json: boolean;
  help: boolean;
}

const INT_RE = /^\s*[+-]?\d+\s*$/;
// argparse treats these dash-leading tokens as values, not options.
const NEGATIVE_NUMBER_RE = /^-\d+$|^-\d*\.\d+$/;
const VALUE_OPTIONS: Readonly<Record<string, "list" | "due-within">> = {
  "-l": "list",
  "--list": "list",
  "-d": "due-within",
  "--due-within": "due-within",
};

/** argparse's rule for whether the token after an option is that option's value. */
function isValueToken(tok: string | undefined): tok is string {
  if (tok === undefined) return false;
  if (tok === "" || tok === "-" || !tok.startsWith("-")) return true;
  if (NEGATIVE_NUMBER_RE.test(tok)) return true;
  return tok.includes(" ") && !/^--?[a-z-]+=/.test(tok);
}

/**
 * Rewrite argv so util.parseArgs matches argparse:
 * - `--due-within` takes an optional value (nargs="?"): alone, or before
 *   another option, it means 7.
 * - Values that start with a dash (`--list "-- Icebox --"`, `-d -3`) are kept,
 *   inlined as `--opt=value` so parseArgs doesn't reject them as ambiguous.
 * - `-l=NAME` / `-d=N` split on '=' as argparse does.
 */
function normalizeArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") {
      out.push(...argv.slice(i));
      break;
    }
    const short = /^-([ld])=(.*)$/s.exec(tok);
    if (short) {
      out.push(`--${VALUE_OPTIONS[`-${short[1]}`]}=${short[2]}`);
      continue;
    }
    const name = VALUE_OPTIONS[tok];
    if (!name) {
      out.push(tok);
      continue;
    }
    const next = argv[i + 1];
    if (isValueToken(next)) {
      out.push(`--${name}=${next}`);
      i++;
    } else if (name === "due-within") {
      out.push(`--due-within=${DEFAULT_DUE_WITHIN}`);
    } else {
      out.push(tok); // parseArgs reports the missing value
    }
  }
  return out;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeArgv(argv),
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        list: { type: "string", short: "l" },
        "due-within": { type: "string", short: "d" },
        json: { type: "boolean", short: "j" },
      },
    });
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), 2);
  }

  const { values, positionals } = parsed;
  if (positionals.length > 1) {
    throw new CliError(`unrecognized arguments: ${positionals.slice(1).join(" ")}`, 2);
  }

  let dueWithin: number | undefined;
  const rawDue = values["due-within"];
  if (rawDue !== undefined) {
    if (!INT_RE.test(rawDue)) {
      throw new CliError(`argument -d/--due-within: invalid int value: '${rawDue}'`, 2);
    }
    dueWithin = Number.parseInt(rawDue, 10);
  }

  return {
    board: positionals[0],
    listFilter: values.list,
    dueWithin,
    json: values.json ?? false,
    help: values.help ?? false,
  };
}

export interface MainDeps {
  env?: NodeJS.ProcessEnv;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  fetch?: typeof fetch;
  now?: () => Date;
}

/** Run the CLI. Returns the process exit code instead of exiting. */
export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const stderr = deps.stderr ?? ((s: string) => void process.stderr.write(s));
  const now = deps.now ?? (() => new Date());

  try {
    const args = parseCliArgs(argv);
    if (args.help) {
      stdout(HELP);
      return 0;
    }

    const shortLink = parseShortLink(resolveBoard(args.board, env));
    const { key, token } = getCredentials(env);
    const board = await fetchBoard(shortLink, key, token, deps.fetch);
    const filtered = filterBoard(board, args.listFilter, args.dueWithin, now());

    stdout(args.json ? JSON.stringify(filtered, null, 2) + "\n" : formatText(filtered, args.dueWithin));
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      if (err.code === 2) stderr(`${USAGE}\n`);
      stderr(`error: ${err.message}\n`);
      return err.code;
    }
    throw err;
  }
}
