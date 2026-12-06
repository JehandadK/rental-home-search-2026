/**
 * data/properties/<propertyId>.json: one document per property.
 *
 * The whole directory is one dataset: a transaction holds `data/properties.lock`,
 * reads every document, and rewrites only the files whose content changed
 * (each atomically). Files are never deleted; a merged document stays on disk
 * with `mergedInto` set.
 *
 * A file is one line of packed JSON (see packedJson.ts): the same document,
 * with each key list written once, and each ad key or capture time that
 * repeats often enough to be worth it. Nothing is left out. `npm run data:properties:show -- <propertyId>` prints a document
 * as plain JSON. A file still in the earlier plain layout is read as it is and
 * rewritten packed by the next transaction.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PropertyDocumentStore, PropertyStoreState } from "../../data-layer/properties/contracts";
import { PROPERTY_DOCUMENT_SCHEMA_VERSION, type PropertyDocument } from "../../domain/propertyDocument";
import { withFileLock, writeJsonAtomicallyUnlocked } from "../../node/jsonFile";
import { DATA_DIR } from "./dataStore";
import { isPackedJson, packJson, unpackJson, type PackedJson } from "./packedJson";

export const PROPERTIES_DIR = join(DATA_DIR, "properties");

/** A property file: the packed document, with its id readable without unpacking. */
type PropertyFile = { propertyId: string } & PackedJson;

interface StoredDocument {
  doc: PropertyDocument;
  /** The file exactly as it is on disk. */
  text: string;
}

const toFile = (doc: PropertyDocument): PropertyFile => ({ propertyId: doc.propertyId, ...packJson(doc) });
const fileText = (file: PropertyFile) => `${JSON.stringify(file)}\n`;

const FILE_NAME = /^p_[0-9a-f]+\.json$/;

async function readStoredDocument(dir: string, name: string): Promise<StoredDocument> {
  const text = await readFile(join(dir, name), "utf8");
  const parsed: unknown = JSON.parse(text);
  const packed = isPackedJson(parsed);
  const doc = (packed ? unpackJson(parsed) : parsed) as PropertyDocument;
  const labelled = !packed || (parsed as Partial<PropertyFile>).propertyId === doc?.propertyId;
  if (doc?.schemaVersion !== PROPERTY_DOCUMENT_SCHEMA_VERSION || `${doc.propertyId}.json` !== name || !labelled) {
    throw new Error(`Unsupported property document: ${join(dir, name)}`);
  }
  return { doc, text };
}

/** Files read at once: enough to keep the disk busy, few enough to stay clear of the open-file limit. */
const READ_CONCURRENCY = 64;

/**
 * Every document, keyed in file-name order. Files are read a bounded number at
 * a time (there are ~15,600), but the map is filled in sorted order and a bad
 * file fails the read as the first bad file in that order would, so the result
 * is the same as reading them one by one.
 */
async function readStoredDocuments(dir: string): Promise<Map<string, StoredDocument>> {
  const stored = new Map<string, StoredDocument>();
  if (!existsSync(dir)) return stored;
  const names = (await readdir(dir)).filter((file) => FILE_NAME.test(file)).sort();
  const results: PromiseSettledResult<StoredDocument>[] = new Array(names.length);
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const index = next++;
      results[index] = await readStoredDocument(dir, names[index]).then(
        (value) => ({ status: "fulfilled", value }) as const,
        (reason: unknown) => ({ status: "rejected", reason }) as const,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, names.length) }, worker));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    stored.set(result.value.doc.propertyId, result.value);
  }
  return stored;
}

/** One document by id; undefined when there is no such file. */
export async function readPropertyDocument(propertyId: string, dir = PROPERTIES_DIR): Promise<PropertyDocument | undefined> {
  const name = `${propertyId}.json`;
  if (!FILE_NAME.test(name) || !existsSync(join(dir, name))) return undefined;
  return (await readStoredDocument(dir, name)).doc;
}

export async function readPropertyDocuments(dir = PROPERTIES_DIR): Promise<Map<string, PropertyDocument>> {
  return new Map([...(await readStoredDocuments(dir))].map(([id, { doc }]) => [id, doc]));
}

export class JsonPropertyDocumentStore implements PropertyDocumentStore {
  constructor(private readonly dir = PROPERTIES_DIR) {}

  async transact<T>(update: (state: PropertyStoreState) => T | Promise<T>): Promise<T> {
    return withFileLock(this.dir, async () => {
      const stored = await readStoredDocuments(this.dir);
      const documents = new Map([...stored].map(([id, { doc }]) => [id, doc]));
      const result = await update({ documents });
      await mkdir(this.dir, { recursive: true });
      // Merged-away documents last: if a write fails midway, the survivor
      // already holds their content and the absorbed copy is still live.
      const ordered = [...documents].sort(([, a], [, b]) => Number(Boolean(a.mergedInto)) - Number(Boolean(b.mergedInto)));
      for (const [id, doc] of ordered) {
        if (doc.propertyId !== id || !/^p_[0-9a-f]+$/.test(id)) throw new Error(`Invalid property id: ${id}`);
        const file = toFile(doc);
        if (stored.get(id)?.text !== fileText(file)) await writeJsonAtomicallyUnlocked(join(this.dir, `${id}.json`), file, { compact: true });
      }
      return result;
    });
  }
}
