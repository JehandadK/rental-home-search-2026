/**
 * Resumable, audited refresh of every portal and every derived data artifact.
 *
 *   npm run refresh                    incremental run from saved source state
 *   npm run refresh -- --deep          wider newest-first discovery
 *   npm run refresh -- --resume        continue the latest incomplete run
 *   npm run refresh -- --verbose       stream full collector output
 *   npm run refresh -- --concurrency N cap parallel sources (1 = sequential)
 *   npm run refresh -- --separate-browsers  each collector launches its own browser
 *   npm run refresh -- --availability-limit N  ad pages to load re-checking the top homes (0 = off)
 *
 * The orchestration lives in src/refresh/runRefresh.ts.
 */
import { runRefresh } from "../src/refresh/runRefresh";

process.exitCode = await runRefresh(process.argv.slice(2));
