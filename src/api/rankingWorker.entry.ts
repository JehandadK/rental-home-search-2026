/** The ranking worker thread's entry module (see ranking.ts, which starts it). */
import { parentPort } from "node:worker_threads";
import { serveRankings } from "./rankingWorker";

if (!parentPort) throw new Error("rankingWorker.entry.ts runs as a worker thread (ranking.ts starts it)");
serveRankings(parentPort);
