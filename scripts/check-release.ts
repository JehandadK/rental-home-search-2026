/**
 * Check the static site `npm run build` wrote to dist/ before it is uploaded:
 *
 *   index.html          the page; every URL in it is relative
 *   assets/             the app bundle (hashed .js/.css), with no theme in it
 *   themes/default.css  the theme, linked from index.html, never bundled
 *   data/               listings.json, reference.json and ur-rooms.json, loadable by the app
 *
 * Anything else in dist/ (source maps, stray files) fails the check, so the
 * upload is exactly the app, its theme, and its data. No server is needed:
 * any static host can serve the directory, from its root or a sub-path.
 *
 * It also holds each part to a size budget (a phone downloads all of it), and
 * refuses a listings file built beside another reference catalog than the one
 * shipped with it, when the listings say which they were built beside.
 *
 *   npm run check:release [dir]   (default: dist)
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { pairMismatch } from "../src/api/snapshot";
import { createHttpWebDataClient, LISTINGS_ASSET, REFERENCE_ASSET } from "../src/web/data/httpClient";
import { parseUrRoomsPayload, UR_ROOMS_ASSET } from "../src/web/data/urRoomsClient";

export const THEME_FILE = "themes/default.css";
const ALLOWED: readonly ((file: string) => boolean)[] = [
  (file) => file === "index.html",
  (file) => /^assets\/[\w-]+\.(js|css)$/.test(file),
  (file) => /^themes\/[\w-]+\.css$/.test(file),
  (file) => file === `data/${LISTINGS_ASSET}` || file === `data/${REFERENCE_ASSET}` || file === `data/${UR_ROOMS_ASSET}`,
];

const MB = 1024 * 1024;

/**
 * The most each part of the release may weigh, uncompressed (hosts gzip the
 * JSON to about a fifth). Each is roughly one and a half to three times its
 * size on 2026-12-06, in brackets: room to grow, and a failure when something
 * doubles (a field published by mistake, a dependency bundled whole).
 */
export const SIZE_BUDGETS: readonly { part: string; matches: (file: string) => boolean; maxBytes: number }[] = [
  { part: "the app's JavaScript (assets/*.js)", matches: (file) => /^assets\/.*\.js$/.test(file), maxBytes: 1 * MB }, // [0.46 MB]
  { part: "the app's CSS (assets/*.css)", matches: (file) => /^assets\/.*\.css$/.test(file), maxBytes: 0.2 * MB }, // [0.06 MB]
  { part: "the themes (themes/*.css)", matches: (file) => file.startsWith("themes/"), maxBytes: 0.1 * MB }, // [0.005 MB]
  { part: `data/${LISTINGS_ASSET}`, matches: (file) => file === `data/${LISTINGS_ASSET}`, maxBytes: 30 * MB }, // [17 MB]
  { part: `data/${REFERENCE_ASSET}`, matches: (file) => file === `data/${REFERENCE_ASSET}`, maxBytes: 10 * MB }, // [5.9 MB]
  { part: `data/${UR_ROOMS_ASSET}`, matches: (file) => file === `data/${UR_ROOMS_ASSET}`, maxBytes: 3 * MB }, // [0.9 MB]
];

const megabytes = (bytes: number) => `${(bytes / MB).toFixed(bytes < MB ? 2 : 1)} MB`;

/** Problems with the release in `dir`; empty when it is ready to upload. */
export async function checkRelease(dir: string): Promise<string[]> {
  const problems: string[] = [];
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => null);
  if (!entries) return [`${dir} does not exist; run npm run build first`];
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
  for (const file of files) if (!ALLOWED.some((allowed) => allowed(file))) problems.push(`${file} does not belong in the release`);
  if (!files.includes("index.html")) return [...problems, "index.html is missing"];

  const sizes = new Map(await Promise.all(files.map(async (file) => [file, (await stat(join(dir, file))).size] as const)));
  for (const { part, matches, maxBytes } of SIZE_BUDGETS) {
    const bytes = files.filter(matches).reduce((sum, file) => sum + sizes.get(file)!, 0);
    if (bytes > maxBytes) problems.push(`${part} is ${megabytes(bytes)}, over its ${megabytes(maxBytes)} budget`);
  }

  const html = await readFile(join(dir, "index.html"), "utf8");
  const urls = [...html.matchAll(/\b(?:src|href)="([^"]*)"/g)].map((match) => match[1]);
  for (const url of urls) {
    if (/^(?:[a-z]+:|\/)/i.test(url)) problems.push(`index.html: ${url} is not a relative URL, so the site breaks under a sub-path`);
    else if (!files.includes(url.replace(/^\.\//, ""))) problems.push(`index.html: ${url} is not in the release`);
  }
  if (!urls.some((url) => url.replace(/^\.\//, "") === THEME_FILE)) problems.push(`index.html does not link ${THEME_FILE}`);

  for (const file of files.filter((name) => name.startsWith("assets/"))) {
    const text = await readFile(join(dir, file), "utf8");
    if (file.endsWith(".css") && /--rs-[\w-]+\s*:/.test(text)) problems.push(`${file} defines theme properties; they belong in ${THEME_FILE}`);
    if (/url\(\s*['"]?\/(?!\/)|["'`]\/(?:assets|data|themes)\//.test(text)) problems.push(`${file} refers to a root-relative URL, so the site breaks under a sub-path`);
  }

  const client = createHttpWebDataClient({
    baseUrl: "",
    fetch: (async (asset: string) => {
      try {
        return new Response(await readFile(join(dir, "data", asset)));
      } catch {
        return new Response(null, { status: 404 });
      }
    }) as typeof fetch,
  });
  await client.queryListings().then(
    ({ data }) => { if (!data.listings.length) problems.push(`data/${LISTINGS_ASSET} has no listings`); },
    (error: Error) => problems.push(`data/${LISTINGS_ASSET}: ${error.message}`),
  );
  const reference = await client.loadReferenceSnapshot().catch((error: Error) => void problems.push(`data/${REFERENCE_ASSET}: ${error.message}`));
  // The two files are written one after the other; a build interrupted between them, or a copy
  // of only one, would ship listings beside the wrong catalog. Detectable when the listings say.
  if (reference) {
    const mismatch = await readFile(join(dir, "data", LISTINGS_ASSET), "utf8")
      .then((text) => pairMismatch(JSON.parse(text), reference.data.revision), () => null);
    if (mismatch) problems.push(mismatch.replace(LISTINGS_ASSET, `data/${LISTINGS_ASSET}`).replace(REFERENCE_ASSET, `data/${REFERENCE_ASSET}`));
  }
  // Optional: the UR rooms page says so when it is missing. When present it must parse.
  if (files.includes(`data/${UR_ROOMS_ASSET}`)) {
    await readFile(join(dir, "data", UR_ROOMS_ASSET), "utf8")
      .then((text) => parseUrRoomsPayload(JSON.parse(text)))
      .catch((error: Error) => problems.push(`data/${UR_ROOMS_ASSET}: ${error.message}`));
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = resolve(process.argv[2] ?? "dist");
  const problems = await checkRelease(dir);
  if (problems.length) {
    console.error(`${dir} is not ready to upload:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`${dir} is ready to upload: the app, ${THEME_FILE}, and its data, all with relative URLs.`);
}
