/**
 * The recommendations API as MCP tools, for agents. Every tool calls the same
 * service the HTTP API does, so both give the same answers.
 *
 * Built on the SDK's low-level `Server` rather than `McpServer`: `McpServer`
 * takes tool inputs as Standard Schema (zod and the like), and ours are JSON
 * Schema generated from the field specs (the same ones the decoder and OpenAPI
 * use). Supplying our own JSON Schema is what the low-level server is for.
 *
 * One server answers one request or one connection, in whichever protocol era
 * the caller speaks (2026-07-28, or 2025-11-25 and earlier): the handlers are
 * the same, and the SDK writes each era's wire format.
 *
 * A tool that gets a bad request, or runs before the data has loaded, answers
 * with `isError` and the same field errors the HTTP API gives, so the calling
 * agent can fix its request and try again.
 */
import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError, Server, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import { MAX_PAGE_LIMIT } from "../../domain/recommend/criteriaSchema";
import { requestJsonSchema } from "../../domain/recommend/jsonSchema";
import { MAX_COMPARE_HOMES } from "../../domain/recommend/rankHomes";
import { ApiError, badRequest, PLACE_CATEGORY_HINT, type ApiService } from "../service";

export const MCP_SERVER_NAME = "rental-recommendations";

export const INSTRUCTIONS = [
  "Ranks rental homes (Soka, Koshigaya, Kawaguchi and nearby, Saitama/Tokyo) by the caller's own weighted criteria, and explains every score.",
  "Workflow: call rank_homes; its input schema lists every field with its unit, range and default. Call describe_criteria only for the values the data allows (cities, areas, agencies), which the schema cannot list, and find_places if a criterion should measure to specific schools, mosques or stations.",
  "Every rank_homes result includes `scoring` (for each criterion: weight, share, where the value came from, and `set`, the request path that changes it) and `request` (the fully resolved request).",
  "To tweak, copy `request`, change one path (e.g. weights.station), and call rank_homes again. Keep view \"summary\" unless you need every detail.",
  "Use explain_home for one home in full (even one your filters hide) and compare_homes for a few side by side. Nothing you send is stored.",
].join("\n");

/**
 * The most JSON text one tool result carries. An agent's client refuses a
 * larger one before the model sees it: Claude Code stops at 25,000 tokens, and
 * JSON like ours runs to about 2.5 characters a token. A default page of ten
 * homes is about 45,000 characters; ten in the full view would be 150,000.
 */
export const MAX_RESULT_CHARS = 60_000;

/**
 * How many homes compare_homes takes here. Each is explained in full, at about
 * 13,000 characters, so four fit one tool result and the service's six do not.
 */
export const MCP_COMPARE_HOMES = Math.min(MAX_COMPARE_HOMES, 4);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function tools(): Tool[] {
  const request = requestJsonSchema() as Tool["inputSchema"];
  // The full request schema is ~32 kB; describing it once (on rank_homes) keeps tools/list affordable.
  const criteria = {
    type: "object",
    description: "The same criteria object you pass to rank_homes (see its input schema); omit for the defaults",
  };
  return [
    {
      name: "describe_criteria",
      title: "Describe the criteria",
      description:
        "The values the data allows for filters.cities, filters.areas and filters.agencies, which rank_homes's input schema cannot list, " +
        "with every field rank_homes accepts, grouped, with EN/JA labels, units, ranges and defaults. " +
        "About 40,000 characters and mostly what that schema already says: call it when you need those values, not before every ranking.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "Describe the criteria", ...READ_ONLY },
    },
    {
      name: "list_presets",
      title: "List presets",
      description: "Named starting weights (balanced, school-run, commuter, cheapest, space), each with what it optimises for. Pass one as `preset` to rank_homes.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "List presets", ...READ_ONLY },
    },
    {
      name: "find_places",
      title: "Find places",
      description:
        "Look up place ids for the places.* fields of rank_homes: private schools (poi), mosques, car auctions, shops, stations, bus stops, childcare and " +
        "elementary schools; rail stations and UR estates can be looked up too. " +
        "Search by name, by category, and nearest first from a point.",
      inputSchema: {
        type: "object",
        properties: {
          category: { type: "string", description: PLACE_CATEGORY_HINT },
          q: { type: "string", description: "Part of the name, case- and width-insensitive" },
          near: {
            type: "object",
            properties: { lat: { type: "number", minimum: -90, maximum: 90 }, lon: { type: "number", minimum: -180, maximum: 180 } },
            required: ["lat", "lon"],
            additionalProperties: false,
            description: "Sort nearest first from this point",
          },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 20 },
        },
        additionalProperties: false,
      },
      annotations: { title: "Find places", ...READ_ONLY },
    },
    {
      name: "rank_homes",
      title: "Rank homes",
      description:
        "Rank homes by your criteria; every field is optional (omitted = preset or default). Returns ranked homes with reasons, concerns and a per-criterion " +
        `breakdown, plus \`scoring\` and \`request\` for tweaking. Page with page.limit (≤ ${MAX_PAGE_LIMIT}) and page.offset = nextOffset. ` +
        `A page too long for one tool result (${MAX_RESULT_CHARS.toLocaleString("en-US")} characters: about 14 homes, or 3 in view "full") stops early:` +
        "nextOffset continues it and warnings say so. " +
        "When nothing matches, relaxationHints say which single change brings homes back.",
      inputSchema: request,
      annotations: { title: "Rank homes", ...READ_ONLY },
    },
    {
      name: "explain_home",
      title: "Explain one home",
      description: "One home in full under your criteria (costs, attributes, every criterion), even when your filters would hide it, and whether and where it ranks.",
      inputSchema: {
        type: "object",
        properties: {
          key: { type: "string", description: "results[].key from rank_homes" },
          criteria,
        },
        required: ["key"],
        additionalProperties: false,
      },
      annotations: { title: "Explain one home", ...READ_ONLY },
    },
    {
      name: "compare_homes",
      title: "Compare homes",
      description: `Up to ${MCP_COMPARE_HOMES} homes side by side under your criteria, each explained in full, with the data gaps they share.`,
      inputSchema: {
        type: "object",
        properties: {
          keys: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MCP_COMPARE_HOMES, description: "results[].key values" },
          criteria,
        },
        required: ["keys"],
        additionalProperties: false,
      },
      annotations: { title: "Compare homes", ...READ_ONLY },
    },
  ];
}

