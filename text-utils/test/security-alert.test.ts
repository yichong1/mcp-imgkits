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
import { testEnv } from "./helpers";

const FEISHU_HOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/textutils_hook_token_123";
const FEISHU_SECRET = "textutils-feishu-sign-secret-012345";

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

function setupFeishuMock(
  feishuResponder?: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const feishuCalls: RecordedFeishuCall[] = [];
  const otherCalls: string[] = [];

  const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://open.feishu.cn/") || url.startsWith("https://open.larksuite.com/")) {
      const rawBody = typeof init.body === "string" ? init.body : "";
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      feishuCalls.push({ url, init, body, rawBody });
      if (feishuResponder) return feishuResponder(url, init);
      return new Response(JSON.stringify({ code: 0, msg: "success" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    otherCalls.push(`${init.method ?? "GET"} ${url}`);
    throw new Error(`unexpected fetch: ${url}`);
  });

  vi.stubGlobal("fetch", fetchMock);
  return { feishuCalls, otherCalls, fetchMock };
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
      "cf-connecting-ip": "198.51.100.50",
      "cf-ray": "ray-textutils-001",
      "user-agent": "TextUtilsClient/1.0",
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
    "x-mcp-charge-id": "ch_text_alert",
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

describe("mcp-text-utils Feishu security alerts (7 core scenarios)", () => {
  it("1. triggers non-blocking waitUntil P1 alerts across all 4 verifyGatewayRequest rejection branches with 0 upstream calls", async () => {
    let releaseFeishu!: () => void;
    const deferred = new Promise<void>((resolve) => {
      releaseFeishu = resolve;
    });
    const { feishuCalls, otherCalls } = setupFeishuMock(async () => {
      await deferred;
      return Response.json({ code: 0 });
    });

    const ctx1 = createMockCtx();
    const res1 = await worker.fetch(
      mcpRequest(
        "tools/call",
        { name: "convert_text_style", arguments: { text: "SOS", mode: "morse" } },
        {
          authorization: "Bearer sk_live_forged_9999",
          "x-gateway-shared-secret": "wrong-secret-xyz",
        },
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
    expect(feishuCalls[0]!.rawBody).not.toContain("sk_live_forged_9999");
    expect(otherCalls).toEqual([]);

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
        headers: gatewayHeaders({ "x-access-channel": "direct" }),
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
      const router = setupFeishuMock();
      const ctx = createMockCtx();
      const res = await worker.fetch(
        mcpRequest(
          "tools/call",
          { name: "convert_text_style", arguments: { text: "SOS", mode: "morse" } },
          tc.headers,
        ),
        tc.env,
        ctx.ctx,
      );
      expect(res.status, tc.reason).toBe(tc.status);
      await ctx.flush();
      expect(router.feishuCalls, tc.reason).toHaveLength(1);
      expect(router.feishuCalls[0]!.rawBody).toContain(tc.reason);
      expect((router.feishuCalls[0]!.body.card as any).header.template).toBe("red");
      expect(router.otherCalls).toEqual([]);
    }
  });

  it("2. signs payload with HMAC-SHA256 when secret is configured and omits sign when unset", async () => {
    const fixedNow = 1_766_802_222_000;
    configureSecurityAlertForTest({ now: () => fixedNow });
    const router = setupFeishuMock();
    const ctx = createMockCtx();

    await worker.fetch(
      mcpRequest("tools/call", { name: "count_text", arguments: { text: "hi" } }, {}),
      alertEnv({ FEISHU_SECURITY_WEBHOOK_SECRET: FEISHU_SECRET }),
      ctx.ctx,
    );
    await ctx.flush();

    expect(router.feishuCalls).toHaveLength(1);
    const body = router.feishuCalls[0]!.body;
    expect(await verifyFeishuSignature(FEISHU_SECRET, String(body.timestamp), String(body.sign))).toBe(true);
    expect(await computeFeishuSign(FEISHU_SECRET, Math.floor(fixedNow / 1000))).toBe(body.sign);

    resetSecurityAlertStateForTest();
    const router2 = setupFeishuMock();
    const ctx2 = createMockCtx();
    await worker.fetch(
      mcpRequest("tools/call", { name: "count_text", arguments: { text: "hi" } }, {}),
      alertEnv({ FEISHU_SECURITY_WEBHOOK_SECRET: undefined }),
      ctx2.ctx,
    );
    await ctx2.flush();
    expect(router2.feishuCalls[0]!.body.sign).toBeUndefined();
  });

  it("3. redacts credentials, userinfo, sensitive query keys, hook tokens, escapes CRLF, and truncates", async () => {
    const router = setupFeishuMock();
    const ctx = createMockCtx();
    reportSecurityAlert(alertEnv(), ctx.waitUntil, {
      workerName: "mcp-text-utils",
      severity: "P1",
      reasonCode: "invalid_gateway_secret",
      route: "/mcp",
      sample:
        `https://admin:pass123@169.254.169.254/latest?token=abc123secret&x=1 Authorization: Bearer sk_live_secret_123456 X-Gateway-Shared-Secret: gw-sec-999 ${FEISHU_HOOK}\r\n**injected**` +
        "z".repeat(400),
      requestMeta: { ip: "198.51.100.55" },
    });
    await ctx.flush();

    expect(router.feishuCalls).toHaveLength(1);
    const raw = router.feishuCalls[0]!.rawBody;
    expect(raw).not.toContain("pass123");
    expect(raw).not.toContain("abc123secret");
    expect(raw).not.toContain("sk_live_secret_123456");
    expect(raw).not.toContain("gw-sec-999");
    expect(raw).not.toContain("textutils_hook_token_123");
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
    const router = setupFeishuMock();
    const ctx = createMockCtx();
    const env = alertEnv();

    for (let i = 0; i < 5; i += 1) {
      reportSecurityAlert(env, ctx.waitUntil, {
        workerName: "mcp-text-utils",
        severity: "P1",
        reasonCode: "invalid_gateway_secret",
        route: "/mcp",
        requestMeta: { ip: "198.51.100.1" },
      });
    }
    await ctx.flush();
    expect(router.feishuCalls).toHaveLength(1);

    for (let i = 0; i < 46; i += 1) {
      reportSecurityAlert(env, ctx.waitUntil, {
        workerName: "mcp-text-utils",
        severity: "P1",
        reasonCode: "invalid_gateway_secret",
        route: "/mcp",
        requestMeta: { ip: "198.51.100.1" },
      });
    }
    await ctx.flush();
    expect(router.feishuCalls).toHaveLength(2);
    expect(router.feishuCalls[1]!.rawBody).toContain("50");

    for (let i = 0; i < 5; i += 1) {
      reportSecurityAlert(env, ctx.waitUntil, {
        workerName: "mcp-text-utils",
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
    const burst = setupFeishuMock();
    const ctxBurst = createMockCtx();
    for (let i = 0; i < 35; i += 1) {
      reportSecurityAlert(env, ctxBurst.waitUntil, {
        workerName: "mcp-text-utils",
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
      { responder: () => Response.json({ code: 19021, msg: "fail" }) },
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
      setupFeishuMock(mode.responder);
      const ctx = createMockCtx();
      const res = await worker.fetch(
        mcpRequest("tools/call", { name: "count_text", arguments: { text: "hi" } }, {}),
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
    const router = setupFeishuMock();
    for (const patch of [
      { FEISHU_SECURITY_WEBHOOK_URL: undefined },
      { FEISHU_SECURITY_WEBHOOK_URL: "off" },
      { FEISHU_SECURITY_WEBHOOK_URL: FEISHU_HOOK, FEISHU_ALERT_ENABLED: "0" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://evil.example.com/hook/123" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://open.feishu.cn:8443/open-apis/bot/v2/hook/123" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://open.feishu.cn/other/path" },
    ]) {
      const ctx = createMockCtx();
      await worker.fetch(
        mcpRequest("tools/call", { name: "count_text", arguments: { text: "hi" } }, {}),
        { ...testEnv, ...patch },
        ctx.ctx,
      );
      await ctx.flush();
    }
    expect(router.feishuCalls).toHaveLength(0);
  });

  it("7. sends zero Feishu alerts on public methods and normal authenticated text-utils tool calls", async () => {
    const router = setupFeishuMock();
    const ctx = createMockCtx();
    const env = alertEnv();

    await worker.fetch(new Request("https://example.workers.dev/health"), env, ctx.ctx);
    await worker.fetch(new Request("https://example.workers.dev/mcp", { method: "OPTIONS" }), env, ctx.ctx);
    await worker.fetch(mcpRequest("tools/list", {}), env, ctx.ctx);
    await worker.fetch(mcpRequest("ping", {}), env, ctx.ctx);

    const ok1 = await worker.fetch(
      mcpRequest(
        "tools/call",
        { name: "convert_text_style", arguments: { text: "SOS", mode: "morse" } },
        gatewayHeaders(),
      ),
      env,
      ctx.ctx,
    );
    expect(ok1.status).toBe(200);
    expect(await ok1.text()).toContain("... --- ...");

    const ok2 = await worker.fetch(
      mcpRequest("tools/call", { name: "count_text", arguments: { text: "hello world" } }, gatewayHeaders()),
      env,
      ctx.ctx,
    );
    expect(ok2.status).toBe(200);

    await ctx.flush();
    expect(router.feishuCalls).toHaveLength(0);
  });
});
