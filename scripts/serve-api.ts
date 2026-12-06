/**
 * Serves the recommendations API over the published data.
 *
 *   npm run api                         http://127.0.0.1:8787/v1 (docs at /v1/docs)
 *   npm run api -- --port 9000 --data public/data
 *
 * Env: API_HOST (loopback only), API_PORT, API_DATA, API_CORS_ORIGINS
 * (comma-separated, or *), API_RATE_LIMIT (per minute), API_RANK_TIMEOUT_MS
 * (the ranking deadline, default 5000), API_RANK_WORKER (0 ranks in-process,
 * with no deadline).
 */
import { parseApiConfig } from "../src/api/config";
import { loadDocsAssets } from "../src/api/http/docs";
import { BASE, createApiServer } from "../src/api/http/server";
import { createApiService } from "../src/api/service";
import { rankerFor } from "../src/api/ranking";
import { publishedSnapshotSource } from "../src/api/snapshot";
import { WEB_PUBLISH_DIR } from "../src/node/dataPaths";

const parsed = parseApiConfig(process.argv.slice(2), process.env, WEB_PUBLISH_DIR);
if (!parsed.ok) {
  console.error(parsed.error);
  process.exit(1);
}
const { config } = parsed;
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

const ranker = rankerFor(config, log);
const source = publishedSnapshotSource({ from: config.dataDir, log, onSnapshot: (snapshot) => ranker.prepare?.(snapshot) });
const server = createApiServer({
  service: createApiService(source, { ranker }),
  docs: await loadDocsAssets(),
  corsOrigins: config.corsOrigins,
  rateLimitPerMinute: config.rateLimitPerMinute,
  log,
});

server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(`Cannot listen on ${config.host}:${config.port}: ${error.code === "EADDRINUSE" ? "the port is in use (try --port)" : error.message}`);
  source.close();
  void ranker.close?.();
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  log(`recommendations API on http://${host}:${port}${BASE} (docs: ${BASE}/docs) — loading data from ${config.dataDir}; ` +
    (ranker.mode() === "worker" ? `rankings in a worker, stopped after ${config.rankTimeoutMs} ms` : "rankings in-process, no deadline"));
});

const stop = () => {
  source.close();
  void ranker.close?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
