import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonicalJson";
import { MAX_COMPARE } from "../compare";
import {
  COLLECTION_IDS,
  COLLECTIONS,
  collectionSpec,
  isCollectionId,
  MAX_COLLECTION_BYTES,
  sameContent,
  validateCollectionValue,
  type CollectionId,
} from "./collections";
import { decodeNotes } from "./decoders";
import type { EnrichedListing } from "../types";
import type { MarkMap } from "../marks";

const asListing = (value: object) => value as unknown as EnrichedListing;

const NOW = "2026-11-18T00:00:00.000Z";

/** A realistic, non-trivial, already well-formed value per collection. */
const SAMPLES: Record<CollectionId, unknown> = {
  marks: { "suumo-1": "shortlisted", "日本橋マンション|東京都|120000": "not-interested", "z": "taken" },
  notes: {
    "suumo-1": { text: "Nice light 🌞", viewingAt: "2026-12-01T10:30", updatedAt: NOW },
    "athome-2": { text: "", viewingAt: "2026-12-02", updatedAt: NOW },
  },
  compare: ["suumo-1", "athome-2", "ur-3"],
  availabilityMarks: {
    "suumo:jnc_1": { state: "gone", checkedAt: NOW, source: "suumo", url: "https://example.test/chintai/jnc_1", method: "manual", evidence: "called" },
  },
  duplicateDecisions: { "a|b": { verdict: "same", a: ["suumo:1"], b: ["athome:2"], decidedAt: NOW } },
  customListings: [
    { id: "custom-1", name: "家 1", address: "東京", rent: 100000 },
    { id: "custom-2", name: "Home 2", address: "Tokyo", rent: 90000 },
  ],
  weightPresets: [],
  urRoomWatch: ["room-1", "room-2"],
};
// A preset the decoder leaves alone is one it has already normalised.
SAMPLES.weightPresets = collectionSpec("weightPresets").decode([
  { id: "p1", label: "Mine", description: "d", weights: { rent: 9 }, custom: true },
  { id: "p2", label: "Other", weights: { size: 3 }, featurePreferences: { pet: "prefer" } },
]);

const RECORD_IDS: CollectionId[] = ["marks", "notes", "availabilityMarks", "duplicateDecisions"];
const LIST_IDS: CollectionId[] = ["compare", "customListings", "weightPresets", "urRoomWatch"];
const bytesOf = (value: unknown) => new TextEncoder().encode(canonicalJson(value)).length;

describe("registry", () => {
  it("lists the eight collections once each and the registry agrees", () => {
    expect([...COLLECTION_IDS].sort()).toEqual([...RECORD_IDS, ...LIST_IDS].sort());
    expect(new Set(COLLECTION_IDS).size).toBe(8);
    for (const id of COLLECTION_IDS) {
      expect(COLLECTIONS[id].id).toBe(id);
      expect(collectionSpec(id)).toBe(COLLECTIONS[id]);
      expect(COLLECTIONS[id].label).not.toBe("");
      expect(COLLECTIONS[id].maxBytes).toBeGreaterThan(0);
    }
  });

  it("MAX_COLLECTION_BYTES is the largest maxBytes", () => {
    expect(MAX_COLLECTION_BYTES).toBe(Math.max(...COLLECTION_IDS.map((id) => COLLECTIONS[id].maxBytes)));
  });

  it("isCollectionId accepts only the closed set", () => {
    for (const id of COLLECTION_IDS) expect(isCollectionId(id)).toBe(true);
    for (const junk of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "", "Marks", "marks ", "state", 1, null, undefined, {}, ["marks"]]) {
      expect(isCollectionId(junk)).toBe(false);
    }
  });
});

