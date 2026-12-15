import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import config from "../../../vite.config";
import { createDevApi, type DevApi } from "./devServer";

describe("the API in the website's dev server", () => {
  it("stays out of the way when its settings are wrong, so the site still starts", async () => {
    const lines: string[] = [];
    const api = await createDevApi({ dataDir: "/nowhere", env: { API_RATE_LIMIT: "-1" }, log: (line) => lines.push(line) });
    expect(api).toBeNull();
    expect(lines[0]).toMatch(/not mounted: .*API_RATE_LIMIT/);
  });

  it("starts without waiting for the data, which loads in the background", async () => {
    const lines: string[] = [];
    const started = Date.now();
    const api = await createDevApi({ dataDir: "/nowhere", env: {}, log: (line) => lines.push(line) });
    expect(api).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    api!.close();
  });
});

describe("the API behind a server that listens on the network", () => {
  /** A request as the dev server hands it over: the /api prefix stripped, the socket's address as it is. */
  const ask = (api: DevApi, host: string, remoteAddress: string | undefined, headers: Record<string, string> = {}, method = "GET") =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve) => {
      const request = Object.assign(Readable.from([]), { method, url: "/v1", headers: { host, ...headers }, socket: { remoteAddress }, complete: true });
      const response = {
        status: 0, headers: {} as Record<string, unknown>,
        writeHead(status: number, sent: Record<string, unknown>) { this.status = status; this.headers = sent; },
        end(body: Buffer | string) { resolve({ status: this.status, headers: this.headers, body: body.toString() }); },
      };
      api.handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    });

  it("answers this machine only: a phone that can open the site cannot call the API", async () => {
    const api = (await createDevApi({ dataDir: "/nowhere", env: {}, log: () => {} }))!;
    try {
      for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
        expect((await ask(api, "localhost:5173", address)).status, address).toBe(200);
      }
      // Another device on the network: it addresses the machine by its LAN address, from its own.
      expect((await ask(api, "192.168.1.5:5173", "192.168.1.20")).status).toBe(421);
      // The same device naming localhost in Host (a rebinding page, or a hand-made request).
      for (const address of ["192.168.1.20", "::ffff:192.168.1.20", "fe80::1%en0", undefined]) {
        expect((await ask(api, "localhost:5173", address)).status, String(address)).toBe(403);
      }
      // This machine through its own LAN address is not localhost either.
      expect((await ask(api, "192.168.1.5:5173", "192.168.1.5")).status).toBe(421);
    } finally {
      api.close();
    }
  });
});

describe("the website's dev and preview servers", () => {
  it("listen on the network and compress their responses", () => {
    expect(config.server?.host).toBe(true);
    expect(config.preview?.host).toBe(true);
    // Vite's CORS middleware would answer /api before the API does, ignoring API_CORS_ORIGINS.
    expect(config.server?.cors).toBe(false);
    expect(config.preview?.cors).toBe(false);
    const names = (config.plugins ?? []).flat().map((plugin) => (plugin as { name?: string }).name);
    expect(names).toContain("gzip-responses");
    // Before the API, so its handler is the one that answers /api.
    expect(names.indexOf("gzip-responses")).toBeLessThan(names.indexOf("recommendations-api"));
  });
});