/** Built once: an HTTP request makes a fresh server, and the tool list never changes. */
let cachedTools: Tool[] | undefined;
const toolsOnce = (): Tool[] => (cachedTools ??= tools());

type Args = Record<string, unknown>;

function noOtherArgs(args: Args, allowed: readonly string[]): void {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length) throw badRequest("Unknown arguments", extra.map((path) => ({ path, message: "is not a known argument", allowed })));
}

function placesQuery(args: Args): URLSearchParams {
  noOtherArgs(args, ["category", "q", "near", "limit"]);
  const query = new URLSearchParams();
  for (const key of ["category", "q"] as const) {
    if (args[key] === undefined) continue;
    if (typeof args[key] !== "string") throw badRequest("Invalid arguments", [{ path: key, message: "must be a string" }]);
    query.set(key, args[key] as string);
  }
  if (args.near !== undefined) {
    const near = args.near as { lat?: unknown; lon?: unknown } | null;
    const exact = near !== null && typeof near === "object" && Object.keys(near).every((key) => key === "lat" || key === "lon");
    if (!exact || typeof near?.lat !== "number" || typeof near?.lon !== "number") {
      throw badRequest("Invalid arguments", [{ path: "near", message: "must be {lat, lon} numbers and nothing else" }]);
    }
    query.set("near", `${near.lat},${near.lon}`);
  }
  if (args.limit !== undefined) {
    if (typeof args.limit !== "number") throw badRequest("Invalid arguments", [{ path: "limit", message: "must be a whole number from 1 to 200" }]);
    query.set("limit", String(args.limit));
  }
  return query;
}

/** Errors about a nested argument name it from the tool's root, as compare_homes does. */
async function withPathPrefix<T>(prefix: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ApiError) || !error.errors) throw error;
    const errors = error.errors.map((field) => ({ ...field, path: field.path ? `${prefix}.${field.path}` : prefix }));
    throw new ApiError(error.status, error.title, error.message, errors, error.headers);
  }
}

const jsonLength = (value: unknown): number => JSON.stringify(value).length;

type Ranking = Awaited<ReturnType<ApiService["recommendations"]>>;

/**
 * A ranking page cut to the homes that fit one tool result. The homes left
 * out are the next page: nextOffset points at the first of them and a warning
 * says so, so the agent reads on instead of losing the whole answer. The homes
 * and their order are the HTTP API's; only the page is shorter. One home is
 * always returned, whatever it weighs.
 */
export function fitPage(ranking: Ranking, maxChars: number): Ranking {
  const { results } = ranking;
  if (results.length <= 1 || jsonLength(ranking) <= maxChars) return ranking;
  // A ranked home's rank is its place in the whole ranking, so the page starts at the first one's.
  const offset = (results[0].rank ?? 1) - 1;
  const cut = (kept: number): Ranking => ({
    ...ranking,
    counts: { ...ranking.counts, returned: kept },
    results: results.slice(0, kept),
    nextOffset: offset + kept,
    warnings: [
      ...ranking.warnings,
      `Returned ${kept} of the ${results.length} homes on this page: more would not fit one tool result (${maxChars} characters). ` +
        `Continue with page.offset ${offset + kept}` + (ranking.request.view === "full" ? ', or use view "summary" for more homes a page' : ""),
    ],
  });
  // What the answer weighs before any home, with room for the digits the warning's numbers gain.
  let used = jsonLength(cut(0)) + 16;
  let kept = 0;
  for (const result of results) {
    used += jsonLength(result) + 1;
    if (kept > 0 && used > maxChars) break;
    kept++;
  }
  return kept === results.length ? ranking : cut(kept);
}

type Comparison = Awaited<ReturnType<ApiService["compare"]>>;

