/**
 * WHAT is shared: the closed set of user-state collections that travel
 * between a person's browsers, and nothing else. Whatever carries them (a
 * Backup & sync file, an account kept on a server) takes the set from here.
 *
 * Everything needed to treat a collection the same way everywhere is here:
 * its type, its decoder, how it splits into entries (the unit two devices can
 * change independently) and which entry survives when both changed the same
 * one. A browser merges with these rules; anything that stores a collection
 * for a person validates with the same decoder and never merges.
 *
 * Decisions travel, preferences stay: weights, filters, places, columns, map
 * areas, the inquiry profile and the last-visit line are per-browser and are
 * deliberately absent. Adding a collection means adding it to
 * `SharedCollections`, `COLLECTION_IDS` and `COLLECTIONS`; the compiler
 * refuses a registry that misses one, and so does every table keyed by
 * `CollectionId` (the browser's storage keys, Backup & sync's merge rules).
 */
import type { AvailabilityMap } from "../availability";
import { canonicalJson } from "../canonicalJson";
import { MAX_COMPARE } from "../compare";
import { listingKey } from "../listingKey";
import type { ListingMark, MarkMap } from "../marks";
import type { ListingNote, NoteMap } from "../notes";
import type { DuplicateDecision } from "../possibleDuplicates";
import type { EnrichedListing } from "../types";
import type { WeightPreset } from "../weightPresets";
import {
  decodeAvailabilityMarks,
  decodeCompare,
  decodeCustomListings,
  decodeDuplicateDecisions,
  decodeMarks,
  decodeNotes,
  decodeUrRoomWatch,
  decodeWeightPresets,
} from "./decoders";

/** Every shared collection and the type of its whole value. */
export interface SharedCollections {
  /** Decision marks by listing key. */
  marks: MarkMap;
  /** Notes and booked viewings by listing key. */
  notes: NoteMap;
  /** The compare list: listing keys, in order, at most MAX_COMPARE. */
  compare: string[];
  /** Hand-made "this ad is gone / still listed" marks by ad key. */
  availabilityMarks: AvailabilityMap;
  /** Answers to "are these one home?" by pair key. */
  duplicateDecisions: Record<string, DuplicateDecision>;
  /** Listings the user added by hand. */
  customListings: EnrichedListing[];
  /** Weight presets the user saved. */
  weightPresets: WeightPreset[];
  /** UR rooms being waited for: room ids. */
  urRoomWatch: string[];
}

export type CollectionId = keyof SharedCollections;

export const COLLECTION_IDS = [
  "marks",
  "notes",
  "compare",
  "availabilityMarks",
  "duplicateDecisions",
  "customListings",
  "weightPresets",
  "urRoomWatch",
] as const satisfies readonly CollectionId[];

/** Compile-time proof that COLLECTION_IDS lists every collection. */
type Missing = Exclude<CollectionId, (typeof COLLECTION_IDS)[number]>;
const ALL_LISTED: Missing extends never ? true : never = true;
void ALL_LISTED;

const ID_SET: ReadonlySet<string> = new Set(COLLECTION_IDS);

export function isCollectionId(value: unknown): value is CollectionId {
  return typeof value === "string" && ID_SET.has(value);
}

/**
 * How one collection behaves. `T` is the whole value; `E` is one entry, the
 * unit that two devices can add, change or remove independently.
 */
export interface CollectionSpec<T, E> {
  readonly id: CollectionId;
  /** What a person calls it ("Decision marks"). */
  readonly label: string;
  /** Largest value a store keeps for a person, as UTF-8 bytes of its canonical JSON. */
  readonly maxBytes: number;
  /** Total and idempotent: any JSON in, a well-formed value out. */
  decode(raw: unknown): T;
  /** The value as entries by stable id. Map order is the value's order. */
  entries(value: T): Map<string, E>;
  /** The inverse of `entries`. Applies the collection's own cap, if it has one. */
  build(entries: ReadonlyMap<string, E>): T;
  /**
   * Both sides changed one entry to different things: the survivor. Every
   * device must reach the same answer, so it may use only the two entries
   * (a timestamp they carry), and otherwise takes `remote`.
   */
  resolve(local: E, remote: E): E;
}

const KB = 1024;

const record = <E>() => ({
  entries: (value: Record<string, E>) => new Map(Object.entries(value)),
  build: (entries: ReadonlyMap<string, E>) => Object.fromEntries(entries) as Record<string, E>,
});

const idList = (cap = Number.POSITIVE_INFINITY) => ({
  entries: (value: string[]) => new Map(value.map((id) => [id, id])),
  build: (entries: ReadonlyMap<string, string>) => [...entries.keys()].slice(0, cap),
});

const keyedList = <E>(id: (item: E) => string) => ({
  entries: (value: E[]) => {
    const map = new Map<string, E>();
    for (const item of value) if (!map.has(id(item))) map.set(id(item), item);
    return map;
  },
  build: (entries: ReadonlyMap<string, E>) => [...entries.values()],
});