describe.each(COLLECTION_IDS)("%s", (id) => {
  const spec = collectionSpec(id);
  const sample = SAMPLES[id];

  it("the sample is a fixed point of decode (decode is idempotent)", () => {
    const once = spec.decode(sample);
    expect(once).toEqual(sample);
    expect(spec.decode(once)).toEqual(once);
    expect(sameContent(spec.decode(JSON.parse(JSON.stringify(once))), once)).toBe(true);
  });

  it("decode is idempotent for dirty input", () => {
    const dirty = RECORD_IDS.includes(id)
      ? { ...(sample as object), junk: 1, "": null, "x": { text: 1 } }
      : [...(sample as unknown[]), 1, null, "", {}, [], ...(sample as unknown[])];
    const once = spec.decode(dirty);
    expect(spec.decode(once)).toEqual(once);
  });

  it("build(entries(v)) holds the same content as v, and decode(build(entries(decode(x)))) too", () => {
    const value = spec.decode(sample);
    expect(sameContent(spec.build(spec.entries(value)), value)).toBe(true);
    expect(sameContent(spec.decode(spec.build(spec.entries(spec.decode(sample)))), value)).toBe(true);
  });

  it("entries ids are unique, stable and non-empty in number", () => {
    const value = spec.decode(sample);
    const a = [...spec.entries(value).keys()];
    const b = [...spec.entries(spec.decode(JSON.parse(JSON.stringify(value)))).keys()];
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(a.length);
    expect(a.length).toBeGreaterThan(0);
  });

  it("garbage decodes to the empty value, with no entries", () => {
    const empty = RECORD_IDS.includes(id) ? {} : [];
    const wrongContainer = RECORD_IDS.includes(id) ? [sample] : { x: sample };
    for (const junk of [null, undefined, 5, 0, "text", "", true, false, wrongContainer]) {
      const decoded = spec.decode(junk);
      expect(decoded).toEqual(empty);
      expect(spec.entries(decoded).size).toBe(0);
    }
  });

  it("the empty value builds from no entries", () => {
    expect(spec.build(new Map())).toEqual(RECORD_IDS.includes(id) ? {} : []);
  });

  it("validate accepts the decoded sample, key order aside", () => {
    const value = spec.decode(sample);
    const result = validateCollectionValue(id, value);
    expect(result).toEqual({ ok: true, value, bytes: bytesOf(value) });
    if (RECORD_IDS.includes(id)) {
      const reversed = Object.fromEntries(Object.entries(value as object).reverse());
      expect(validateCollectionValue(id, reversed).ok).toBe(true);
    }
  });

  it("validate accepts the empty value and rejects undefined, null, numbers and strings as malformed", () => {
    expect(validateCollectionValue(id, RECORD_IDS.includes(id) ? {} : []).ok).toBe(true);
    for (const junk of [undefined, null, 1, "x", true, RECORD_IDS.includes(id) ? [] : {}]) {
      expect(validateCollectionValue(id, junk)).toMatchObject({ ok: false, reason: "malformed" });
    }
  });

  it("validate rejects what the decoder would drop", () => {
    const dirty = RECORD_IDS.includes(id)
      ? { ...(sample as object), junk: 1 }
      : [...(sample as unknown[]), 42];
    expect(validateCollectionValue(id, dirty)).toMatchObject({ ok: false, reason: "malformed" });
  });
});

describe("validateCollectionValue: malformed cases", () => {
  const malformed = (id: CollectionId, raw: unknown) => expect(validateCollectionValue(id, raw)).toMatchObject({ ok: false, reason: "malformed" });

  it("an unknown mark kind", () => malformed("marks", { a: "favourite" }));
  it("a note missing fields the decoder would default", () => {
    malformed("notes", { a: { text: "hi" } });
    malformed("notes", { a: { text: "hi", viewingAt: null } });
    malformed("notes", { a: { text: "hi", updatedAt: NOW } });
  });
  it("a blank note", () => malformed("notes", { a: { text: " ", viewingAt: null, updatedAt: NOW } }));
  it("a compare list over the cap", () => {
    const keys = Array.from({ length: MAX_COMPARE + 1 }, (_, i) => `k${i}`);
    malformed("compare", keys);
    expect(validateCollectionValue("compare", keys.slice(0, MAX_COMPARE)).ok).toBe(true);
  });
  it("a compare list with duplicates", () => malformed("compare", ["a", "a"]));
  it("a ur watch with duplicates or empty ids", () => {
    malformed("urRoomWatch", ["a", "a"]);
    malformed("urRoomWatch", [""]);
  });
  it("a preset the decoder would normalise", () => {
    malformed("weightPresets", [{ id: "p", label: "x", weights: { rent: 1 } }]);
    malformed("weightPresets", [{ id: "p", label: "  ", weights: {} }]);
  });
  it("an availability mark that is not manual", () => {
    malformed("availabilityMarks", { a: { state: "gone", checkedAt: NOW, source: "s", url: "u", method: "scrape", evidence: "e" } });
  });
  it("a custom listing without a rent", () => malformed("customListings", [{ id: "x", name: "n" }]));
  it("a cyclic value does not throw", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    malformed("marks", cyclic);
  });
});