/** A comparison too long for one tool result is the request's to fix: it says how many homes do fit. */
function fitComparison(comparison: Comparison, maxChars: number): Comparison {
  const length = jsonLength(comparison);
  const homes = comparison.homes.length;
  if (length <= maxChars || homes <= 1) return comparison;
  const fits = Math.max(1, Math.floor(homes * (maxChars / length)));
  throw badRequest("Too many homes for one answer", [{
    path: "keys",
    message: `these ${homes} homes come to ${length} characters and one tool result carries ${maxChars}; compare ${fits} or fewer at a time`,
  }]);
}

const ok = (body: object): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(body) }],
  structuredContent: body as Record<string, unknown>,
});

/** A request the agent can fix, or data not loaded yet: answered as a tool error it can read. */
const problem = (error: ApiError): CallToolResult => ({
  isError: true,
  content: [{
    type: "text",
    text: JSON.stringify({ title: error.title, status: error.status, detail: error.message, ...(error.errors ? { errors: error.errors } : {}) }),
  }],
});

const RESOURCES = [
  { uri: "rental://criteria", name: "criteria", title: "Criteria catalogue", description: "Everything rank_homes accepts (the describe_criteria result)" },
  { uri: "rental://presets", name: "presets", title: "Presets", description: "Named starting weights (the list_presets result)" },
] as const;

/**
 * How long a 2026-07-28 client may keep what never changes while the server
 * runs: the tool and resource lists and the server's own description are the
 * same for every caller. What the resources hold follows the data, so reading
 * one keeps the SDK's default (do not cache).
 */
const UNCHANGING = { ttlMs: 5 * 60_000, cacheScope: "public" } as const;
const CACHE_HINTS = { "tools/list": UNCHANGING, "resources/list": UNCHANGING, "server/discover": UNCHANGING };

export interface McpServerOptions {
  version?: string;
  log?: (line: string) => void;
  /** Called when a tool's ranking was stopped at the ranking deadline (a 504 from the service). */
  onDeadline?: (error: ApiError) => void;
  /** The most JSON text one tool result carries; MAX_RESULT_CHARS unless a test sets it. */
  maxResultChars?: number;
}

export function createMcpServer(service: ApiService, options: McpServerOptions = {}): Server {
  const log = options.log ?? (() => {});
  const maxResultChars = options.maxResultChars ?? MAX_RESULT_CHARS;
  const server = new Server(
    { name: MCP_SERVER_NAME, title: "Rental home recommendations", version: options.version ?? "1.0.0" },
    { capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS, cacheHints: CACHE_HINTS },
  );
  const toolList = toolsOnce();

  server.setRequestHandler("tools/list", () => ({ tools: toolList }));

  server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
    const { name } = request.params;
    const args = (request.params.arguments ?? {}) as Args;
    try {
      switch (name) {
        case "describe_criteria":
          noOtherArgs(args, []);
          return ok(service.criteria());
        case "list_presets":
          noOtherArgs(args, []);
          return ok(service.presets());
        case "find_places":
          return ok(service.places(placesQuery(args)));
        case "rank_homes":
          return ok(fitPage(await service.recommendations(args), maxResultChars));
        case "explain_home":
          noOtherArgs(args, ["key", "criteria"]);
          if (typeof args.key !== "string" || args.key === "") {
            throw badRequest("Invalid arguments", [{ path: "key", message: "must be a home key from rank_homes" }]);
          }
          return ok(await withPathPrefix("criteria", () => service.explain(args.key as string, args.criteria)));
        case "compare_homes":
          return ok(fitComparison(await service.compare(args), maxResultChars));
        default:
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool ${name}; tools: ${toolList.map((tool) => tool.name).join(", ")}`);
      }
    } catch (error) {
      // A ranking stopped at its deadline is the request's own failure, not a tool result: mcp/http.ts answers it 504.
      if (error instanceof ApiError && error.status === 504) options.onDeadline?.(error);
      if (error instanceof ApiError) return problem(error);
      if (error instanceof ProtocolError) throw error;
      // An execution failure is a tool result the model can see, with the cause kept in the log.
      log(`tool ${name} failed: ${error instanceof Error ? error.stack : String(error)}`);
      return problem(new ApiError(500, "Internal error", "Unexpected failure; see the server log"));
    }
  });

  server.setRequestHandler("resources/list", () => ({
    resources: RESOURCES.map((resource) => ({ ...resource, mimeType: "application/json" })),
  }));

  server.setRequestHandler("resources/read", (request) => {
    const resource = RESOURCES.find((candidate) => candidate.uri === request.params.uri);
    if (!resource) throw new ResourceNotFoundError(request.params.uri, `Unknown resource ${request.params.uri}; resources: ${RESOURCES.map((r) => r.uri).join(", ")}`);
    try {
      const body = resource.name === "criteria" ? service.criteria() : service.presets();
      return { contents: [{ uri: resource.uri, mimeType: "application/json", text: JSON.stringify(body) }] };
    } catch (error) {
      if (error instanceof ApiError) throw new ProtocolError(ProtocolErrorCode.InternalError, error.message);
      throw error;
    }
  });

  return server;
}
