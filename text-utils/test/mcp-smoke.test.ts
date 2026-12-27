import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { testEnv } from "./helpers";

const executionCtx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

function parseSse(text: string): Record<string, unknown> {
  const line = text.split("\n").find((candidate) => candidate.startsWith("data: "));
  if (!line) throw new Error(`No SSE data line in response: ${text}`);
  return JSON.parse(line.slice("data: ".length)) as Record<string, unknown>;
}

async function rpc(
  method: string,
  params: unknown,
  id: number,
  authenticated = true,
  extraHeaders: Record<string, string> = {},
  env = testEnv,
): Promise<Response> {
  return worker.fetch(
    new Request("https://example.workers.dev/mcp", {
      method: "POST",
      headers: {
        host: "example.workers.dev",
        ...(authenticated
          ? {
              authorization: "Bearer sk_live_test_0123456789abcdef",
              "x-access-channel": "mcp-gateway",
              "x-gateway-shared-secret": testEnv.GATEWAY_SHARED_SECRET!,
              "x-mcp-charge-id": "ch_smoke_gateway",
            }
          : {}),
        ...extraHeaders,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
    env,
    executionCtx,
  );
}

describe("mcp-text-utils smoke & security", () => {
  it("health lists tools and reports direct_mcp_allowed=false", async () => {
    const res = await worker.fetch(
      new Request("https://example.workers.dev/health"),
      testEnv,
      executionCtx,
    );
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(true);
    expect(body.direct_mcp_allowed).toBe(false);
    expect(body.gateway.shared_secret_configured).toBe(true);
    expect(body.tools.convert_text_style.cost).toBe(1);
    expect(body.tools.count_text.cost).toBe(1);
  });

  it("tools/list is public and includes both tools", async () => {
    const res = await rpc("tools/list", {}, 1, false);
    expect(res.status).toBe(200);
    const text = await res.text();
    const payload = text.includes("data: ") ? parseSse(text) : (JSON.parse(text) as Record<string, unknown>);
    const result = (payload.result ?? payload) as { tools?: Array<{ name: string }> };
    const names = (result.tools ?? []).map((t) => t.name);
    expect(names).toContain("convert_text_style");
    expect(names).toContain("count_text");
  });

  it("rejects forged Bearer sk_live_forged123 direct call even with ALLOW_DIRECT_MCP=1", async () => {
    const forged = await rpc(
      "tools/call",
      { name: "convert_text_style", arguments: { text: "SOS", mode: "morse" } },
      2,
      false,
      { authorization: "Bearer sk_live_forged123", "x-access-channel": "mcp-gateway" },
      { ...testEnv, ALLOW_DIRECT_MCP: "1" },
    );
    expect(forged.status).toBe(401);

    const unconfigured = await rpc(
      "tools/call",
      { name: "convert_text_style", arguments: { text: "SOS", mode: "morse" } },
      3,
      false,
      { authorization: "Bearer sk_live_forged123", "x-access-channel": "mcp-gateway" },
      { ...testEnv, GATEWAY_SHARED_SECRET: undefined, ALLOW_DIRECT_MCP: "1" },
    );
    expect(unconfigured.status).toBe(403);
  });

  it("tools/call convert_text_style morse SOS succeeds via verified gateway", async () => {
    const res = await rpc(
      "tools/call",
      { name: "convert_text_style", arguments: { text: "SOS", mode: "morse" } },
      4,
      true,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const payload = text.includes("data: ") ? parseSse(text) : (JSON.parse(text) as Record<string, unknown>);
    const result = (payload.result ?? payload) as {
      isError?: boolean;
      structuredContent?: { result?: string; mode?: string };
    };
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent?.mode).toBe("morse");
    expect(result.structuredContent?.result).toBe("... --- ...");
  });
});