describe("validateCollectionValue: size", () => {
  // urRoomWatch holds ["<id>"]: 4 bytes of JSON around the id's UTF-8 bytes.
  const max = COLLECTIONS.urRoomWatch.maxBytes;
  const overhead = 4;

  it("accepts exactly maxBytes and rejects one more (ASCII)", () => {
    const fits = validateCollectionValue("urRoomWatch", ["a".repeat(max - overhead)]);
    expect(fits).toMatchObject({ ok: true, bytes: max });
    const over = validateCollectionValue("urRoomWatch", ["a".repeat(max - overhead + 1)]);
    expect(over).toMatchObject({ ok: false, reason: "too-large" });
    expect(over.ok === false && over.detail).toContain(String(max + 1));
  });

  it("counts Japanese text (3 bytes a character), not characters", () => {
    const chars = (max - overhead) / 3;
    expect(Number.isInteger(chars)).toBe(true);
    expect(validateCollectionValue("urRoomWatch", ["あ".repeat(chars)])).toMatchObject({ ok: true, bytes: max });
    expect(validateCollectionValue("urRoomWatch", ["あ".repeat(chars + 1)])).toMatchObject({ ok: false, reason: "too-large" });
  });

  it("counts emoji (4 bytes, a surrogate pair) correctly at the boundary", () => {
    const chars = (max - overhead) / 4;
    expect(validateCollectionValue("urRoomWatch", ["😀".repeat(chars)])).toMatchObject({ ok: true, bytes: max });
    expect(validateCollectionValue("urRoomWatch", ["😀".repeat(chars + 1)])).toMatchObject({ ok: false, reason: "too-large" });
  });

  it.each([
    ["ASCII", "abc"],
    ["2-byte", "éñü£"],
    ["3-byte", "日本橋あ"],
    ["4-byte", "😀🏠𝒳"],
    ["mixed", "a é 日 😀 z"],
    ["lone high surrogate", "x\ud800y"],
    ["lone low surrogate", "x\udc00y"],
    ["high surrogate at the end", "x\ud83d"],
    ["reversed pair", "\ude00\ud83d"],
    ["quotes and control characters", 'q"\\\n\u0001 '],
  ])("reports the TextEncoder byte count of the canonical JSON: %s", (_name, text) => {
    const value = [text];
    const result = validateCollectionValue("urRoomWatch", value);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bytes).toBe(new TextEncoder().encode(canonicalJson(value)).length);
    // as a key too (marks keys are free text)
    const marks = { [text]: "taken" };
    const m = validateCollectionValue("marks", marks);
    expect(m.ok).toBe(true);
    if (m.ok) expect(m.bytes).toBe(new TextEncoder().encode(canonicalJson(marks)).length);
  });

  it("a keyed collection can be too-large too", () => {
    const huge = { id: "p", label: "x".repeat(COLLECTIONS.customListings.maxBytes), rent: 1, name: "n" };
    expect(validateCollectionValue("customListings", [huge])).toMatchObject({ ok: false, reason: "too-large" });
  });
});

