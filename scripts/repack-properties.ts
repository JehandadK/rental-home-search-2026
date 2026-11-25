/**
 * Rewrite every property document (data/properties/) in the packed layout and
 * check that nothing was lost.
 *
 *   npm run data:properties:repack
 *
 * Under the store's lock, every document is packed and unpacked in memory
 * first; a single one that does not come back as the same JSON stops the run
 * before any file is written. After writing, every file is read again and
 * compared the same way.
 * Changes no document's content, and re-running writes nothing. An ordinary
 * sync packs the files it finds in the earlier layout as it goes; this does
 * the whole directory at once, so the change of layout can be a commit of its own.
 */
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { packJson, unpackJson } from "../src/storage/json/packedJson";
import { JsonPropertyDocumentStore, PROPERTIES_DIR, readPropertyDocuments } from "../src/storage/json/propertyDocumentStore";

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function directoryBytes(dir: string): Promise<number> {
  let bytes = 0;
  for (const name of await readdir(dir)) bytes += (await stat(join(dir, name))).size;
  return bytes;
}

async function main() {
  const before = new Map<string, string>();
  let bytesBefore = 0;
  // The store writes only after this returns, so throwing here leaves every file as it was.
  await new JsonPropertyDocumentStore().transact(async ({ documents }) => {
    for (const [id, doc] of documents) {
      const print = fingerprint(doc);
      if (fingerprint(unpackJson(JSON.parse(JSON.stringify(packJson(doc))))) !== print) {
        throw new Error(`${id} does not survive packing; nothing was written`);
      }
      before.set(id, print);
    }
    bytesBefore = await directoryBytes(PROPERTIES_DIR);
  });

  const after = await readPropertyDocuments();
  const changed = [...before].filter(([id, print]) => !after.has(id) || fingerprint(after.get(id)) !== print).map(([id]) => id);
  if (after.size !== before.size || changed.length > 0) {
    throw new Error(`${changed.length} of ${before.size} documents read back differently (${after.size} on disk): ${changed.slice(0, 5).join(", ")}`);
  }
  console.log(`${after.size} property documents read back identical; ${megabytes(bytesBefore)} -> ${megabytes(await directoryBytes(PROPERTIES_DIR))}\n  ${PROPERTIES_DIR}`);
}

main().catch((error) => { console.error(error); process.exit(1); });
