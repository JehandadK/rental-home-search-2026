import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { FIELD_SPECS } from "../../domain/recommend/criteriaSchema";
import { createRecommendationContext } from "../../domain/recommend/rankHomes";
import { decodeRequest } from "../../domain/recommend/request";
import { unpackListings, type WebPayload } from "../../domain/webPayload";
import { loadCurrentReferenceModel } from "../../storage/json/currentReference.contract";
import { createApiService, PLACE_CATEGORIES } from "../service";
import { staticSnapshotSource, type Snapshot } from "../snapshot";
import { EXPLAIN_EXAMPLE, openApiDocument, REQUEST_EXAMPLES } from "./openapi";

type Schema = Record<string, any>;
const doc = openApiDocument() as Schema;
const components = doc.components.schemas as Record<string, Schema>;

/**
 * The JSON Schema subset the document uses: $ref, type (or a list of types),
 * const, enum, anyOf, properties/required/additionalProperties, items, and
 * numeric/length bounds. Returns every mismatch as "path: problem".
 */
function check(schema: Schema, value: unknown, path = "$"): string[] {
  if (schema.$ref) return check(components[schema.$ref.replace("#/components/schemas/", "")], value, path);
  if (schema.anyOf) {
    const results = (schema.anyOf as Schema[]).map((option) => check(option, value, path));
    return results.some((errors) => errors.length === 0) ? [] : [`${path}: matches no anyOf option (${results.map((r) => r[0]).join(" | ")})`];
  }
  const errors: string[] = [];
  if (schema.type) {
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    const fits = types.some((type) => type === actual || (type === "integer" && Number.isInteger(value)) || (type === "number" && actual === "number"));
    if (!fits) return [`${path}: expected ${types.join("|")}, got ${actual}`];
  }
  if ("const" in schema && value !== schema.const) errors.push(`${path}: expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: ${JSON.stringify(value)} not in enum`);
  if (typeof value === "number") {
    if (schema.minimum != null && value < schema.minimum) errors.push(`${path}: below ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) errors.push(`${path}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.items) value.forEach((item, i) => errors.push(...check(schema.items, item, `${path}[${i}]`)));
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${path}: more than ${schema.maxItems} items`);
  } else if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in object)) errors.push(`${path}.${key}: missing`);
    for (const [key, child] of Object.entries(object)) {
      const declared = schema.properties?.[key];
      if (declared) errors.push(...check(declared, child, `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${path}.${key}: not in the schema`);
      else if (typeof schema.additionalProperties === "object") errors.push(...check(schema.additionalProperties, child, `${path}.${key}`));
    }
  }
  return errors;
}

let snapshot: Snapshot;
beforeAll(async () => {
  const { catalog } = await loadCurrentReferenceModel();
  const payload = JSON.parse(await readFile(join(process.cwd(), "public/data/listings.json"), "utf-8")) as WebPayload;
  // A sample of the published listings keeps the suite fast (the full index takes ~2 s).
  snapshot = { context: createRecommendationContext(unpackListings(payload).slice(0, 1_500), catalog), dataRevision: "r", loadedAt: "2026-10-12T00:00:00.000Z" };
});

describe("the OpenAPI document", () => {
  it("is OpenAPI 3.1 whose every $ref resolves and every operation has an id and responses", () => {
    expect(doc.openapi).toBe("3.1.0");
    const refs = JSON.stringify(doc).match(/"#\/components\/schemas\/[^"]+"/g) ?? [];
    for (const ref of refs) expect(components[ref.slice('"#/components/schemas/'.length, -1)], ref).toBeDefined();
    const ids = new Set<string>();
    for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, Schema>>)) {
      for (const [method, operation] of Object.entries(item)) {
        expect(operation.operationId, `${method} ${path}`).toBeTruthy();
        expect(ids.has(operation.operationId)).toBe(false);
        ids.add(operation.operationId);
        expect(Object.keys(operation.responses), `${method} ${path}`).toContain("200");
      }
    }
  });

  it("offers every request field as a GET /rankings parameter, except the body-only state maps", () => {
    const names = (doc.paths["/rankings"].get.parameters as { name: string }[]).map((parameter) => parameter.name);
    expect(names).toEqual(FIELD_SPECS.filter((spec) => spec.group !== "state").map((spec) => spec.path));
  });

  it("has request examples the real decoder accepts (and the invalid one it rejects)", () => {
    for (const [name, { value }] of Object.entries(REQUEST_EXAMPLES)) {
      const decoded = decodeRequest(value, snapshot.context.decode);
      expect(decoded.ok, name).toBe(name !== "invalid");
      expect(check(components.RecommendationRequest, value), name).toEqual(name === "invalid" ? ["$.weights.staton: not in the schema"] : []);
    }
  });

  it("gives every request body an example, so Swagger UI never samples one with all weights at 0", () => {
    for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, Schema>>)) {
      for (const [method, operation] of Object.entries(item)) {
        const content = operation.requestBody?.content?.["application/json"];
        if (content) expect(content.example ?? content.examples, `${method} ${path}`).toBeDefined();
      }
    }
    expect(decodeRequest(EXPLAIN_EXAMPLE, snapshot.context.decode).ok).toBe(true);
  });

  it("documents the errors any request can get, the body errors on every body, and the data errors on every data endpoint", () => {
    for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, Schema>>)) {
      for (const [method, operation] of Object.entries(item)) {
        const documented = Object.keys(operation.responses);
        const expected = [
          "403", "405", "421", "500",
          ...(operation.requestBody ? ["413", "415"] : []),
          ...(path === "/" || path === "/health" ? [] : ["400", "429", "503"]),
        ];
        expect(documented, `${method} ${path}`).toEqual(expect.arrayContaining(expected));
      }
    }
    expect(Object.keys(doc.paths["/mcp"].post.responses)).toContain("504");
    // The ranking deadline: every operation that ranks documents its 504.
    for (const [path, method] of [["/rankings", "get"], ["/recommendations", "post"], ["/homes/{key}/explain", "post"], ["/homes/compare", "post"]]) {
      expect(doc.paths[path][method].responses["504"].description, `${method} ${path}`).toMatch(/deadline/);
    }
    // An MCP 400 is a JSON-RPC error, not a problem.
    expect(doc.paths["/mcp"].post.responses["400"].content["application/json"]).toBeDefined();
  });

  it("names the place categories the catalogue knows, which cover every category in the data", () => {
    const hint = doc.paths["/places"].get.parameters.find((parameter: Schema) => parameter.name === "category").description as string;
    for (const category of PLACE_CATEGORIES) expect(hint, category).toContain(category);
    for (const category of snapshot.context.catalog.categories) expect(PLACE_CATEGORIES, category).toContain(category);
    expect(PLACE_CATEGORIES).toHaveLength(10);
  });

  it("documents no security scheme: the API has no auth layer yet", () => {
    expect(doc.components.securitySchemes).toBeUndefined();
    expect(JSON.stringify(doc.paths)).not.toContain('"security"');
  });
});

describe("real responses match the documented schemas", () => {
  const service = () => createApiService(staticSnapshotSource(snapshot), { now: () => new Date("2026-10-12T00:00:00.000Z") });

  it("rankings: summary, full view, sorted by a criterion, and an empty result with hints", async () => {
    const cases = [
      {},
      { view: "full", page: { limit: 3 } },
      { ranking: { sortBy: "size", order: "asc", minPartScores: { station: 10 } }, travel: { mode: "bicycle" } },
      { filters: { rentMax: 30_000, layouts: ["3"] } },
      { state: { marks: { a: "shortlisted" }, excludeKeys: ["b"] }, filters: { markFilter: "hideRuledOut" } },
      ...Object.values(REQUEST_EXAMPLES).filter((example) => example !== REQUEST_EXAMPLES.invalid).map((example) => example.value),
    ];
    for (const body of cases) {
      const result = await service().recommendations(body);
      expect(check(components.RankingResult, result), JSON.stringify(body)).toEqual([]);
    }
    expect((await service().recommendations({ filters: { rentMax: 30_000, layouts: ["3"] } })).relaxationHints.length).toBeGreaterThan(0);
  });

  it("criteria, presets, places, index and health", () => {
    const api = service();
    expect(check(components.CriteriaCatalogue, api.criteria())).toEqual([]);
    expect(check(components.PresetsResult, api.presets())).toEqual([]);
    expect(check(components.PlacesResult, api.places(new URLSearchParams("category=station&near=35.8,139.8&limit=3")))).toEqual([]);
    expect(check(components.PlacesResult, api.places(new URLSearchParams("q=masjid")))).toEqual([]);
    expect(check(components.ApiIndex, api.index("/v1"))).toEqual([]);
    expect(check(components.Health, api.health())).toEqual([]);
  });

  it("explain and compare, for ranked, unranked and missing homes", async () => {
    const api = service();
    const [first, second] = (await api.recommendations({ page: { limit: 2 } })).results;
    expect(check(components.HomeExplanationResult, await api.explain(first.key, {}))).toEqual([]);
    expect(check(components.HomeExplanationResult, await api.explain(first.key, { filters: { rentMax: 1 } }))).toEqual([]);
    expect(check(components.HomeComparison, await api.compare({ keys: [first.key, second.key, "missing"], criteria: { preset: "space" } }))).toEqual([]);
  });

  it("the checker itself catches missing, extra and mistyped fields", async () => {
    const result = await service().recommendations({ page: { limit: 1 } });
    const broken = structuredClone(result) as Record<string, any>;
    delete broken.counts;
    broken.extra = 1;
    broken.results[0].score = "high";
    expect(check(components.RankingResult, broken)).toEqual(expect.arrayContaining([
      "$.counts: missing", "$.extra: not in the schema", expect.stringContaining("$.results[0].score"),
    ]));
  });
});
