#!/usr/bin/env node
// xero-deep MCP server over stdio. `--version` / `-v` prints the version.

import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema, ListPromptsRequestSchema, ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema, ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { TOOLS } from "./tools.ts";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (["--version", "-v"].includes(process.argv[2] ?? "")) {
  console.log(`xero-deep ${version}`);
  process.exit(0);
}

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const title = (n: string) => n.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
// Lax coercion as pydantic does: "5" -> 5 for integers, "true"/"yes"/1 -> true for booleans.
const BOOLS: Record<string, boolean> = { "1": true, t: true, true: true, y: true, yes: true, on: true,
  "0": false, f: false, false: false, n: false, no: false, off: false };
const ZOD = {
  string: z.string(),
  integer: z.preprocess((v) => typeof v === "boolean" ? Number(v)
    : typeof v === "string" && /^\s*[+-]?\d+(_\d+)*(\.0*)?\s*$/.test(v) ? parseInt(v.replaceAll("_", ""), 10) : v, z.int()),
  boolean: z.preprocess((v) => typeof v === "string" ? BOOLS[v.toLowerCase()] ?? v : v === 0 || v === 1 ? v === 1 : v, z.boolean()),
};

// FastMCP json-parses string args for params not typed plain `str`, keeping null/arrays/objects.
const preParse = (v: unknown) => {
  if (typeof v !== "string") return v;
  try { const j = JSON.parse(v); return j !== null && typeof j !== "object" ? v : j; } catch { return v; }
};

const tools = Object.entries(TOOLS).map(([name, t]) => {
  const properties: Record<string, object> = {}, shape: Record<string, z.ZodType> = {}, required: string[] = [];
  for (const [p, type, d] of t.params) {
    const zt: z.ZodType = ZOD[type];
    properties[p] = d === undefined ? { title: title(p), type }
      : d === null ? { anyOf: [{ type }, { type: "null" }], default: null, title: title(p) }
      : { default: d, title: title(p), type };
    shape[p] = d === undefined ? zt : z.preprocess(preParse, d === null ? zt.nullable().default(null) : zt.default(d));
    if (d === undefined) required.push(p);
  }
  const def = {
    name, description: t.description,
    inputSchema: { properties, ...(required.length && { required }), title: `${name}Arguments`, type: "object" as const },
    outputSchema: { properties: { result: { title: "Result", type: "string" } }, required: ["result"],
      title: `${name}Output`, type: "object" as const },
    annotations: { title: t.title, ...RO },
  };
  return { def, schema: z.object(shape), fn: t.fn };
});

const server = new Server({ name: "xero_deep_mcp", version }, {
  capabilities: { experimental: {}, prompts: { listChanged: false },
    resources: { subscribe: false, listChanged: false }, tools: { listChanged: false } },
});
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map((t) => t.def) }));
server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: args } }) => {
  const t = tools.find((x) => x.def.name === name);
  if (!t) return fail(`Unknown tool: ${name}`);
  try {
    const text = await t.fn(t.schema.parse(args ?? {}));
    return { content: [{ type: "text", text }], structuredContent: { result: text }, isError: false };
  } catch (e) {
    return fail(`Error executing tool ${name}: ${e instanceof z.ZodError ? z.prettifyError(e) : (e as Error)?.message ?? e}`);
  }
});
server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));
server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));

await server.connect(new StdioServerTransport());