const remoteWins = <E>(_local: E, remote: E): E => remote;

/** The entry with the later time survives; an unreadable or equal time leaves `remote`. */
const laterWins = <E>(time: (entry: E) => string) => (local: E, remote: E): E => {
  const [l, r] = [Date.parse(time(local)), Date.parse(time(remote))];
  return Number.isFinite(l) && (!Number.isFinite(r) || l > r) ? local : remote;
};

export const COLLECTIONS: { readonly [K in CollectionId]: CollectionSpec<SharedCollections[K], never> } = {
  marks: spec<MarkMap, ListingMark>({
    id: "marks", label: "Decision marks", maxBytes: 512 * KB,
    decode: decodeMarks, ...record<ListingMark>(), resolve: remoteWins,
  }),
  notes: spec<NoteMap, ListingNote>({
    id: "notes", label: "Notes & viewings", maxBytes: 1024 * KB,
    decode: decodeNotes, ...record<ListingNote>(), resolve: laterWins((note) => note.updatedAt),
  }),
  compare: spec<string[], string>({
    id: "compare", label: "Compare list", maxBytes: 16 * KB,
    decode: decodeCompare, ...idList(MAX_COMPARE), resolve: remoteWins,
  }),
  availabilityMarks: spec<AvailabilityMap, AvailabilityMap[string]>({
    id: "availabilityMarks", label: "Ads marked gone/listed", maxBytes: 512 * KB,
    decode: decodeAvailabilityMarks, ...record<AvailabilityMap[string]>(), resolve: laterWins((mark) => mark.checkedAt),
  }),
  duplicateDecisions: spec<Record<string, DuplicateDecision>, DuplicateDecision>({
    id: "duplicateDecisions", label: "Duplicate answers", maxBytes: 512 * KB,
    decode: decodeDuplicateDecisions, ...record<DuplicateDecision>(), resolve: laterWins((decision) => decision.decidedAt),
  }),
  customListings: spec<EnrichedListing[], EnrichedListing>({
    id: "customListings", label: "Custom listings", maxBytes: 1024 * KB,
    decode: decodeCustomListings, ...keyedList<EnrichedListing>(listingKey), resolve: remoteWins,
  }),
  weightPresets: spec<WeightPreset[], WeightPreset>({
    id: "weightPresets", label: "Saved weight presets", maxBytes: 256 * KB,
    decode: decodeWeightPresets, ...keyedList<WeightPreset>((preset) => preset.id), resolve: remoteWins,
  }),
  urRoomWatch: spec<string[], string>({
    id: "urRoomWatch", label: "Watched UR rooms", maxBytes: 64 * KB,
    decode: decodeUrRoomWatch, ...idList(), resolve: remoteWins,
  }),
};

/** Keeps `E` honest where a spec is written, while one registry holds every collection. */
function spec<T, E>(s: CollectionSpec<T, E>): CollectionSpec<T, never> {
  return s as unknown as CollectionSpec<T, never>;
}

/** The spec of one collection with its entry type opened up, for code that handles any collection. */
export function collectionSpec<K extends CollectionId>(id: K): CollectionSpec<SharedCollections[K], unknown> {
  return COLLECTIONS[id] as unknown as CollectionSpec<SharedCollections[K], unknown>;
}

/** The largest `maxBytes` of any collection: a request body cannot usefully be larger than this plus its envelope. */
export const MAX_COLLECTION_BYTES = Math.max(...COLLECTION_IDS.map((id) => COLLECTIONS[id].maxBytes));

export type CollectionValidation<T> =
  | { ok: true; value: T; bytes: number }
  | { ok: false; reason: "malformed" | "too-large"; detail: string };

/**
 * Is `raw` a value this collection may keep, exactly as it stands? Decoding
 * must change nothing (else something in it is not understood here, and
 * keeping it would silently lose that part) and it must fit `maxBytes`.
 * The app decodes everything it loads, so a value it holds always passes the
 * first check against the same build.
 */
export function validateCollectionValue<K extends CollectionId>(id: K, raw: unknown): CollectionValidation<SharedCollections[K]> {
  const { decode, maxBytes, label } = collectionSpec(id);
  const value = decode(raw);
  const canonical = canonicalJson(value);
  let given: string | undefined;
  try {
    given = canonicalJson(raw);
  } catch {
    given = undefined;
  }
  if (given !== canonical) {
    return { ok: false, reason: "malformed", detail: `${label}: the value has parts this version does not accept` };
  }
  const bytes = utf8Length(canonical);
  if (bytes > maxBytes) {
    return { ok: false, reason: "too-large", detail: `${label}: ${bytes} bytes is over the ${maxBytes} byte limit` };
  }
  return { ok: true, value, bytes };
}

/** True when two values of a collection hold the same content (key order aside). */
export function sameContent(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** UTF-8 length without TextEncoder, so the domain needs no platform API. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}
