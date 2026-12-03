import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type Board,
  CliError,
  filterBoard,
  formatCardLine,
  formatText,
  main,
  parseCliArgs,
  parseShortLink,
  resolveBoard,
} from "./lib.ts";

const NOW = new Date("2026-12-03T12:00:00.000Z");
const ENV = { TRELLO_API_KEY: "k-secret", TRELLO_TOKEN: "t-secret", TRELLO_DEFAULT_BOARD: "https://trello.com/b/AbCdEf12" };

function fixture(): Board {
  return {
    id: "b1",
    name: "Team",
    shortUrl: "https://trello.com/b/AbCdEf12",
    lists: [
      { id: "L2", name: "This week", pos: 200 },
      { id: "L1", name: "Backlog", pos: 100 },
      { id: "L3", name: "Done", pos: 300 },
    ],
    cards: [
      { id: "c1", name: "Past A", idList: "L1", due: "2026-11-30T12:00:00.000Z", labels: [{ name: "urgent" }, { name: "" }] },
      { id: "c2", name: "Soon", idList: "L2", due: "2026-12-05T12:00:00.000Z", labels: [] },
      { id: "c3", name: "Later", idList: "L2", due: "2026-12-13T12:00:00.000Z", labels: [{ name: "a" }, { name: "b" }] },
      { id: "c4", name: "No due", idList: "L3", due: null, labels: [] },
      { id: "c5", name: "Past B", idList: "L2", due: "2026-11-20T12:00:00.000Z", labels: [] },
      { id: "c6", name: "Bad due", idList: "L1", due: "garbage", labels: [] },
    ],
  };
}

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as typeof fetch;
}

async function runMain(argv: string[], fetchImpl: typeof fetch, env: NodeJS.ProcessEnv = ENV) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    env,
    fetch: fetchImpl,
    now: () => NOW,
    stdout: (s) => void (out += s),
    stderr: (s) => void (err += s),
  });
  return { code, out, err };
}

describe("parseShortLink / resolveBoard", () => {
  it("extracts the short link from URLs and bare values", () => {
    assert.equal(parseShortLink("https://trello.com/b/NfmI6req/my-board"), "NfmI6req");
    assert.equal(parseShortLink("  NfmI6req "), "NfmI6req");
    assert.throws(() => parseShortLink("   "), CliError);
    assert.throws(() => parseShortLink("abc"), CliError);
  });

  it("prefers the CLI value, then TRELLO_DEFAULT_BOARD", () => {
    assert.equal(resolveBoard("x", ENV), "x");
    assert.equal(resolveBoard("", ENV), ENV.TRELLO_DEFAULT_BOARD);
    assert.throws(() => resolveBoard(undefined, {}), /TRELLO_DEFAULT_BOARD is not set/);
  });
});

describe("parseCliArgs", () => {
  it("defaults --due-within to 7 when given no value", () => {
    assert.equal(parseCliArgs(["--due-within"]).dueWithin, 7);
    assert.equal(parseCliArgs(["-d", "--list", "x"]).dueWithin, 7);
    assert.equal(parseCliArgs(["--due-within", "14"]).dueWithin, 14);
    assert.equal(parseCliArgs(["--due-within=5"]).dueWithin, 5);
    assert.equal(parseCliArgs(["-d", "-3"]).dueWithin, -3);
  });

  it("rejects bad input with exit code 2", () => {
    for (const argv of [["--due-within", "abc"], ["a", "b"], ["--bogus"], ["--list"]]) {
      assert.throws(() => parseCliArgs(argv), (e: unknown) => e instanceof CliError && e.code === 2);
    }
  });
});

describe("filterBoard", () => {
  it("sorts lists by pos and keeps every open card without filters", () => {
    const f = filterBoard(fixture(), undefined, undefined, NOW);
    assert.deepEqual(f.lists.map((l) => l.id), ["L1", "L2", "L3"]);
    assert.equal(f.cards.length, 6);
    assert.equal(f.overdue, undefined);
  });

  it("filters lists by case-insensitive substring", () => {
    const f = filterBoard(fixture(), "WEEK", undefined, NOW);
    assert.deepEqual(f.lists.map((l) => l.name), ["This week"]);
    assert.deepEqual(f.cards.map((c) => c.id), ["c2", "c3", "c5"]);
    assert.throws(() => filterBoard(fixture(), "nope", undefined, NOW), /no list matches 'nope'/);
  });

  it("splits due-soon from overdue, oldest overdue first", () => {
    const f = filterBoard(fixture(), undefined, 7, NOW);
    assert.deepEqual(f.cards.map((c) => c.id), ["c2"]);
    assert.deepEqual(f.overdue?.map((c) => c.id), ["c5", "c1"]);
  });
});

