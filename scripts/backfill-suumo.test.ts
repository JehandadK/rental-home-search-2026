import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBackupText } from "../src/storage/json/backups";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RawListing } from "../src/domain/types";
import type { SourceCorrectionJournal, SourceCorrectionRequest } from "../src/data-layer/corrections/contracts";
import { SourceCorrectionService } from "../src/data-layer/corrections/service";
import { backfillSuumoNotes } from "../src/data-layer/corrections/suumoNotes";
import { RevisionConflictError } from "../src/data-layer/errors";
import { JsonSourceStore } from "../src/storage/json/dataStore";
import { JsonListingRepository } from "../src/storage/json/jsonListingRepository";
import { runSuumoBackfill } from "./backfill-suumo";

const sourceAt = "2026-09-24T00:00:00.000Z", appliedAt = "2026-09-25T00:00:00.000Z";
const row = (id = "one", changes: Partial<RawListing> = {}): RawListing => ({ id, source: "suumo", name: id,
  address: `埼玉県草加市${id}`, url: `https://suumo.jp/chintai/${id}/`, rent: 80000, layout: "2LDK", sizeM2: 50,
  builtYear: 2010, stationWalkMin: 5, notes: "築5年・1階・管理費込", ...changes });
const request = (operationId = "operation-1"): SourceCorrectionRequest => ({ schemaVersion: 1, source: "suumo",
  rule: { name: "suumo-notes-backfill", version: "1" }, operationId, actor: "fixture operator", reason: "Recover structured fields from stored notes" });

/** Independent copy of the old script's transformation, including floor parsing. */
function legacyBackfill(listing: RawListing): RawListing {
  const segment = listing.notes?.split("・").find((part) => /階/.test(part) && !/階建/.test(part));
  const floor = listing.building?.floor ?? (segment?.trim() || null);
  const parts = (floor ?? "").normalize("NFKC").replace(/[，、]/g, ",").replace(/[／]/g, "/").replace(/[　]/g, " ").trim().split("/");
  const total = (parts[1] ?? parts[0]).match(/(?:地上)?(\d+)\s*階建/);
  const totalFloors = total ? parseInt(total[1], 10) : null;
  return { ...listing,
    ...(floor ? { building: { ...listing.building, floor, ...(totalFloors ? { totalFloors } : {}) } } : {}),
    ...(listing.notes?.includes("管理費込") && listing.costs?.adminFeeYen === undefined ? { costs: { ...listing.costs, adminFeeYen: null } } : {}),
  };
}

describe("SUUMO notes rule v1", () => {
  it.each([
    row(), row("known", { building: { floor: "4階/8階建", totalFloors: 9 }, costs: { adminFeeYen: 5000 } }),
    row("whole-building", { notes: "築5年・3階建・管理費込" }), row("unknown", { notes: null }),
  ])("matches the legacy rule without mutating $id", (listing) => {
    const original = JSON.stringify(listing);
    expect(backfillSuumoNotes(listing)).toEqual(legacyBackfill(listing));
    expect(JSON.stringify(listing)).toBe(original);
    expect(backfillSuumoNotes(backfillSuumoNotes(listing))).toEqual(backfillSuumoNotes(listing));
  });
});

