import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  SECURITY_ALERT_TIMEOUT_MS,
  computeFeishuSign,
  configureSecurityAlertForTest,
  reportSecurityAlert,
  resetSecurityAlertStateForTest,
  sanitizeSample,
} from "../src/security-alert";
import { assertPublicUrl } from "../src/urls";
import { jsonResponse, testEnv } from "./helpers";

const FEISHU_HOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/doctranslate_hook_token_123";
const FEISHU_SECRET = "doctranslate-feishu-sign-secret-012345";

interface RecordedFeishuCall {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
  rawBody: string;
}

function createMockCtx() {
  const pending: Promise<unknown>[] = [];
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    pending.push(promise);
  });
  const ctx = {
    waitUntil,
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  return {
    ctx,
    waitUntil,
    flush: async () => {
      await Promise.all(pending.splice(0));
    },
  };
}

function setupFetchRouter(options: {
  feishuResponder?: (url: string, init: RequestInit) => Response | Promise<Response>;
  upstreamResponder?: (url: string, init: RequestInit) => Response | Promise<Response>;
} = {}) {
  const feishuCalls: RecordedFeishuCall[] = [];
  const upstreamCalls: string[] = [];

  const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://open.feishu.cn/") || url.startsWith("https://open.larksuite.com/")) {
      const rawBody = typeof init.body === "string" ? init.body : "";
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      feishuCalls.push({ url, init, body, rawBody });
      if (options.feishuResponder) return options.feishuResponder(url, init);
      return jsonResponse({ code: 0, msg: "success" });
    }
    upstreamCalls.push(`${init.method ?? "GET"} ${url}`);
    if (options.upstreamResponder) return options.upstreamResponder(url, init);
    throw new Error(`unexpected upstream fetch: ${url}`);
  });

  vi.stubGlobal("fetch", fetchMock);
  return { feishuCalls, upstreamCalls, fetchMock };
}

function alertEnv(extra: Record<string, string | undefined> = {}) {
  return {
    ...testEnv,
    FEISHU_SECURITY_WEBHOOK_URL: FEISHU_HOOK,
    ...extra,
  };
}

