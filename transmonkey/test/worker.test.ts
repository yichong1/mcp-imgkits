import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { jsonResponse, testEnv } from "./helpers";

const executionCtx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

const VALID_KEY = "Bearer sk_live_test_0123456789abcdef";
const GATEWAY_SECRET = testEnv.GATEWAY_SHARED_SECRET!;
const GATEWAY_HEADERS = {
  authorization: VALID_KEY,
  "x-access-channel": "mcp-gateway",
  "x-gateway-shared-secret": GATEWAY_SECRET,
};

const INITIALIZE_PARAMS = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "vitest", version: "1" },
};

const DETECT_PARAMS = {
  name: "detect_language",
  arguments: { text: "This is a test of the English language detector." },
};

const DOC_CALL_PARAMS = {
  name: "translate_document",
  arguments: { doc_url: "https://cdn.example.net/public.pdf", to: "zh", wait_seconds: 0 },
};

function rpcRequest(
  method: string,
  headers: Record<string, string> = {},
  params: unknown = {},
  id: number | null = 1,
): Request {
  return new Request("https://example.workers.dev/mcp", {
    method: "POST",
    headers: {
      host: "example.workers.dev",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

function initializeRequest(headers: Record<string, string> = {}): Request {
  return rpcRequest("initialize", headers, INITIALIZE_PARAMS);
}

function toolCallRequest(headers: Record<string, string> = {}, params: unknown = DETECT_PARAMS): Request {
  return rpcRequest("tools/call", headers, params, 2);
}

function batchRequest(headers: Record<string, string> = {}): Request {
  return new Request("https://example.workers.dev/mcp", {
    method: "POST",
    headers: {
      host: "example.workers.dev",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...headers,
    },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: DETECT_PARAMS },
    ]),
  });
}

describe("Worker entry", () => {
  it("serves an unauthenticated health endpoint without secrets", async () => {
    const response = await worker.fetch(
      new Request("https://mcp-transmonkey.example.workers.dev/health"),
      testEnv,
      executionCtx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.service).toBe("mcp-transmonkey");
    expect(body.mcp_endpoint).toBe("/mcp");
    expect(body.upstream_configured).toBe(true);
    expect(body.billing).toBe("gateway-only");
    expect(body.direct_mcp_allowed).toBe(false);
    expect(String(body.auth_note)).toContain("X-Gateway-Shared-Secret");
    expect(body.charge_base_url).toBeUndefined();
    expect((body.gateway as Record<string, unknown>).required_channel).toBe("mcp-gateway");
    expect((body.gateway as Record<string, unknown>).shared_secret_configured).toBe(true);
    expect(JSON.stringify(body)).not.toContain("test-upstream-token");
    expect(JSON.stringify(body)).not.toContain(GATEWAY_SECRET);
  });

  it("rejects an empty /mcp POST and empty JSON-RPC batch without gateway auth", async () => {
    const empty = await worker.fetch(
      new Request("https://example.workers.dev/mcp", { method: "POST" }),
      testEnv,
      executionCtx,
    );
    expect(empty.status).toBe(401);
    expect(empty.headers.get("www-authenticate")).toContain("Bearer");

    const emptyBatch = await worker.fetch(
      new Request("https://example.workers.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[]",
      }),
      testEnv,
      executionCtx,
    );
    expect(emptyBatch.status).toBe(401);
  });

  it("serves initialize, tools/list, and ping without auth", async () => {
    const init = await worker.fetch(initializeRequest(), testEnv, executionCtx);
    expect(init.status).toBe(200);

    const list = await worker.fetch(rpcRequest("tools/list"), testEnv, executionCtx);
    expect(list.status).toBe(200);

    const ping = await worker.fetch(rpcRequest("ping"), testEnv, executionCtx);
    expect(ping.status).toBe(200);
  });

  it("rejects forged Bearer sk_live_forged123 direct call with 401 and never touches upstream fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await worker.fetch(
      toolCallRequest({ authorization: "Bearer sk_live_forged123" }, DOC_CALL_PARAMS),
      testEnv,
      executionCtx,
    );
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects forged Bearer sk_live_forged123 even when ALLOW_DIRECT_MCP=1 and X-Access-Channel is spoofed", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const env = { ...testEnv, ALLOW_DIRECT_MCP: "1" };
    const response = await worker.fetch(
      toolCallRequest(
        {
          authorization: "Bearer sk_live_forged123",
          "x-access-channel": "mcp-gateway",
        },
        DOC_CALL_PARAMS,
      ),
      env,
      executionCtx,
    );
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed with 403 when GATEWAY_SHARED_SECRET is not configured, even with ALLOW_DIRECT_MCP=1", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const env = { ...testEnv, GATEWAY_SHARED_SECRET: undefined, ALLOW_DIRECT_MCP: "1" };
    const response = await worker.fetch(
      toolCallRequest(
        {
          authorization: "Bearer sk_live_forged123",
          "x-access-channel": "mcp-gateway",
        },
        DOC_CALL_PARAMS,
      ),
      env,
      executionCtx,
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects wrong X-Gateway-Shared-Secret (401), missing X-Access-Channel (403), and missing Bearer (401)", async () => {
    const wrongSecret = await worker.fetch(
      toolCallRequest({
        authorization: VALID_KEY,
        "x-access-channel": "mcp-gateway",
        "x-gateway-shared-secret": "wrong-secret",
      }),
      testEnv,
      executionCtx,
    );
    expect(wrongSecret.status).toBe(401);

    const missingChannel = await worker.fetch(
      toolCallRequest({
        authorization: VALID_KEY,
        "x-gateway-shared-secret": GATEWAY_SECRET,
      }),
      testEnv,
      executionCtx,
    );
    expect(missingChannel.status).toBe(403);

    const missingBearer = await worker.fetch(
      toolCallRequest({
        "x-access-channel": "mcp-gateway",
        "x-gateway-shared-secret": GATEWAY_SECRET,
      }),
      testEnv,
      executionCtx,
    );
    expect(missingBearer.status).toBe(401);
  });

  it("accepts legitimate gateway requests carrying valid GATEWAY_SHARED_SECRET", async () => {
    const response = await worker.fetch(toolCallRequest(GATEWAY_HEADERS), testEnv, executionCtx);
    expect(response.status).toBe(200);
  });

  it("allows legitimate gateway translate_document call for a public PDF URL and blocks SSRF URLs at edge", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/cost")) return jsonResponse({ code: 0, data: { taskId: "t1", price: 1 } });
      if (url.includes("/create")) return jsonResponse({ code: 0, data: { jobId: "j1" } });
      if (url.includes("/status")) {
        return jsonResponse({
          code: 0,
          data: { status: 10, status_str: "done", resultUrl: "https://cdn.example.net/out.pdf" },
        });
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const ssrfResponse = await worker.fetch(
      toolCallRequest(GATEWAY_HEADERS, {
        name: "translate_document",
        arguments: { doc_url: "http://127.0.0.1.nip.io/a.pdf", to: "zh", wait_seconds: 0 },
      }),
      testEnv,
      executionCtx,
    );
    expect(ssrfResponse.status).toBe(200);
    const ssrfText = await ssrfResponse.text();
    expect(ssrfText).toContain('"isError":true');
    expect(fetchMock).not.toHaveBeenCalled();

    const response = await worker.fetch(
      toolCallRequest(GATEWAY_HEADERS, DOC_CALL_PARAMS),
      testEnv,
      executionCtx,
    );
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).not.toContain('"isError":true');
    expect(bodyText).toContain("https://cdn.example.net/out.pdf");
    expect(fetchMock).toHaveBeenCalled();
  });

  it("requires gateway auth for a batch that mixes tools/list with tools/call", async () => {
    const anonymous = await worker.fetch(batchRequest(), testEnv, executionCtx);
    expect(anonymous.status).toBe(401);

    const authenticated = await worker.fetch(batchRequest(GATEWAY_HEADERS), testEnv, executionCtx);
    expect(authenticated.status).toBe(200);
  });

  it("answers CORS preflight for /mcp without auth and allows the gateway headers", async () => {
    const response = await worker.fetch(
      new Request("https://example.workers.dev/mcp", {
        method: "OPTIONS",
        headers: {
          host: "example.workers.dev",
          origin: "http://localhost:6274",
          "access-control-request-method": "POST",
          "access-control-request-headers":
            "authorization, x-access-channel, x-mcp-charge-id, x-gateway-shared-secret",
        },
      }),
      testEnv,
      executionCtx,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const allowHeaders = response.headers.get("access-control-allow-headers")?.toLowerCase() ?? "";
    expect(allowHeaders).toContain("authorization");
    expect(allowHeaders).toContain("x-access-channel");
    expect(allowHeaders).toContain("x-mcp-charge-id");
    expect(allowHeaders).toContain("x-gateway-shared-secret");
  });

  it("returns 404 for unknown paths", async () => {
    const response = await worker.fetch(new Request("https://example.workers.dev/nope"), testEnv, executionCtx);
    expect(response.status).toBe(404);
  });
});
