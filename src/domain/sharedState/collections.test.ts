import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonicalJson";
import { MAX_COMPARE } from "../compare";
import {
  COLLECTION_IDS,
  COLLECTIONS,
  collectionSpec,
  isCollectionId,
  sameContent,
  validateCollectionValue,
  type CollectionId,
} from "./collections";
import { decodeNotes } from "./decoders";
import type { EnrichedListing } from "../types";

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

  it("isCollectionId accepts only the closed set", () => {
    for (const id of COLLECTION_IDS) expect(isCollectionId(id)).toBe(true);
    for (const junk of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "", "Marks", "marks ", "state", 1, null, undefined, {}, ["marks"]]) {
      expect(isCollectionId(junk)).toBe(false);
    }
  });
});

describe("every collection", () => {
  const isRecord = (id: CollectionId) => RECORD_IDS.includes(id);

  it("decode leaves a well-formed value alone and is idempotent, for dirty input too", () => {
    for (const id of COLLECTION_IDS) {
      const spec = collectionSpec(id);
      const sample = SAMPLES[id];
      const once = spec.decode(sample);
      expect(once, id).toEqual(sample);
      expect(spec.decode(once), id).toEqual(once);
      expect(sameContent(spec.decode(JSON.parse(JSON.stringify(once))), once), id).toBe(true);
      const dirty = isRecord(id)
        ? { ...(sample as object), junk: 1, "": null, "x": { text: 1 } }
        : [...(sample as unknown[]), 1, null, "", {}, [], ...(sample as unknown[])];
      const cleaned = spec.decode(dirty);
      expect(spec.decode(cleaned), id).toEqual(cleaned);
    }
  });

  it("build(entries(v)) holds the same content as v", () => {
    for (const id of COLLECTION_IDS) {
      const spec = collectionSpec(id);
      const value = spec.decode(SAMPLES[id]);
      expect(spec.entries(value).size, id).toBeGreaterThan(0);
      expect(sameContent(spec.build(spec.entries(value)), value), id).toBe(true);
    }
  });

  it("garbage decodes to the empty value, with no entries", () => {
    for (const id of COLLECTION_IDS) {
      const spec = collectionSpec(id);
      const sample = SAMPLES[id];
      const empty = isRecord(id) ? {} : [];
      const wrongContainer = isRecord(id) ? [sample] : { x: sample };
      for (const junk of [null, undefined, 5, 0, "text", "", true, false, wrongContainer]) {
        const decoded = spec.decode(junk);
        expect(decoded, id).toEqual(empty);
        expect(spec.entries(decoded).size, id).toBe(0);
      }
    }
  });

  it("validate accepts the decoded sample, key order aside, and the empty value", () => {
    for (const id of COLLECTION_IDS) {
      const value = collectionSpec(id).decode(SAMPLES[id]);
      expect(validateCollectionValue(id, value), id).toEqual({ ok: true, value, bytes: bytesOf(value) });
      if (isRecord(id)) {
        const reversed = Object.fromEntries(Object.entries(value as object).reverse());
        expect(validateCollectionValue(id, reversed).ok, id).toBe(true);
      }
      expect(validateCollectionValue(id, isRecord(id) ? {} : []).ok, id).toBe(true);
    }
  });

  it("validate rejects the wrong kind of value, and what the decoder would drop, as malformed", () => {
    for (const id of COLLECTION_IDS) {
      const sample = SAMPLES[id];
      const dirty = isRecord(id) ? { ...(sample as object), junk: 1 } : [...(sample as unknown[]), 42];
      for (const junk of [undefined, null, 1, "x", true, isRecord(id) ? [] : {}, dirty]) {
        expect(validateCollectionValue(id, junk), id).toMatchObject({ ok: false, reason: "malformed" });
      }
    }
  });
});

describe("validateCollectionValue: malformed cases", () => {
  const malformed = (id: CollectionId, raw: unknown) => expect(validateCollectionValue(id, raw)).toMatchObject({ ok: false, reason: "malformed" });

  it("an entry the decoder would drop", () => {
    // an unknown mark kind
    malformed("marks", { a: "favourite" });
    // a blank note
    malformed("notes", { a: { text: " ", viewingAt: null, updatedAt: NOW } });
    // duplicates, or empty ids
    malformed("compare", ["a", "a"]);
    malformed("urRoomWatch", ["a", "a"]);
    malformed("urRoomWatch", [""]);
    // an availability mark that is not manual
    malformed("availabilityMarks", { a: { state: "gone", checkedAt: NOW, source: "s", url: "u", method: "scrape", evidence: "e" } });
    // a custom listing without a rent
    malformed("customListings", [{ id: "x", name: "n" }]);
    // a cyclic value does not throw
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    malformed("marks", cyclic);
  });

  it("a value the decoder would normalise", () => {
    // a note missing fields the decoder would default
    malformed("notes", { a: { text: "hi" } });
    malformed("notes", { a: { text: "hi", viewingAt: null } });
    malformed("notes", { a: { text: "hi", updatedAt: NOW } });
    // a preset
    malformed("weightPresets", [{ id: "p", label: "x", weights: { rent: 1 } }]);
    malformed("weightPresets", [{ id: "p", label: "  ", weights: {} }]);
    // a compare list over the cap
    const keys = Array.from({ length: MAX_COMPARE + 1 }, (_, i) => `k${i}`);
    malformed("compare", keys);
    expect(validateCollectionValue("compare", keys.slice(0, MAX_COMPARE)).ok).toBe(true);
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

  it("reports the UTF-8 byte count of mixed 1- to 4-byte text, as a value and as a key", () => {
    const text = "a é 日 😀 z";
    const value = [text];
    const result = validateCollectionValue("urRoomWatch", value);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bytes).toBe(bytesOf(value));
    // as a key too (marks keys are free text)
    const marks = { [text]: "taken" };
    const m = validateCollectionValue("marks", marks);
    expect(m.ok).toBe(true);
    if (m.ok) expect(m.bytes).toBe(bytesOf(marks));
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
  // Assigning `notes["__proto__"] = ...` on a plain `{}` would set the prototype and lose the note.
  it("notes keep a note stored under the key __proto__", () => {
    const note = { text: "hi", viewingAt: null, updatedAt: "x" };
    const decoded = decodeNotes(JSON.parse(`{"__proto__":${JSON.stringify(note)}}`));
    expect(Object.keys(decoded)).toEqual(["__proto__"]);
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