describe("audited SUUMO source correction", () => {
  let root: string, store: JsonSourceStore, repository: JsonListingRepository, service: SourceCorrectionService;
  let clock: ReturnType<typeof vi.fn<() => Date>>;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "suumo-notes-correction-"));
    store = new JsonSourceStore(join(root, "sources"), join(root, "backups"));
    repository = new JsonListingRepository(store);
    clock = vi.fn(() => new Date(appliedAt)); service = new SourceCorrectionService(repository, clock);
  });
  afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
  async function seed(listings = [row()], completeSnapshot?: boolean) {
    const input = { source: "suumo", scrapedAt: sourceAt, completeSnapshot, listings,
      futureEnvelope: { retained: true },
      provenance: { mode: "captured list", observedTrackingKeys: ["old-key"], observedAtByKey: { "old-key": sourceAt },
        ingestionJournal: { schemaVersion: 1, batches: [] }, detailObservedAtByUrl: { [row().url!]: sourceAt } },
      archivedListings: [{ sourceListingId: "retired", listing: row("retired"), retiredAt: sourceAt, reason: "fixture" }],
    };
    await store.writeSource(input, { expectedRevision: null });
    return (await store.readSource("suumo"))!;
  }

  it.each([false])("commits an atomic field audit while preserving completeness (%s) and all ownership boundaries", async (complete) => {
    const primary = { ...row(), status: "sold" as const, firstSeenAt: sourceAt, soldAt: sourceAt, lastSeenAt: sourceAt, futureRow: "retained" };
    const otherAd = row("one", { url: row("other-ad").url, notes: "築5年・2階・管理費込", rent: 91000 });
    const existing = row("existing", { notes: null, building: { floor: "4階/8階建", totalFloors: 9 }, costs: { adminFeeYen: 5000 } });
    const untouched = row("untouched", { notes: null });
    const previous = await seed([primary, otherAd, existing, untouched], complete);
    const beforeBytes = await readFile(store.sourcePath("suumo"), "utf8");
    await store.writeSource({ source: "yahoo", scrapedAt: sourceAt, listings: [{ ...primary, source: "yahoo" }] }, { expectedRevision: null });
    const otherBytes = await readFile(store.sourcePath("yahoo"), "utf8");
    const userPath = join(root, "user.json"), canonicalPath = join(root, "listings_raw.json");
    await writeFile(userPath, '{"marks":{"one":"favorite"}}'); await writeFile(canonicalPath, JSON.stringify(previous.listings));
    const userBytes = await readFile(userPath, "utf8"), canonicalBytes = await readFile(canonicalPath, "utf8");
    const result = await service.applyCorrection(request());
    expect(result).toMatchObject({ status: "applied", count: 4, withFloor: 3, updated: 3 });
    const saved = (await store.readSource("suumo"))!;
    expect(saved.listings).toEqual(previous.listings.map(legacyBackfill));
    expect(saved.scrapedAt).toBe(sourceAt); expect(saved.completeSnapshot).toBe(complete);
    expect(saved.archivedListings).toEqual(previous.archivedListings);
    expect(saved).toMatchObject({ futureEnvelope: { retained: true } });
    expect(saved.provenance).toMatchObject({ ...previous.provenance, backfilledAt: appliedAt });
    const journal = saved.provenance!.correctionJournal as SourceCorrectionJournal;
    expect(journal).toMatchObject({ schemaVersion: 1, operations: [{ operationId: "operation-1", request: request(), appliedAt,
      basedOnRevision: previous.revision, rows: [
        { sourceListingId: "one", targetUrl: primary.url, evidence: { notes: primary.notes, priorFloor: null }, changes: [
          { field: "building.floor", after: "1階" }, { field: "costs.adminFeeYen", after: null },
        ] },
        { sourceListingId: "one", targetUrl: otherAd.url, changes: [{ field: "building.floor", after: "2階" }, { field: "costs.adminFeeYen", after: null }] },
        { sourceListingId: "existing", changes: [{ field: "building.totalFloors", before: 9, after: 8 }] },
      ],
    }] });
    expect(journal.operations[0].rows[0].changes[1]).not.toHaveProperty("before");
    const backups = await readdir(store.backupDir);
    expect(backups).toHaveLength(1);
    expect(await readBackupText(join(store.backupDir, backups[0]))).toBe(beforeBytes);
    expect(await readFile(store.sourcePath("yahoo"), "utf8")).toBe(otherBytes);
    expect(await readFile(userPath, "utf8")).toBe(userBytes); expect(await readFile(canonicalPath, "utf8")).toBe(canonicalBytes);
  });

  it("makes repeated CLI invocations true no-ops with stable revision, time and backups", async () => {
    await seed();
    const log = vi.fn(); const submit = vi.spyOn(service, "applyCorrection");
    const first = await runSuumoBackfill(service, log);
    expect(submit.mock.calls[0][0]).toMatchObject({ actor: "scripts/backfill-suumo.ts", rule: { name: "suumo-notes-backfill", version: "1" }, reason: expect.any(String), operationId: expect.any(String) });
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      "Backfilled 1 suumo listings: 1 now carry a structured floor.", "Admin fee stays unknown until the next `npm run scrape`.", "\nNext: npm run data:build && npm run enrich",
    ]);
    const bytes = await readFile(store.sourcePath("suumo"), "utf8"), backups = await readdir(store.backupDir);
    clock.mockReturnValue(new Date("2026-10-01T00:00:00.000Z"));
    expect(await runSuumoBackfill(service, vi.fn())).toMatchObject({ status: "unchanged", updated: 0, revision: first.revision });
    expect(submit.mock.calls[1][0].operationId).not.toBe(submit.mock.calls[0][0].operationId);
    expect(clock).toHaveBeenCalledTimes(1);
    expect(await readFile(store.sourcePath("suumo"), "utf8")).toBe(bytes); expect(await readdir(store.backupDir)).toEqual(backups);
  });

  it("does not write audit records for missing sources or unchanged/empty datasets", async () => {
    const ingest = vi.spyOn(repository, "ingest"), log = vi.fn();
    expect(await runSuumoBackfill(service, log)).toMatchObject({ status: "missing", revision: null });
    expect(log).toHaveBeenCalledWith("No suumo source file — run `npm run scrape` first.");
    await seed([]);
    const bytes = await readFile(store.sourcePath("suumo"), "utf8");
    expect(await service.applyCorrection(request())).toMatchObject({ status: "unchanged", count: 0 });
    expect(ingest).not.toHaveBeenCalled(); expect(clock).not.toHaveBeenCalled();
    expect(await readFile(store.sourcePath("suumo"), "utf8")).toBe(bytes);
    await expect(readdir(store.backupDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a stale write without retrying and preserves concurrent price updates on explicit retry", async () => {
    await seed(); const actualIngest = repository.ingest.bind(repository);
    const ingest = vi.spyOn(repository, "ingest").mockImplementationOnce(async (batch) => {
      const previous = (await store.readSource("suumo"))!;
      await store.writeSource({ ...previous, listings: previous.listings.map((listing) => ({ ...listing, rent: 99000 })) }, { expectedRevision: previous.revision! });
      return actualIngest(batch);
    });
    await expect(service.applyCorrection(request())).rejects.toBeInstanceOf(RevisionConflictError);
    expect(ingest).toHaveBeenCalledTimes(1);
    expect((await store.readSource("suumo"))!.provenance).not.toHaveProperty("correctionJournal");
    expect(await service.applyCorrection(request())).toMatchObject({ status: "applied" });
    expect((await store.readSource("suumo"))!.listings[0]).toMatchObject({ rent: 99000, building: { floor: "1階" } });
  });
});
