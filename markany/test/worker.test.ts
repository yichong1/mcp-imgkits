import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { testEnv } from "./helpers";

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

// Missing `text` makes the tool fail validation before any upstream fetch,
// which keeps these auth tests network-free while still exercising tools/call.
const TOOL_CALL_PARAMS = {
  name: "add_watermark",
  arguments: { source_url: "https://assets.imgkits.com/source.png", watermark_type: "text" },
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

function toolCallRequest(headers: Record<string, string> = {}, params: unknown = TOOL_CALL_PARAMS): Request {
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
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: TOOL_CALL_PARAMS },
    ]),
  });
}

describe("Worker entry", () => {
  it("serves an unauthenticated health endpoint without secrets", async () => {
    const response = await worker.fetch(
      new Request("https://mcp-markany.example.workers.dev/health"),
      testEnv,
      executionCtx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.service).toBe("mcp-markany");
    expect(body.mcp_endpoint).toBe("/mcp");
    expect(body.upstream_configured).toBe(true);
    expect(body.billing).toBe("gateway-only");
    expect(body.direct_mcp_allowed).toBe(false);
    expect(String(body.auth_note)).toContain("X-Gateway-Shared-Secret");
    expect(body.privacy).toBe("https://mcp.imgkits.com");
    expect(body.api_keys).toBe("https://mcp.imgkits.com");
    expect(String(body.copyright_policy)).toMatch(/own or are authorized/i);
    expect(body.charge_base_url).toBeUndefined();
    expect((body.gateway as Record<string, unknown>).required_channel).toBe("mcp-gateway");
    expect((body.gateway as Record<string, unknown>).shared_secret_configured).toBe(true);

    const tools = body.tools as Record<string, Record<string, unknown>>;
    expect(Object.keys(tools).sort()).toEqual([
      "add_watermark",
      "decode_blind_watermark",
      "embed_blind_watermark",
      "remove_watermark",
    ]);
    expect(tools.add_watermark).toEqual({ cost: 2, type: "sync" });
    expect(tools.remove_watermark).toEqual({
      cost: 3,
      type: "sync",
      confirm_authorization: "required",
      rate_limit: 5,
      rate_window_ms: 60_000,
    });
    expect(tools.embed_blind_watermark).toEqual({ cost: 2, type: "sync" });
    expect(tools.decode_blind_watermark).toEqual({ cost: 2, type: "async" });
    expect(JSON.stringify(body)).not.toContain("test-upstream-token");
    expect(JSON.stringify(body)).not.toContain(GATEWAY_SECRET);
  });

  it("rejects an empty /mcp POST without gateway auth", async () => {
    const response = await worker.fetch(
      new Request("https://example.workers.dev/mcp", { method: "POST" }),
      testEnv,
      executionCtx,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("serves initialize, tools/list, and ping without auth", async () => {
    const init = await worker.fetch(initializeRequest(), testEnv, executionCtx);
    expect(init.status).toBe(200);

    const list = await worker.fetch(rpcRequest("tools/list"), testEnv, executionCtx);
    expect(list.status).toBe(200);

    const ping = await worker.fetch(rpcRequest("ping"), testEnv, executionCtx);
    expect(ping.status).toBe(200);
  });

  it("rejects forged Bearer sk_live_forged123 direct call even with ALLOW_DIRECT_MCP=1 and never calls fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const callParams = {
      name: "add_watermark",
      arguments: { source_url: "https://assets.imgkits.com/source.png", watermark_type: "text", text: "hi" },
    };

    const direct = await worker.fetch(
      toolCallRequest({ authorization: "Bearer sk_live_forged123" }, callParams),
      { ...testEnv, ALLOW_DIRECT_MCP: "1" },
      executionCtx,
    );
    expect(direct.status).toBe(401);

    const unconfigured = await worker.fetch(
      toolCallRequest(
        { authorization: "Bearer sk_live_forged123", "x-access-channel": "mcp-gateway" },
        callParams,
      ),
      { ...testEnv, GATEWAY_SHARED_SECRET: undefined, ALLOW_DIRECT_MCP: "1" },
      executionCtx,
    );
    expect(unconfigured.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enforces X-Gateway-Shared-Secret, X-Access-Channel, and Bearer on tools/call", async () => {
    const wrongSecret = await worker.fetch(
      toolCallRequest({
        authorization: VALID_KEY,
        "x-access-channel": "mcp-gateway",
        "x-gateway-shared-secret": "wrong",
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

    const correct = await worker.fetch(toolCallRequest(GATEWAY_HEADERS), testEnv, executionCtx);
    expect(correct.status).toBe(200);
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
