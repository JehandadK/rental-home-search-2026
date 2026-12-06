/**
 * A ranking worker for tests (ranking.test.ts): the real one, plus requests
 * that stall or crash it on demand. A recommendations body with
 * `"test": "stall"` spins until the thread is terminated, `"crash"` throws an
 * uncaught error, `"exit"` ends the thread, and `"slow:<ms>"` spins that long
 * and then ranks the rest of the body.
 */
import { parentPort } from "node:worker_threads";
import { serveRankings, type ToWorker } from "./rankingWorker";

const spin = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* busy, as a slow ranking is */ }
};

const marker = (message: ToWorker) =>
  message.type === "rank" && message.input.op === "recommendations" ? (message.input.body as { test?: unknown } | null)?.test : undefined;

const port = parentPort;
if (!port) throw new Error("runs as a worker thread");
serveRankings({
  postMessage: (message: unknown) => port.postMessage(message),
  on: ((event: "message", listener: (message: ToWorker) => void) => port.on(event, (message: ToWorker) => {
    // Thrown here, outside the worker's own error handling: an uncaught error, as a real crash is.
    if (marker(message) === "crash") throw new Error("boom in the worker");
    listener(message);
  })) as never,
}, {
  beforeRank(input) {
    const test = input.op === "recommendations" ? (input.body as { test?: unknown } | null)?.test : undefined;
    if (typeof test !== "string") return;
    if (test === "stall") spin(Number.POSITIVE_INFINITY);
    if (test === "exit") process.exit(7);
    if (test.startsWith("slow:")) spin(Number(test.slice(5)));
    delete (input as { body: { test?: unknown } }).body.test;
  },
});
