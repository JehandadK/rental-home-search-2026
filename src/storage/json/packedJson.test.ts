import { describe, expect, it } from "vitest";
import { isPackedJson, packJson, unpackJson } from "./packedJson";

/** Through text, as the store does: what is on disk is all that comes back. */
const roundTrip = (value: unknown) => unpackJson(JSON.parse(JSON.stringify(packJson(value))));

const TIME = "2026-10-04T06:34:49.603Z";
const AD = "athome|1130839429";

const sample = () => ({
  schemaVersion: 1,
  ads: { [AD]: { source: "athome", sightings: [TIME], firstRecordedAt: TIME } },
  facts: {
    rent: { chosen: 63000, values: [{ value: 63000, source: "athome", adKeys: [AD], firstObservedAt: TIME, lastObservedAt: null, reportedAt: { [AD]: TIME } }] },
    notes: { chosen: "南向き", values: [{ value: "南向き", source: "athome", adKeys: [AD], firstObservedAt: TIME, lastObservedAt: null, reportedAt: { [AD]: TIME } }] },
  },
  events: [],
});

describe("packed JSON", () => {
  it("returns the same values in the same key order", () => {
    const value = sample();
    expect(JSON.stringify(roundTrip(value))).toBe(JSON.stringify(value));
  });

  it("names repeated keys and strings once", () => {
    const packed = packJson(sample());
    const text = JSON.stringify(packed);
    expect(text.split("firstObservedAt").length - 1).toBe(1);
    expect(packed.strings).toContain(TIME);
    expect(text.split(TIME).length - 1).toBe(1);
    expect(text.length).toBeLessThan(JSON.stringify(sample()).length);
  });

  it("keeps values JSON itself would keep, and nothing else", () => {
    const value = { a: undefined, b: [undefined, Number.NaN, -0, 1e21], c: null, d: false, e: "", f: {}, g: [] };
    expect(roundTrip(value)).toEqual(JSON.parse(JSON.stringify(value)));
    expect(Object.keys(roundTrip(value) as object)).toEqual(["b", "c", "d", "e", "f", "g"]);
  });

  it("keeps strings that look like references, and keys that look like prototypes", () => {
    const value = { "^0": ["^0", "^^", "^", "^0", "^0 and a long tail", "^0 and a long tail"], ["__proto__"]: { x: 1 } };
    const back = roundTrip(JSON.parse(JSON.stringify(value))) as Record<string, unknown>;
    expect(back["^0"]).toEqual(value["^0"]);
    expect(Object.getPrototypeOf(back)).toBe(Object.prototype);
    expect(JSON.stringify(back)).toBe(JSON.stringify(JSON.parse(JSON.stringify(value))));
  });

  it("packs a bare value", () => {
    for (const value of [null, 7, "text", [], {}]) expect(roundTrip(value)).toEqual(value);
  });

  it("refuses what JSON cannot hold faithfully", () => {
    expect(() => packJson({ at: new Date(0) })).toThrow(TypeError);
    expect(() => packJson({ ids: new Set([1]) })).toThrow(TypeError);
    expect(() => packJson([() => 1])).toThrow(TypeError);
  });

  it("refuses a file it cannot read", () => {
    const packed = packJson(sample());
    expect(() => unpackJson({ ...packed, packed: 2 as never })).toThrow("Unsupported packed JSON format");
    expect(() => unpackJson({ ...packed, strings: [] })).toThrow("missing string");
    expect(() => unpackJson({ ...packed, shapes: packed.shapes.map((keys) => [...keys, "extra"]) })).toThrow("malformed object");
    expect(() => unpackJson({ ...packed, shapes: [[7 as never]], root: [1, "x"] })).toThrow("malformed object");
    for (const tag of ["1", true, 1.5, -1, null]) expect(() => unpackJson({ ...packed, root: [tag] })).toThrow("malformed object");
    expect(() => unpackJson({ ...packed, strings: ["shared"], root: "^0!" })).toThrow("missing string");
    expect(() => unpackJson({ ...packed, strings: ["shared"], root: "^" })).toThrow("missing string");
    expect(isPackedJson(packed)).toBe(true);
    expect(isPackedJson(sample())).toBe(false);
    expect(isPackedJson({ ...sample(), packed: true })).toBe(false);
  });

  it("packs the same value to the same text every time", () => {
    expect(JSON.stringify(packJson(sample()))).toBe(JSON.stringify(packJson(sample())));
  });
});
