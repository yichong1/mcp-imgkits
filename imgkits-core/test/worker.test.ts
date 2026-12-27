import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { VISIBLE_TOOLS } from "../src/config";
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

const TOOL_CALL_PARAMS = {
  name: "colorize_photo",
  arguments: {},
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
  it("serves health without secrets and hides erase_object from ready tools", async () => {
    const response = await worker.fetch(
      new Request("https://mcp-imgkits-core.example.workers.dev/health"),
      testEnv,
      executionCtx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.service).toBe("mcp-imgkits-core");
    expect(body.mcp_endpoint).toBe("/mcp");
    expect(body.upstream_auth).toBe("none");
    expect(body.billing).toBe("gateway-only");
    expect(body.direct_mcp_allowed).toBe(false);
    expect(body.workers_dev_only).toBe(true);
    expect(body.privacy).toBe("https://mcp.imgkits.com");
    expect((body.gateway as Record<string, unknown>).required_channel).toBe("mcp-gateway");
    expect((body.gateway as Record<string, unknown>).shared_secret_configured).toBe(true);
    expect((body.gateway as Record<string, unknown>).service_binding).toBe("IMGKITS_CORE_MCP");
    expect((body.gateway as Record<string, unknown>).upstream_var).toBe("MCP_IMGKITS_CORE_UPSTREAM");

    const tools = body.tools as Record<string, { cost: number; type: string }>;
    expect(Object.keys(tools).sort()).toEqual([...VISIBLE_TOOLS].sort());
    expect(tools.colorize_photo).toEqual({ cost: 2, type: "sync" });
    expect(tools.upscale_image).toEqual({ cost: 2, type: "sync" });
    expect(tools.erase_object).toBeUndefined();
    expect(body.hidden_tools).toEqual(["erase_object"]);
    expect((body.compress as Record<string, unknown>).mode).toBe("worker");
    expect(JSON.stringify(body.tools)).not.toContain("erase_object");
    expect(JSON.stringify(body)).not.toContain(GATEWAY_SECRET);
  });

  it("does not expose /api/mcp", async () => {
    const response = await worker.fetch(new Request("https://example.workers.dev/api/mcp"), testEnv, executionCtx);
    expect(response.status).toBe(404);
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
    const init = await worker.fetch(rpcRequest("initialize", {}, INITIALIZE_PARAMS), testEnv, executionCtx);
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
      name: "colorize_photo",
      arguments: { source_url: "https://cdn.example.net/bw.jpg" },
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

  it("answers CORS preflight and returns 404 for unknown paths", async () => {
    const response = await worker.fetch(
      new Request("https://example.workers.dev/mcp", {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:6274",
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization, x-access-channel, x-mcp-charge-id",
        },
      }),
      testEnv,
      executionCtx,
    );
    expect(response.status).toBe(200);
    const allowHeaders = response.headers.get("access-control-allow-headers")?.toLowerCase() ?? "";
    expect(allowHeaders).toContain("x-access-channel");
    expect(allowHeaders).toContain("x-mcp-charge-id");

    const missing = await worker.fetch(new Request("https://example.workers.dev/nope"), testEnv, executionCtx);
    expect(missing.status).toBe(404);
  });
});