function mcpRequest(
  method: string,
  params: unknown,
  headers: Record<string, string> = {},
  id = 1,
): Request {
  return new Request("https://example.workers.dev/mcp", {
    method: "POST",
    headers: {
      host: "example.workers.dev",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      "cf-connecting-ip": "198.51.100.20",
      "cf-ray": "ray-doctranslate-001",
      "user-agent": "DocTranslateClient/1.0",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

function gatewayHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: "Bearer sk_live_test_secret_0123456789abcdef",
    "x-access-channel": "mcp-gateway",
    "x-gateway-shared-secret": testEnv.GATEWAY_SHARED_SECRET!,
    "x-mcp-charge-id": "ch_doc_alert",
    ...extra,
  };
}

async function verifyFeishuSignature(secret: string, timestamp: string, sign: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`${timestamp}\n${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array()));
  return btoa(String.fromCharCode(...sig)) === sign;
}

beforeEach(() => {
  resetSecurityAlertStateForTest();
});

afterEach(() => {
  resetSecurityAlertStateForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("mcp-doc-translate Feishu security alerts (7 core scenarios)", () => {
  it("1a. triggers non-blocking waitUntil P1 alerts across all 4 verifyGatewayRequest rejection branches with 0 upstream calls", async () => {
    let releaseFeishu!: () => void;
    const deferred = new Promise<void>((resolve) => {
      releaseFeishu = resolve;
    });
    const { feishuCalls, upstreamCalls } = setupFetchRouter({
      feishuResponder: async () => {
        await deferred;
        return jsonResponse({ code: 0 });
      },
    });

    const ctx1 = createMockCtx();
    const res1 = await worker.fetch(
      mcpRequest(
        "tools/call",
        {
          name: "pdf_to_markdown_then_translate",
          arguments: { file_url: "https://cdn.example.net/a.pdf", target_lang: "zh" },
        },
        { "x-gateway-shared-secret": "wrong-secret-xyz" },
      ),
      alertEnv(),
      ctx1.ctx,
    );
    expect(res1.status).toBe(401);
    expect(ctx1.waitUntil).toHaveBeenCalledTimes(1);
    releaseFeishu();
    await ctx1.flush();
    expect(feishuCalls).toHaveLength(1);
    expect(feishuCalls[0]!.rawBody).toContain("invalid_gateway_secret");
    expect(feishuCalls[0]!.rawBody).not.toContain("wrong-secret-xyz");

    for (const tc of [
      {
        reason: "gateway_auth_not_configured",
        status: 403,
        headers: gatewayHeaders(),
        env: alertEnv({ GATEWAY_SHARED_SECRET: undefined }),
      },
      {
        reason: "invalid_access_channel",
        status: 403,
        headers: gatewayHeaders({ "x-access-channel": "bad-channel" }),
        env: alertEnv(),
      },
      {
        reason: "missing_gateway_bearer",
        status: 401,
        headers: {
          "x-access-channel": "mcp-gateway",
          "x-gateway-shared-secret": testEnv.GATEWAY_SHARED_SECRET!,
        },
        env: alertEnv(),
      },
    ]) {
      resetSecurityAlertStateForTest();
      const router = setupFetchRouter();
      const ctx = createMockCtx();
      const res = await worker.fetch(
        mcpRequest(
          "tools/call",
          {
            name: "pdf_to_markdown_then_translate",
            arguments: { file_url: "https://cdn.example.net/a.pdf", target_lang: "zh" },
          },
          tc.headers,
        ),
        tc.env,
        ctx.ctx,
      );
      expect(res.status, tc.reason).toBe(tc.status);
      await ctx.flush();
      expect(router.feishuCalls, tc.reason).toHaveLength(1);
      expect(router.feishuCalls[0]!.rawBody).toContain(tc.reason);
      expect(router.upstreamCalls).toEqual([]);
    }
    expect(upstreamCalls).toEqual([]);
  });

  it("1b. triggers P1 alerts on SSRF/attack URLs (incl. pre-URL numeric literals) and P2 on upstream_redirect", async () => {
    const vectors = [
      { url: "http://100.64.0.1/a.pdf", reason: "blocked_url" },
      { url: "http://169.254.170.2/a.pdf", reason: "blocked_url" },
      { url: "https://metadata.tencentyun.com/a.pdf", reason: "blocked_url" },
      { url: "https://127.0.0.1.sslip.io/a.pdf", reason: "blocked_url" },
      { url: "http://[::ffff:127.0.0.1]/a.pdf", reason: "blocked_url" },
      { url: "https://0x08080808/a.pdf", reason: "blocked_url" },
      { url: "file:///etc/passwd", reason: "invalid_url_scheme" },
      { url: "https://cdn.example.net/a.pdf\r\nX-Hdr: 1", reason: "invalid_url_control_chars" },
      { url: "https://cdn.example.net\\@127.0.0.1/a.pdf", reason: "invalid_url_backslash" },
      { url: "https://admin:pass123@cdn.example.net/a.pdf", reason: "invalid_url_userinfo" },
    ];

    for (const v of vectors) {
      resetSecurityAlertStateForTest();
      const router = setupFetchRouter();
      const ctx = createMockCtx();
      const res = await worker.fetch(
        mcpRequest(
          "tools/call",
          {
            name: "pdf_to_markdown_then_translate",
            arguments: { file_url: v.url, target_lang: "zh", wait_seconds: 1 },
          },
          gatewayHeaders(),
        ),
        alertEnv(),
        ctx.ctx,
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"isError":true');
      expect(router.upstreamCalls).toEqual([]);
      await ctx.flush();
      expect(router.feishuCalls, `expected alert for ${v.url}`).toHaveLength(1);
      expect(router.feishuCalls[0]!.rawBody).toContain(v.reason);
      expect((router.feishuCalls[0]!.body.card as any).header.template).toBe("red");
    }

    expect(() => assertPublicUrl("https://0x08080808/a.pdf", "file_url")).toThrow(/numeric host literal/i);

    // P2 alert on upstream_redirect from MinerU create (multi-wrapped via mineru_failed + tool_failed_after_charge)
    resetSecurityAlertStateForTest();
    const redirectRouter = setupFetchRouter({
      upstreamResponder: () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/x" } }),
    });
    const ctxRedirect = createMockCtx();
    const redirectRes = await worker.fetch(
      mcpRequest(
        "tools/call",
        {
          name: "pdf_to_markdown_then_translate",
          arguments: { file_url: "https://cdn.example.net/a.pdf", target_lang: "zh", wait_seconds: 1 },
        },
        gatewayHeaders(),
      ),
      alertEnv(),
      ctxRedirect.ctx,
    );
    expect(redirectRes.status).toBe(200);
    expect(await redirectRes.text()).toContain("tool_failed_after_charge");
    await ctxRedirect.flush();
    expect(redirectRouter.feishuCalls).toHaveLength(1);
    expect(redirectRouter.feishuCalls[0]!.rawBody).toContain("upstream_redirect");
    expect((redirectRouter.feishuCalls[0]!.body.card as any).header.template).toBe("orange");
  });

  it("2. signs payload with HMAC-SHA256 when secret is configured and omits sign when unset", async () => {
    const fixedNow = 1_766_800_456_000;
    configureSecurityAlertForTest({ now: () => fixedNow });
    const router = setupFetchRouter();
    const ctx = createMockCtx();

    await worker.fetch(
      mcpRequest("tools/call", { name: "pdf_to_markdown_then_translate", arguments: {} }, {}),
      alertEnv({ FEISHU_SECURITY_WEBHOOK_SECRET: FEISHU_SECRET }),
      ctx.ctx,
    );
    await ctx.flush();

    expect(router.feishuCalls).toHaveLength(1);
    const body = router.feishuCalls[0]!.body;
    expect(await verifyFeishuSignature(FEISHU_SECRET, String(body.timestamp), String(body.sign))).toBe(true);
    expect(await computeFeishuSign(FEISHU_SECRET, Math.floor(fixedNow / 1000))).toBe(body.sign);

    resetSecurityAlertStateForTest();
    const router2 = setupFetchRouter();
    const ctx2 = createMockCtx();
    await worker.fetch(
      mcpRequest("tools/call", { name: "pdf_to_markdown_then_translate", arguments: {} }, {}),
      alertEnv({ FEISHU_SECURITY_WEBHOOK_SECRET: undefined }),
      ctx2.ctx,
    );
    await ctx2.flush();
    expect(router2.feishuCalls[0]!.body.sign).toBeUndefined();
  });

  it("3. redacts credentials, userinfo, sensitive query keys, hook tokens, escapes CRLF, and truncates", async () => {
    const router = setupFetchRouter();
    const ctx = createMockCtx();
    const attackUrl =
      `https://admin:pass123@169.254.169.254/${"p".repeat(520)}.pdf?token=abc123secret&x=1\r\n**injected**`;

    await worker.fetch(
      mcpRequest(
        "tools/call",
        {
          name: "pdf_to_markdown_then_translate",
          arguments: { file_url: attackUrl, target_lang: "zh", wait_seconds: 1 },
        },
        gatewayHeaders(),
      ),
      alertEnv(),
      ctx.ctx,
    );
    await ctx.flush();

    expect(router.feishuCalls).toHaveLength(1);
    const raw = router.feishuCalls[0]!.rawBody;
    expect(raw).not.toContain("pass123");
    expect(raw).not.toContain("abc123secret");
    expect(raw).not.toContain("sk_live_test_secret_0123456789abcdef");
    expect(raw).not.toContain("doctranslate_hook_token_123");
    expect(raw).not.toContain("\r\n**injected**");
    expect(sanitizeSample("https://a.test/" + "z".repeat(500), 200).length).toBeLessThanOrEqual(200);
    const extraSanitized = sanitizeSample(
      "https://user:p@ss@169.254.169.254/a?X-Amz-Signature=sig1&OSSAccessKeyId=oss1&q-signature=q1&policy=pol1#access_token=frag1 Authorization: Basic dXNlcjpwYXNz",
      300,
    );
    expect(extraSanitized).not.toContain("p@ss");
    expect(extraSanitized).not.toContain("sig1");
    expect(extraSanitized).not.toContain("oss1");
    expect(extraSanitized).not.toContain("q1");
    expect(extraSanitized).not.toContain("pol1");
    expect(extraSanitized).not.toContain("frag1");
    expect(extraSanitized).not.toContain("dXNlcjpwYXNz");
  });

  it("4. enforces 60s dedupe, 50-hit flush, config-key IP folding, and 30/min global cap", async () => {
    let now = 1_700_000_000_000;
    configureSecurityAlertForTest({ now: () => now });
    const router = setupFetchRouter();
    const ctx = createMockCtx();
    const env = alertEnv();

    for (let i = 0; i < 5; i += 1) {
      reportSecurityAlert(env, ctx.waitUntil, {
        workerName: "mcp-doc-translate",
        severity: "P1",
        reasonCode: "blocked_url",
        route: "/mcp",
        requestMeta: { ip: "198.51.100.1" },
      });
    }
    await ctx.flush();
    expect(router.feishuCalls).toHaveLength(1);

    for (let i = 0; i < 46; i += 1) {
      reportSecurityAlert(env, ctx.waitUntil, {
        workerName: "mcp-doc-translate",
        severity: "P1",
        reasonCode: "blocked_url",
        route: "/mcp",
        requestMeta: { ip: "198.51.100.1" },
      });
    }
    await ctx.flush();
    expect(router.feishuCalls).toHaveLength(2);
    expect(router.feishuCalls[1]!.rawBody).toContain("50");

    for (let i = 0; i < 5; i += 1) {
      reportSecurityAlert(env, ctx.waitUntil, {
        workerName: "mcp-doc-translate",
        severity: "P1",
        reasonCode: "gateway_auth_not_configured",
        scope: "config",
        route: "/mcp",
        requestMeta: { ip: `198.51.100.${10 + i}` },
      });
    }
    await ctx.flush();
    expect(router.feishuCalls).toHaveLength(3);

    resetSecurityAlertStateForTest();
    now = 1_800_000_000_000;
    configureSecurityAlertForTest({ now: () => now });
    const burst = setupFetchRouter();
    const ctxBurst = createMockCtx();
    for (let i = 0; i < 35; i += 1) {
      reportSecurityAlert(env, ctxBurst.waitUntil, {
        workerName: "mcp-doc-translate",
        severity: "P1",
        reasonCode: "invalid_gateway_secret",
        route: "/mcp",
        requestMeta: { ip: `198.51.100.${i}` },
      });
    }
    await ctxBurst.flush();
    expect(burst.feishuCalls).toHaveLength(30);
  });

  it("5. fails open on Feishu 500, code!=0, network error, and timeout with 0 console.error", async () => {
    expect(SECURITY_ALERT_TIMEOUT_MS).toBe(2_000);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    for (const mode of [
      { responder: () => new Response("err", { status: 500 }) },
      { responder: () => jsonResponse({ code: 19021, msg: "fail" }) },
      {
        responder: () => {
          throw new TypeError("net down");
        },
      },
      {
        timeoutMs: 30,
        responder: (_u: string, init: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init.signal?.addEventListener("abort", () => rej(new Error("aborted")));
          }),
      },
    ]) {
      resetSecurityAlertStateForTest();
      if (mode.timeoutMs) configureSecurityAlertForTest({ timeoutMs: mode.timeoutMs });
      setupFetchRouter({ feishuResponder: mode.responder });
      const ctx = createMockCtx();
      const res = await worker.fetch(
        mcpRequest("tools/call", { name: "pdf_to_markdown_then_translate", arguments: {} }, {}),
        alertEnv(),
        ctx.ctx,
      );
      expect(res.status).toBe(401);
      expect((await res.text()).toLowerCase()).not.toContain("feishu");
      await expect(ctx.flush()).resolves.toBeUndefined();
    }

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(4);
  });

  it("6. stays silent with zero fetch when webhook is unset, disabled, or non-Feishu host", async () => {
    const router = setupFetchRouter();
    for (const patch of [
      { FEISHU_SECURITY_WEBHOOK_URL: undefined },
      { FEISHU_SECURITY_WEBHOOK_URL: "off" },
      { FEISHU_SECURITY_WEBHOOK_URL: FEISHU_HOOK, FEISHU_ALERT_ENABLED: "false" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://evil.example.com/hook/123" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://open.feishu.cn:8443/open-apis/bot/v2/hook/123" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://open.feishu.cn/other/path" },
    ]) {
      const ctx = createMockCtx();
      await worker.fetch(
        mcpRequest("tools/call", { name: "pdf_to_markdown_then_translate", arguments: {} }, {}),
        { ...testEnv, ...patch },
        ctx.ctx,
      );
      await ctx.flush();
    }
    expect(router.feishuCalls).toHaveLength(0);
  });

  it("7. sends zero Feishu alerts on public methods, non-.pdf suffix invalid_arguments, and legitimate PDF calls", async () => {
    const router = setupFetchRouter({
      upstreamResponder: (url) => {
        if (url.endsWith("/api/mineru/create")) return jsonResponse({ code: 0, data: { task_id: "t1", status: 0 } });
        if (url.includes("/api/mineru/result/")) {
          return jsonResponse({
            code: 0,
            data: { task_id: "t1", status: 10, status_str: "done", result: { results: { "a.pdf": { md_content: "Hi" } } } },
          });
        }
        return jsonResponse({ code: 0, data: { result: [{ index: 0, translated: "你好" }] } });
      },
    });
    const ctx = createMockCtx();
    const env = alertEnv();

    await worker.fetch(new Request("https://example.workers.dev/health"), env, ctx.ctx);
    await worker.fetch(new Request("https://example.workers.dev/mcp", { method: "OPTIONS" }), env, ctx.ctx);
    await worker.fetch(mcpRequest("tools/list", {}), env, ctx.ctx);
    await worker.fetch(mcpRequest("ping", {}), env, ctx.ctx);

    // Non-.pdf suffix -> invalid_arguments, NO alert
    const docx = await worker.fetch(
      mcpRequest(
        "tools/call",
        {
          name: "pdf_to_markdown_then_translate",
          arguments: { file_url: "https://cdn.example.net/doc.docx", target_lang: "zh" },
        },
        gatewayHeaders(),
      ),
      env,
      ctx.ctx,
    );
    expect(await docx.text()).toContain("invalid_arguments");

    // Plain URL typo -> NO alert
    const typo = await worker.fetch(
      mcpRequest(
        "tools/call",
        { name: "pdf_to_markdown_then_translate", arguments: { file_url: "not-a-url", target_lang: "zh" } },
        gatewayHeaders(),
      ),
      env,
      ctx.ctx,
    );
    expect(await typo.text()).toContain("invalid_url");

    // Legitimate call -> NO alert
    const ok = await worker.fetch(
      mcpRequest(
        "tools/call",
        {
          name: "pdf_to_markdown_then_translate",
          arguments: { file_url: "https://cdn.example.net/ok.pdf", target_lang: "zh", wait_seconds: 1 },
        },
        gatewayHeaders(),
      ),
      env,
      ctx.ctx,
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).not.toContain('"isError":true');

    await ctx.flush();
    expect(router.feishuCalls).toHaveLength(0);
  });
});
