/**
 * Decoders for the user state that is shared (see `collections.ts`): decision
 * marks, notes, the compare list, ad availability marks, duplicate answers,
 * custom listings, saved weight presets and watched UR rooms.
 *
 * They live in the domain because every place that handles these values must
 * agree on them: the app when it loads its own storage, anything that merges
 * a copy from elsewhere into it, and anything that stores a copy for a
 * person. Each decoder is total (any JSON in, a well-formed value out) and
 * idempotent (`decode(decode(x))` equals `decode(x)`), and drops what it does
 * not recognise rather than failing.
 */
import type { AvailabilityMap } from "../availability";
import { MAX_COMPARE } from "../compare";
import { listingKey } from "../listingKey";
import { LISTING_MARKS, type MarkMap } from "../marks";
import { isViewingTime, type ListingNote, type NoteMap } from "../notes";
import type { DuplicateDecision } from "../possibleDuplicates";
import { DEFAULT_CONFIG, DEFAULT_FEATURE_PREFERENCES, DEFAULT_FEATURE_WEIGHTS } from "../scoringConfig";
import type { EnrichedListing } from "../types";
import type { WeightPreset } from "../weightPresets";

export type PlainObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is PlainObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const objectOrEmpty = (value: unknown): PlainObject => (isPlainObject(value) ? value : {});

const MARK_KEYS = new Set<string>(LISTING_MARKS.map((mark) => mark.key));

export function decodeMarks(raw: unknown): MarkMap {
  if (!isPlainObject(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(([, mark]) => typeof mark === "string" && MARK_KEYS.has(mark)),
  ) as MarkMap;
}

/** Notes need text or a viewing time; a malformed viewing time is dropped, not the note. */
export function decodeNotes(raw: unknown): NoteMap {
  if (!isPlainObject(raw)) return {};
  const notes: [string, ListingNote][] = [];
  for (const [key, note] of Object.entries(raw)) {
    if (!isPlainObject(note) || typeof note.text !== "string") continue;
    const viewingAt = isViewingTime(note.viewingAt) ? note.viewingAt : null;
    if (note.text.trim() === "" && viewingAt == null) continue;
    const updatedAt = typeof note.updatedAt === "string" ? note.updatedAt : "";
    notes.push([key, { text: note.text, viewingAt, updatedAt }]);
  }
  // fromEntries defines own properties, so a listing key such as "__proto__" is kept as a note, not taken as a prototype.
  return Object.fromEntries(notes);
}

/** The compare list: distinct listing keys, at most MAX_COMPARE of them. */
export function decodeCompare(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((key): key is string => typeof key === "string"))].slice(0, MAX_COMPARE);
}

/**
 * Saved weight presets need an id, a name and weights. Weights are merged
 * over the defaults like the config's, so a preset saved before a criterion
 * existed still applies cleanly.
 */
export function decodeWeightPresets(raw: unknown): WeightPreset[] {
  if (!Array.isArray(raw)) return [];
  const presets: WeightPreset[] = [];
  for (const preset of raw) {
    if (!isPlainObject(preset) || typeof preset.id !== "string" || typeof preset.label !== "string") continue;
    if (!isPlainObject(preset.weights) || preset.label.trim() === "") continue;
    if (presets.some((kept) => kept.id === preset.id)) continue;
    presets.push({
      id: preset.id,
      label: preset.label,
      description: typeof preset.description === "string" ? preset.description : "Saved by you",
      weights: { ...DEFAULT_CONFIG.weights, ...numbersIn(preset.weights) },
      featureWeights: { ...DEFAULT_FEATURE_WEIGHTS, ...numbersIn(objectOrEmpty(preset.featureWeights)) },
      featurePreferences: {
        ...DEFAULT_FEATURE_PREFERENCES,
        ...Object.fromEntries(Object.entries(objectOrEmpty(preset.featurePreferences))
          .filter(([, preference]) => preference === "prefer" || preference === "avoid")),
      },
      custom: true,
    });
  }
  return presets;
}

const numbersIn = (raw: PlainObject) =>
  Object.fromEntries(Object.entries(raw).filter(([, value]) => typeof value === "number" && Number.isFinite(value)));

/** Hand-made "this ad is gone / still listed" marks; malformed entries are dropped. */
export function decodeAvailabilityMarks(raw: unknown): AvailabilityMap {
  if (!isPlainObject(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([, mark]) =>
    isPlainObject(mark)
    && (mark.state === "gone" || mark.state === "listed")
    && typeof mark.source === "string"
    && typeof mark.url === "string"
    && typeof mark.checkedAt === "string" && Number.isFinite(Date.parse(mark.checkedAt))
    && mark.method === "manual"
    && typeof mark.evidence === "string",
  )) as AvailabilityMap;
}

/**
 * Custom listings must at least have a name and a rent to be scored. One
 * listing per listing key: the first is kept, since everything that handles
 * custom listings identifies one by that key.
 */
export function decodeCustomListings(raw: unknown): EnrichedListing[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.filter((listing): listing is EnrichedListing => {
    if (!isPlainObject(listing) || typeof listing.name !== "string" || typeof listing.rent !== "number" || !Number.isFinite(listing.rent)) return false;
    const key = listingKey(listing as unknown as EnrichedListing);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Duplicate-pair decisions: a verdict, both sides' ad keys and a time; anything else is dropped. */
export function decodeDuplicateDecisions(raw: unknown): Record<string, DuplicateDecision> {
  if (!isPlainObject(raw)) return {};
  const strings = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string");
  return Object.fromEntries(Object.entries(raw).filter(([, decision]) =>
    isPlainObject(decision)
    && (decision.verdict === "same" || decision.verdict === "different")
    && strings(decision.a) && strings(decision.b)
    && typeof decision.decidedAt === "string",
  )) as Record<string, DuplicateDecision>;
}

/** UR rooms being waited for: distinct room ids. */
export function decodeUrRoomWatch(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === "string" && id !== ""))];
}
