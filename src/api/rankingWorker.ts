/**
 * The ranking worker's side of the conversation with ranking.ts. It holds one
 * snapshot, built from the main thread's shared file bytes, and runs one
 * ranking at a time with the same `runRanking` the in-process path uses (so
 * the ranking cache in rankHomes.ts lives here, per snapshot, and dies with
 * the worker when a ranking overruns and the worker is stopped).
 *
 * The entry module is rankingWorker.entry.ts; this file has no side effects,
 * so a test entry can wrap it.
 */
import type { MessagePort } from "node:worker_threads";
import { ApiError, runRanking, type RankingInput } from "./service";
import { snapshotFromFiles, type Snapshot, type SnapshotFiles } from "./snapshot";

/** Main thread → worker. */
export type ToWorker =
  | { type: "load"; dataRevision: string; loadedAt: string; files: SnapshotFiles; /** Run one ranking before answering. */ warm: boolean }
  | { type: "rank"; id: number; dataRevision: string; input: RankingInput; now: string };

/** An error as it crosses the thread boundary: an ApiError keeps its status and fields. */
export type WireError =
  | { kind: "api"; status: number; title: string; message: string; errors?: ApiError["errors"]; headers: Record<string, string> }
  | { kind: "error"; message: string; stack?: string };

/** Worker → main thread. */
export type FromWorker =
  | { type: "ready" }
  | { type: "loaded"; dataRevision: string }
  | { type: "loadFailed"; dataRevision: string; error: string }
  | { type: "result"; id: number; ok: true; body: object }
  | { type: "result"; id: number; ok: false; error: WireError };

export const toWire = (error: unknown): WireError => error instanceof ApiError
  ? { kind: "api", status: error.status, title: error.title, message: error.message, errors: error.errors, headers: error.headers }
  : { kind: "error", message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined };

export const fromWire = (wire: WireError): Error => {
  if (wire.kind === "api") return new ApiError(wire.status, wire.title, wire.message, wire.errors, wire.headers);
  const error = new Error(`in the ranking worker: ${wire.message}`);
  if (wire.stack) error.stack = `Error: in the ranking worker: ${wire.stack}`;
  return error;
};

export interface WorkerHooks {
  /** Runs before each ranking; tests use it to stall or crash the worker. */
  beforeRank?(input: RankingInput): void;
}

/** Port is the worker's parentPort (typed as a MessagePort, which it is). */
export function serveRankings(port: Pick<MessagePort, "on" | "postMessage">, hooks: WorkerHooks = {}): void {
  let snapshot: Snapshot | null = null;
  const post = (message: FromWorker) => port.postMessage(message);

  port.on("message", (message: ToWorker) => {
    if (message.type === "load") {
      // Drop the old snapshot first: the worker holds at most one copy of the data (the main thread has the last good one).
      snapshot = null;
      try {
        const next = snapshotFromFiles(message.files.listings, message.files.reference, new Date(message.loadedAt));
        if (next.dataRevision !== message.dataRevision) throw new Error(`the files give ${next.dataRevision}, not ${message.dataRevision}`);
        // A new thread's first ranking runs cold (~400 ms against ~280 ms warm). Pay that here, before any
        // request is timed: otherwise, with a deadline near the warm cost, each restarted worker would overrun on
        // its first request and be restarted again.
        if (message.warm) {
          try {
            runRanking(next, { op: "recommendations", body: {} }, new Date(message.loadedAt));
          } catch {
            // Only warming; a real request reports its own failure.
          }
        }
        snapshot = next;
        post({ type: "loaded", dataRevision: next.dataRevision });
      } catch (error) {
        post({ type: "loadFailed", dataRevision: message.dataRevision, error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    try {
      if (!snapshot || snapshot.dataRevision !== message.dataRevision) {
        throw new Error(`asked to rank ${message.dataRevision}, holding ${snapshot?.dataRevision ?? "nothing"}`);
      }
      hooks.beforeRank?.(message.input);
      post({ type: "result", id: message.id, ok: true, body: runRanking(snapshot, message.input, new Date(message.now)) });
    } catch (error) {
      post({ type: "result", id: message.id, ok: false, error: toWire(error) });
    }
  });
  post({ type: "ready" });
}
