/**
 * Address-keyed, checkpointed geocoding; no repeated requests for shared addresses.
 * Exit 0: every address answered. Exit 2: listings.json written, but the geocoder failed twice
 * for some addresses (they stay ungeocoded until the next run). Exit 1: nothing reliable was written.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { enrichListing } from "../src/domain/enrichListing";
import { buildReferenceModel } from "../src/domain/referenceData";
import { JsonReferenceDataRepository } from "../src/storage/json/jsonReferenceDataRepository";
import { geocodeAddress } from "../src/integrations/geocode";
import { DATA_DIR, REFERENCE_CATALOG_DIR, atomicWriteJson } from "../src/storage/json/dataStore";
import { withFileLock } from "../src/node/jsonFile";
import { cachedGeocode, seedGeocodes, type GeocodeCache } from "../src/collectors/enrichment/geocodeCache";
import { geocodeAddresses } from "../src/collectors/enrichment/geocodeAddresses";
import type { EnrichedListing, RawListing } from "../src/domain/types";

const OUT = join(DATA_DIR, "listings.json");
const CACHE = join(DATA_DIR, "geocodes.json");
async function optional<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw e; }
}
async function main(): Promise<void> {
  // Proximities are measured against the managed reference catalog.
  const { catalog } = buildReferenceModel(await new JsonReferenceDataRepository(REFERENCE_CATALOG_DIR).loadSnapshot());
  const raw = JSON.parse(await readFile(join(DATA_DIR, "listings_raw.json"), "utf8")) as RawListing[];
  const cache: GeocodeCache = process.argv.includes("--regeocode") ? {} : seedGeocodes(
    await optional<EnrichedListing[]>(OUT, []), await optional<GeocodeCache>(CACHE, {}),
  );
  // HTTP failures are not negative address matches: never cached, asked once more, then left for the next run.
  const report = await geocodeAddresses(raw.map((listing) => listing.address), cache, {
    geocode: geocodeAddress, save: (current) => atomicWriteJson(CACHE, current),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const enriched: EnrichedListing[] = raw.map((listing) => {
    const entry = cachedGeocode(cache, listing.address);
    return entry?.value ? enrichListing(listing, entry.value, entry.value.matched, catalog) : { ...listing, geocoded: false };
  });
  await atomicWriteJson(CACHE, cache);
  await atomicWriteJson(OUT, enriched);
  const unresolved = enriched.filter((l) => !l.geocoded).length;
  console.log(`Enriched ${raw.length}: ${report.queried} addresses queried (${report.recovered} answered on a second request); ${report.failed.length} geocoder failures; ${unresolved} unresolved.`);
  for (const address of report.failed.slice(0, 10)) console.log(`  not geocoded (geocoder error): ${address}`);
  // listings.json is written either way. Exit 2 = complete except for geocoder errors: the refresh
  // publishes the web payload and reports the run partial, so a resume asks for them again.
  if (report.failed.length) {
    console.log(`Stage summary: ${raw.length} enriched; ${report.failed.length} address(es) not geocoded after two requests`);
    process.exitCode = 2;
  }
}

// Protect the cache's long-running read/modify/write cycle from a second
// standalone enrich invocation; atomic cache writes alone cannot prevent lost updates.
await withFileLock(join(DATA_DIR, "geocode-enrichment"), main);
