import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { jsonResponse, testEnv } from "./helpers";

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
  options: {
    authenticated?: boolean;
    headers?: Record<string, string>;
    env?: typeof testEnv;
  } = {},
): Promise<Response> {
  const authenticated = options.authenticated ?? true;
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
        ...options.headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
    options.env ?? testEnv,
    executionCtx,
  );
}

describe("mcp-doc-translate smoke & security", () => {
  it("health lists the tool and reports direct_mcp_allowed=false", async () => {
    const res = await worker.fetch(
      new Request("https://example.workers.dev/health"),
      testEnv,
      executionCtx,
    );
    const body = (await res.json()) as Record<string, any>;
    expect(body.ok).toBe(true);
    expect(body.direct_mcp_allowed).toBe(false);
    expect(body.gateway.shared_secret_configured).toBe(true);
    expect(body.tools.pdf_to_markdown_then_translate.cost).toBe(2);
    expect(JSON.stringify(body)).not.toContain(testEnv.GATEWAY_SHARED_SECRET!);
  });

  it("tools/list is public and includes pdf_to_markdown_then_translate", async () => {
    const res = await rpc("tools/list", {}, 1, { authenticated: false });
    expect(res.status).toBe(200);
    const text = await res.text();
    const payload = text.includes("data: ") ? parseSse(text) : (JSON.parse(text) as Record<string, unknown>);
    const result = (payload.result ?? payload) as { tools?: Array<{ name: string }> };
    const names = (result.tools ?? []).map((t) => t.name);
    expect(names).toContain("pdf_to_markdown_then_translate");
  });

  it("rejects forged Bearer sk_live_forged123 direct call (with or without ALLOW_DIRECT_MCP=1) and never calls upstream", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const direct = await rpc(
      "tools/call",
      {
        name: "pdf_to_markdown_then_translate",
        arguments: { file_url: "https://cdn.example.net/a.pdf", target_lang: "zh" },
      },
      2,
      {
        authenticated: false,
        headers: { authorization: "Bearer sk_live_forged123" },
        env: { ...testEnv, ALLOW_DIRECT_MCP: "1" },
      },
    );
    expect(direct.status).toBe(401);

    const spoofedChannel = await rpc(
      "tools/call",
      {
        name: "pdf_to_markdown_then_translate",
        arguments: { file_url: "https://cdn.example.net/a.pdf", target_lang: "zh" },
      },
      3,
      {
        authenticated: false,
        headers: {
          authorization: "Bearer sk_live_forged123",
          "x-access-channel": "mcp-gateway",
        },
        env: { ...testEnv, ALLOW_DIRECT_MCP: "1" },
      },
    );
    expect(spoofedChannel.status).toBe(401);

    const unconfiguredSecret = await rpc(
      "tools/call",
      {
        name: "pdf_to_markdown_then_translate",
        arguments: { file_url: "https://cdn.example.net/a.pdf", target_lang: "zh" },
      },
      4,
      {
        authenticated: false,
        headers: {
          authorization: "Bearer sk_live_forged123",
          "x-access-channel": "mcp-gateway",
        },
        env: { ...testEnv, GATEWAY_SHARED_SECRET: undefined, ALLOW_DIRECT_MCP: "1" },
      },
    );
    expect(unconfiguredSecret.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows legitimate gateway call for a public PDF URL and blocks SSRF URLs at edge before fetch", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/mineru/create")) {
        return jsonResponse({ code: 0, data: { task_id: "t-ok", status: 0 } });
      }
      if (url.includes("/api/mineru/result/")) {
        return jsonResponse({
          code: 0,
          data: {
            task_id: "t-ok",
            status: 10,
            status_str: "done",
            result: { results: { "ok.pdf": { md_content: "Hello" } } },
          },
        });
      }
      if (url.endsWith("/translate/text")) {
        return jsonResponse({ code: 0, data: { result: [{ index: 0, translated: "你好" }] } });
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    // SSRF attempt via gateway must be rejected before any upstream fetch
    const ssrf = await rpc(
      "tools/call",
      {
        name: "pdf_to_markdown_then_translate",
        arguments: { file_url: "http://127.0.0.1.nip.io/a.pdf", target_lang: "zh", wait_seconds: 5 },
      },
      5,
    );
    expect(ssrf.status).toBe(200);
    const ssrfBody = parseSse(await ssrf.text());
    expect((ssrfBody.result as { isError?: boolean }).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // Legitimate public PDF via gateway succeeds
    const ok = await rpc(
      "tools/call",
      {
        name: "pdf_to_markdown_then_translate",
        arguments: { file_url: "https://cdn.example.net/public.pdf", target_lang: "zh", wait_seconds: 5 },
      },
      6,
    );
    expect(ok.status).toBe(200);
    const okBody = parseSse(await ok.text());
    const result = okBody.result as { isError?: boolean; structuredContent: { ok: boolean; translated_markdown: string } };
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: true, translated_markdown: "你好" });
    expect(fetchMock).toHaveBeenCalled();
  });
});
