/** The handler on a real socket: what only node:http can get wrong (bodies in chunks, who is connecting). */
import { request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRecommendationContext } from "../../domain/recommend/rankHomes";
import { loadCurrentReferenceModel } from "../../storage/json/currentReference.contract";
import { createApiService } from "../service";
import { staticSnapshotSource } from "../snapshot";
import { createApiServer, DEFAULT_MAX_BODY_BYTES } from "./server";

let server: Server;
let port: number;
beforeAll(async () => {
  const { catalog } = await loadCurrentReferenceModel();
  const snapshot = { context: createRecommendationContext([], catalog), dataRevision: "test.0001", loadedAt: "2026-10-12T00:00:00.000Z" };
  server = createApiServer({ service: createApiService(staticSnapshotSource(snapshot)), docs: new Map(), rateLimitPerMinute: 0, unreadBodyGraceMs: 200 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));

interface Answer { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** POST `chunks` with no Content-Length (so node sends them chunked), one write per chunk. */
function postChunked(path: string, chunks: readonly Buffer[], headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "Content-Type": "application/json", ...headers } }, (response) => {
      const parts: Buffer[] = [];
      response.on("data", (part: Buffer) => parts.push(part));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(parts).toString() }));
      response.on("error", reject);
    });
    request.on("error", reject);
    let i = 0;
    const next = () => {
      if (i === chunks.length) return void request.end();
      // The server may stop reading once it has answered; a write after that is not this test's failure.
      request.write(chunks[i++], () => setImmediate(next));
    };
    next();
  });
}

describe("bodies on a real socket", () => {
  it("answers 413, not a reset connection, to an over-limit body sent in chunks without Content-Length", async () => {
    const chunk = Buffer.alloc(16 * 1024, 0x20);
    const chunks = Array.from({ length: Math.ceil((4 * DEFAULT_MAX_BODY_BYTES) / chunk.length) }, () => chunk);
    const answer = await postChunked("/v1/recommendations", chunks);
    expect(answer.status).toBe(413);
    expect(JSON.parse(answer.body)).toMatchObject({ status: 413, title: "Body too large" });
  });

  it("closes the connection on a client that keeps sending after the 413", async () => {
    const socket = connect(port, "127.0.0.1");
    const received: Buffer[] = [];
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    socket.on("data", (part: Buffer) => received.push(part)).on("error", () => {});
    socket.write("POST /v1/recommendations HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n");
    const chunk = `4000\r\n${" ".repeat(0x4000)}\r\n`;
    const sender = setInterval(() => { if (!socket.destroyed) socket.write(chunk); }, 5);
    const started = Date.now();
    await closed;
    clearInterval(sender);
    expect(Buffer.concat(received).toString()).toMatch(/^HTTP\/1\.1 413 /);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("answers 413 from Content-Length alone, before reading the body", async () => {
    const answer = await new Promise<Answer>((resolve, reject) => {
      const request = httpRequest({
        host: "127.0.0.1", port, path: "/v1/recommendations", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": String(10 * DEFAULT_MAX_BODY_BYTES) },
      }, (response) => {
        response.resume();
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: "" }));
      });
      request.on("error", reject);
      request.write("{");
    });
    expect(answer.status).toBe(413);
  });

  it("still reads a body under the limit that arrives in chunks", async () => {
    const body = Buffer.from(JSON.stringify({ page: { limit: 1 } }));
    const answer = await postChunked("/v1/recommendations", [body.subarray(0, 5), body.subarray(5)]);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).counts).toMatchObject({ listings: 0, ranked: 0 });
  });

  it("serves several requests on one connection after a small body", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await postChunked("/v1/recommendations", [Buffer.from("{}")])).status);
    expect(statuses).toEqual([200, 200, 200]);
  });
});