describe("formatText", () => {
  it("renders the full board", () => {
    assert.equal(
      formatText(filterBoard(fixture(), undefined, undefined, NOW), undefined),
      [
        "Board: Team (https://trello.com/b/AbCdEf12) - 3 lists, 6 open cards",
        "",
        "== Backlog (2) ==",
        "- Past A (due 2026-11-30) [urgent]",
        "- Bad due (due garbage)",
        "",
        "== This week (3) ==",
        "- Soon (due 2026-12-05)",
        "- Later (due 2026-12-13) [a, b]",
        "- Past B (due 2026-11-20)",
        "",
        "== Done (1) ==",
        "- No due",
        "",
      ].join("\n"),
    );
  });

  it("renders the overdue banner and hides empty lists with --due-within", () => {
    assert.equal(
      formatText(filterBoard(fixture(), undefined, 7, NOW), 7),
      [
        "Board: Team (https://trello.com/b/AbCdEf12) - 3 lists, 1 card due within 7d",
        "",
        "!! OVERDUE (2) !!",
        "- Past B (due 2026-11-20)",
        "- Past A (due 2026-11-30) [urgent]",
        "",
        "== This week (1) ==",
        "- Soon (due 2026-12-05)",
        "",
      ].join("\n"),
    );
  });

  it("says so when nothing is due or overdue", () => {
    const board: Board = { name: "Empty", lists: [{ id: "Z", name: "Only", pos: 1 }], cards: [] };
    assert.equal(
      formatText(filterBoard(board, undefined, 3, NOW), 3),
      "Board: Empty - 1 list, 0 cards due within 3d\n\n(no cards due within 3d and nothing overdue)\n",
    );
  });

  it("omits empty label names", () => {
    assert.equal(formatCardLine({ id: "x", name: "N", idList: "L", labels: [{ color: "red" }] }), "- N");
  });
});

describe("main", () => {
  it("prints JSON with an overdue key when --due-within is set", async () => {
    const r = await runMain(["--json", "-d", "7"], fakeFetch(200, fixture()));
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.out);
    assert.deepEqual(Object.keys(parsed), ["id", "name", "shortUrl", "lists", "cards", "overdue"]);
    assert.deepEqual(parsed.overdue.map((c: { id: string }) => c.id), ["c5", "c1"]);
  });

  it("maps HTTP errors to friendly messages with exit code 1", async () => {
    assert.match((await runMain([], fakeFetch(401, "no"))).err, /^error: 401 Unauthorized/);
    assert.match((await runMain([], fakeFetch(404, "no"))).err, /^error: 404: board 'AbCdEf12' not found/);
    const r = await runMain([], fakeFetch(500, "x".repeat(500)));
    assert.equal(r.code, 1);
    assert.equal(r.err, `error: API error 500: ${"x".repeat(300)}\n`);
  });

  it("sends credentials in the Authorization header, not the URL", async () => {
    let url = "";
    let auth: string | null = null;
    const capture = (async (u: string, init?: RequestInit) => {
      url = u;
      auth = new Headers(init?.headers).get("authorization");
      return new Response(JSON.stringify(fixture()), { status: 200 });
    }) as unknown as typeof fetch;
    assert.equal((await runMain([], capture)).code, 0);
    assert.equal(auth, 'OAuth oauth_consumer_key="k-secret", oauth_token="t-secret"');
    assert.doesNotMatch(url, /secret|key=|token=/);
    assert.match(url, /^https:\/\/api\.trello\.com\/1\/boards\/AbCdEf12\?lists=open&/);
  });

  it("rejects header-unsafe credentials without echoing them", async () => {
    for (const bad of ['a"b', "a b", "a\nb"]) {
      const r = await runMain([], fakeFetch(200, {}), { ...ENV, TRELLO_TOKEN: bad });
      assert.equal(r.code, 1);
      assert.equal(r.err, "error: invalid character in env var(s): TRELLO_TOKEN (spaces, quotes and control characters are not allowed).\n");
    }
  });

  it("reports network errors without leaking credentials", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.trello.com") });
    }) as unknown as typeof fetch;
    const r = await runMain([], failing);
    assert.equal(r.code, 1);
    assert.equal(r.err, "error: network error: getaddrinfo ENOTFOUND api.trello.com\n");
    assert.doesNotMatch(r.err, /secret/);
  });

  it("requires credentials before calling the API", async () => {
    const r = await runMain([], fakeFetch(200, {}), { TRELLO_DEFAULT_BOARD: "AbCdEf12" });
    assert.equal(r.code, 1);
    assert.equal(r.err, "error: missing env var(s): TRELLO_API_KEY, TRELLO_TOKEN.\n");
  });
});
