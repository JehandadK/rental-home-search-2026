/**
 * Publish the data the browser fetches (public/data/, served by Vite):
 *
 *   listings.json   the compact listing payload
 *   reference.json  the managed reference catalog snapshot (cities,
 *                   boundaries, places), exported through the repository
 *   ur-rooms.json   every UR room we know of, open or closed, from
 *                   data/ur-history.json (src/domain/urRooms.ts)
 *
 * `listings.json` remains the complete archival/enrichment artifact for CLI
 * analysis. The dashboard recomputes all proximity fields through
 * ProximityIndex, so shipping the seven baked nearest-place objects and
 * geocoder audit string wastes ~1 MB. This derivative removes only those
 * redundant fields; costs, lifecycle, parking and listing details remain.
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteJson, DATA_DIR, REFERENCE_CATALOG_DIR } from "../src/storage/json/dataStore";
import { JsonReferenceDataRepository } from "../src/storage/json/jsonReferenceDataRepository";
import { WEB_PUBLISH_DIR } from "../src/node/dataPaths";
import { mkdir } from "node:fs/promises";
import type { EnrichedListing } from "../src/domain/types";
import { normalizeListingAttributes } from "../src/domain/listingAttributes";
import { deduplicateListings } from "../src/domain/listingDedup";
import { packListings } from "../src/domain/webPayload";
import { withAvailability } from "../src/domain/availability";
import { inferredAgency } from "../src/domain/agencyNames";
import { readAvailability } from "../src/storage/json/availabilityStore";
import { toListingAgency } from "../src/collectors/shared/agency";
import { BACKUP_DIR, JsonSourceStore, SOURCES_DIR } from "../src/storage/json/dataStore";
import { readUrHistory } from "../src/storage/json/urHistoryStore";
import { deriveUrRooms } from "../src/domain/urRooms";
import { UR_SOURCE } from "../src/domain/ur";
import { heldUrRooms, urEstateInputs } from "../src/data-layer/urRoomHistory";
import { UR_ROOMS_ASSET } from "../src/web/data/urRoomsClient";

const INPUT = join(DATA_DIR, "listings.json");
const OUTPUT = join(WEB_PUBLISH_DIR, "listings.json");
const REFERENCE_OUTPUT = join(WEB_PUBLISH_DIR, "reference.json");
const UR_ROOMS_OUTPUT = join(WEB_PUBLISH_DIR, UR_ROOMS_ASSET);

const inputText = await readFile(INPUT, "utf8");
const listings = JSON.parse(inputText) as EnrichedListing[];
// Keep the browser payload clean even when listings.json came from an older
// build. `data:build` uses the same matcher, while this is a final safeguard.
const availability = await readAvailability();
// Bake portal availability checks (data/availability.json) into each ad so the
// dashboard can hide properties every portal has taken down.
const uniqueListings = (deduplicateListings(listings) as EnrichedListing[]).map((listing) => withAvailability(listing, availability));
const compact = uniqueListings.map((listing) => {
  const {
    poi1: _poi1,
    poi2: _poi2,
    carAuction: _carAuction,
    shop: _shop,
    station: _station,
    busStop: _busStop,
    school: _school,
    kindergarten: _kindergarten,
    childcareAny: _childcareAny,
    geocodeMatched: _geocodeMatched,
    // These verbose audit/detail fields remain in archival listings.json and
    // source files, but are not rendered by the dashboard. Keep the compact
    // structured fields that scoring and expanded rows actually consume.
    notes: _notes,
    // agencyInfo carries the name. Older rows name a store without its block:
    // derive brand and branch from the name so the agency filter can group them.
    agency,
    agencyInfo,
    sourceDetails: _sourceDetails,
    ...webListing
  } = listing;
  // Normalize at build time, not on every browser render. The raw value is
  // retained only when it adds information beyond the bilingual labels; this
  // avoids repeating the same Japanese text three times in the web bundle.
  const attributes = normalizeListingAttributes(listing).map((attribute) => ({
    ...attribute,
    raw: attribute.raw === attribute.labelJa ? "" : attribute.raw,
  }));
  // A RoomSpot ad not read yet: its company is known (inferredAgency), its office is not.
  const store = agencyInfo ?? (agency ? toListingAgency({ name: agency }) : inferredAgency(listing));
  return { ...webListing, ...(store ? { agencyInfo: store } : {}), attributes };
});

const reference = await new JsonReferenceDataRepository(REFERENCE_CATALOG_DIR).loadSnapshot();
// Names the reference it was built beside, so the API and the release check can refuse a mixed pair.
const payload = { ...packListings(compact), referenceRevision: reference.revision };
await mkdir(WEB_PUBLISH_DIR, { recursive: true });
// Compact, like the files beside it: indentation was a fifth of the file.
await atomicWriteJson(OUTPUT, payload, { compact: true });
// Compact: the Kanto boundaries are ~100k coordinates, a third the size without indentation.
await atomicWriteJson(REFERENCE_OUTPUT, reference, { compact: true });
// Sizes of the files as they are on disk, not of a second serialization of each made only to measure it.
const before = Buffer.byteLength(inputText);
const after = (await stat(OUTPUT)).size;
console.log(
  `Wrote ${OUTPUT}: ${compact.length} listings (${listings.length - uniqueListings.length} duplicates merged), ` +
    `${(after / 1024).toFixed(0)} KiB (${Math.round((1 - after / before) * 100)}% smaller than listings.json)`,
);
console.log(
  `Wrote ${REFERENCE_OUTPUT}: reference catalog ${reference.revision.slice(0, 12)} ` +
    `(${reference.cities.records.length} cities, ${reference.boundaries.records.length} boundaries, ${reference.places.records.length} places)`,
);

// The UR rooms page is optional: a bad history file skips it and leaves the files above published.
try {
  const history = await readUrHistory();
  // "Now" is the newest thing the history saw, not the build's clock: an unchanged
  // history builds an unchanged file, and "days open so far" counts to the last sweep.
  const seen = [...history.sweeps, ...history.estatePages].map((record) => record.capturedAt).filter(Boolean).sort();
  const urRooms = deriveUrRooms({
    history,
    estates: urEstateInputs(reference),
    heldRooms: heldUrRooms(await new JsonSourceStore(SOURCES_DIR, BACKUP_DIR).readSource(UR_SOURCE)),
    now: seen.at(-1) ?? new Date().toISOString(),
  });
  await atomicWriteJson(UR_ROOMS_OUTPUT, urRooms, { compact: true });
  console.log(
    `Wrote ${UR_ROOMS_OUTPUT}: ${urRooms.rooms.length} UR rooms (${urRooms.rooms.filter((room) => room.status === "open").length} open) ` +
      `in ${urRooms.estates.length} estates, history from ${urRooms.historyFrom ?? "nothing yet"}`,
  );
} catch (error) {
  console.error(`Skipped ${UR_ROOMS_OUTPUT}: ${(error as Error).message}`);
}
