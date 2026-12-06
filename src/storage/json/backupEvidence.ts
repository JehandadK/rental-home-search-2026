/** The backups of a directory as property evidence, oldest first, for `data:properties:backfill`. */
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PropertyEvidence } from "../../data-layer/properties/contracts";
import type { RawListing } from "../../domain/types";
import { parseAvailabilityFile } from "./availabilityStore";
import { parseBackupName, readBackupText } from "./backups";
import type { SourceFile } from "./dataStore";
import { availabilityEvidence, sourceFileEvidence } from "./propertyEvidence";

export interface BackupEvidenceSnapshot {
  /** When the copy was taken: the file's content was current until then. */
  at: string;
  label: string;
  load: () => Promise<Omit<PropertyEvidence, "recordedAt" | "via">>;
}

/** Every backup in `dir`, per-commit `.json` and per-run `.json.gz` alike; nothing is read until `load`. */
export async function backupEvidenceSnapshots(dir: string): Promise<BackupEvidenceSnapshot[]> {
  const names = existsSync(dir) ? (await readdir(dir)).filter((name) => parseBackupName(name)).sort() : [];
  return names.map((name) => {
    const { file, at } = parseBackupName(name)!;
    return {
      at,
      label: `backup:${name}`,
      load: async () => {
        const content = JSON.parse(await readBackupText(join(dir, name))) as unknown;
        if (file === "listings_raw") return { canonical: { builtAt: at, rows: content as RawListing[], groupingAuthoritative: false } };
        if (file === "availability") return { availability: availabilityEvidence(parseAvailabilityFile(JSON.stringify(content))) };
        const source = content as SourceFile;
        return source?.listings ? { sources: [sourceFileEvidence(source)] } : {};
      },
    };
  });
}
