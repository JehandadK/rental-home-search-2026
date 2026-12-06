/**
 * MCP over HTTP (the Streamable HTTP transport) at POST /v1/mcp, for clients
 * that connect to a URL instead of starting a process.
 *
 * Stateless: every request gets its own MCP server and transport over the
 * shared, already-loaded data, and answers with JSON (no SSE stream, no
 * sessions). Each request is independent, as REST requests are. The HTTP
 * server's guards (localhost only, rate limit, body cap) apply before this runs.
 *
 * One JSON-RPC message per request: batches (dropped from MCP in 2025-06-18)
 * would multiply the work a rate-limited request can ask for, and a batch
 * holding a request and its own cancel never answers.
 *
 * Two limits answer 504 (JSON-RPC -32001). A tool whose ranking the ranking
 * worker stopped at its deadline (API_RANK_TIMEOUT_MS; see ranking.ts) is
 * answered at once, as the REST API answers it. And a request the transport
 * has not answered within MCP_REQUEST_TIMEOUT_MS is answered regardless; with
 * rankings in the worker the main thread is free, so that timer fires on
 * time. With API_RANK_WORKER=0 rankings run in-process: neither limit can
 * then stop one, and the second fires only after it returns.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ApiService } from "../service";
import { createMcpServer } from "./server";

export interface McpHttpRequest {
  /** Path and query as received, e.g. "/v1/mcp". */
  url: string;
  headers: Readonly<Record<string, string | undefined>>;
  /** The JSON-RPC message (or batch), already parsed. */
  body: unknown;
}

export interface McpHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** How long to wait for the transport's answer, whatever it is doing. */
export const MCP_REQUEST_TIMEOUT_MS = 10_000;

const jsonRpcError = (status: number, code: number, message: string): McpHttpResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }),
});

/** `work`'s result, or `fallback()` after `ms`; the timer never outlives the race. */
export async function withTimeout<T>(work: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback()), ms); });
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export async function handleMcpHttp(
  service: ApiService,
  request: McpHttpRequest,
  options: { log?: (line: string) => void; timeoutMs?: number } = {},
): Promise<McpHttpResponse> {
  if (Array.isArray(request.body)) {
    return jsonRpcError(400, -32600, "JSON-RPC batches are not supported; send one message per request");
  }
  let stopped!: () => void;
  const deadline = new Promise<McpHttpResponse>((resolve) => {
    stopped = () => resolve(jsonRpcError(504, -32001, "Request timed out: the ranking ran past its deadline and was stopped"));
  });
  const server = createMcpServer(service, { ...options, onDeadline: () => stopped() });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) if (value !== undefined) headers.set(name, value);
    const answered = (async (): Promise<McpHttpResponse> => {
      const response = await transport.handleRequest(
        new Request(new URL(request.url, "http://localhost"), { method: "POST", headers, body: JSON.stringify(request.body) }),
        { parsedBody: request.body },
      );
      const out: Record<string, string> = {};
      response.headers.forEach((value, name) => { out[name] = value; });
      return { status: response.status, headers: out, body: await response.text() };
    })();
    return await withTimeout(Promise.race([answered, deadline]), options.timeoutMs ?? MCP_REQUEST_TIMEOUT_MS, () => jsonRpcError(504, -32001, "Request timed out"));
  } finally {
    await server.close().catch(() => {});
  }
}
