/**
 * Print one property document as plain JSON. The files in data/properties/
 * are packed (src/storage/json/packedJson.ts), so this is how to read one.
 *
 *   npm run data:properties:show -- p_1e41978b4cfcfca4
 */
import { readPropertyDocument } from "../src/storage/json/propertyDocumentStore";

const propertyId = process.argv[2] ?? "";

readPropertyDocument(propertyId)
  .then((doc) => {
    if (!doc) throw new Error(propertyId ? `No property document ${propertyId}` : "Usage: npm run data:properties:show -- <propertyId>");
    console.log(JSON.stringify(doc, null, 2));
  })
  .catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