describe("sameContent", () => {
  it("ignores object key order, not array order", () => {
    expect(sameContent({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(sameContent(["a", "b"], ["b", "a"])).toBe(false);
    expect(sameContent({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameContent([], {})).toBe(false);
    expect(sameContent(null, undefined)).toBe(false);
  });
});

describe("prototype-ish keys in record decoders", () => {
  const evil = ["constructor", "__proto__", "toString", "hasOwnProperty"];
  const own = (value: object) => Object.keys(value).sort();

  it("marks keep every such key as an own entry", () => {
    const raw = JSON.parse(`{${evil.map((k) => `${JSON.stringify(k)}:"shortlisted"`).join(",")}}`);
    expect(own(collectionSpec("marks").decode(raw))).toEqual([...evil].sort());
  });

  it("notes keep keys such as constructor and toString", () => {
    const note = { text: "hi", viewingAt: null, updatedAt: NOW };
    const raw = JSON.parse(`{"constructor":${JSON.stringify(note)},"toString":${JSON.stringify(note)}}`);
    expect(own(decodeNotes(raw))).toEqual(["constructor", "toString"]);
  });

  // DEFECT: decodeNotes (decoders.ts) writes `notes[key] = ...` on a plain `{}`.
  // Input: JSON.parse('{"__proto__":{"text":"hi","viewingAt":null,"updatedAt":"x"}}')
  // Expected: one own entry "__proto__" (or the entry dropped by design, but then
  // validateCollectionValue must not be fooled). Actual: the assignment sets the
  // result's PROTOTYPE, so the note silently vanishes and the returned object
  // inherits `text`/`viewingAt`/`updatedAt` from it. Fix: build with
  // Object.fromEntries / Object.defineProperty, as the other record decoders do.
  it("notes keep a note stored under the key __proto__", () => {
    const note = { text: "hi", viewingAt: null, updatedAt: "x" };
    const decoded = decodeNotes(JSON.parse(`{"__proto__":${JSON.stringify(note)}}`));
    expect(Object.keys(decoded)).toEqual(["__proto__"]);
  });

  it("the other record decoders keep a __proto__ key as an own entry", () => {
    const avail = { state: "gone", checkedAt: NOW, source: "s", url: "u", method: "manual", evidence: "e" };
    const decision = { verdict: "same", a: ["a"], b: ["b"], decidedAt: NOW };
    expect(own(collectionSpec("availabilityMarks").decode(JSON.parse(`{"__proto__":${JSON.stringify(avail)}}`)))).toEqual(["__proto__"]);
    expect(own(collectionSpec("duplicateDecisions").decode(JSON.parse(`{"__proto__":${JSON.stringify(decision)}}`)))).toEqual(["__proto__"]);
  });

  it("id-list and keyed-list collections hold such ids as plain data", () => {
    expect(collectionSpec("urRoomWatch").decode(evil)).toEqual(evil);
    expect(collectionSpec("compare").decode(["constructor", "__proto__", "toString"])).toEqual(["constructor", "__proto__", "toString"]);
    const spec = collectionSpec("customListings");
    const listings = evil.map((id) => asListing({ id, name: id, rent: 1 }));
    expect([...spec.entries(listings).keys()]).toEqual(evil);
  });
});

describe("numeric-looking keys", () => {
  it("keep their content through entries and build (order may differ)", () => {
    const spec = collectionSpec("marks");
    const value = { b: "taken", "10": "applied", "2": "shortlisted", a: "taken" } as MarkMap;
    expect(sameContent(spec.build(spec.entries(value)), value)).toBe(true);
    expect(validateCollectionValue("marks", value).ok).toBe(true);
  });
});

describe("duplicate keys within a keyed list", () => {
  it("entries keeps the first of two custom listings with one key", () => {
    const spec = collectionSpec("customListings");
    const first = asListing({ id: "x", name: "first", rent: 1 });
    const entries = spec.entries([first, asListing({ id: "x", name: "second", rent: 2 })]);
    expect([...entries.values()]).toEqual([first]);
  });

  // One listing per listing key: a list holding two could not survive entries/build, so it is not accepted as it stands.
  it("validate refuses duplicate custom listings, and the decoder keeps the first", () => {
    const dup = [{ id: "x", name: "a", rent: 1 }, { id: "x", name: "b", rent: 2 }];
    expect(validateCollectionValue("customListings", dup)).toMatchObject({ ok: false, reason: "malformed" });
    expect(collectionSpec("customListings").decode(dup)).toEqual([{ id: "x", name: "a", rent: 1 }]);
  });

});
