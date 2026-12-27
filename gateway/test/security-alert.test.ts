import { env as bindings, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { chargeCredits, type ChargeRequest, type ChargeResult } from "../src/mcp/charge";
import type { RuntimeDeps } from "../src/mcp/deps";
import { AppError } from "../src/mcp/http";
import { handleMcpBody } from "../src/mcp/mcp";
import type { ToolContext } from "../src/mcp/tools";
import { validateFileUrl } from "../src/mcp/urls";
import {
  SECURITY_ALERT_TIMEOUT_MS,
  computeFeishuSign,
  configureSecurityAlertForTest,
  reportSecurityAlert,
  resetSecurityAlertStateForTest,
  sanitizeSample,
} from "../src/security-alert";

const baseEnv = bindings as unknown as Env;
const FEISHU_HOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/test_secret_hook_token_123";
const FEISHU_SECRET = "feishu-hmac-signing-secret-0123456789";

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
    pending,
    flush: async () => {
      await Promise.all(pending.splice(0));
    },
  };
}

function makeFeishuCapture(
  responder?: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: RecordedFeishuCall[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = typeof init.body === "string" ? init.body : "";
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    calls.push({ url, init, body, rawBody });
    if (responder) return responder(url, init);
    return Response.json({ code: 0, msg: "success" });
  }) as unknown as typeof fetch;
  configureSecurityAlertForTest({ fetchImpl });
  return { calls, fetchImpl };
}

function alertEnv(extra: Partial<Env> = {}): Env {
  return {
    ...baseEnv,
    FEISHU_SECURITY_WEBHOOK_URL: FEISHU_HOOK,
    ...extra,
  } as Env;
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
  const expected = btoa(String.fromCharCode(...sig));
  return expected === sign;
}

function makeMcpContext(options: {
  env?: Partial<Env>;
  upstreamFetch?: (url: string, init: RequestInit) => Response | Promise<Response>;
  charge?: (req: ChargeRequest) => Promise<ChargeResult>;
  waitUntil?: (p: Promise<unknown>) => void;
  ip?: string;
}): { context: ToolContext; upstreamCalls: string[] } {
  const upstreamCalls: string[] = [];
  const deps: RuntimeDeps = {
    fetchImpl: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      upstreamCalls.push(`${init.method ?? "GET"} ${url}`);
      if (options.upstreamFetch) return options.upstreamFetch(url, init);
      throw new Error(`unexpected upstream fetch: ${url}`);
    }) as typeof fetch,
    sleep: async () => undefined,
    now: () => 0,
    randomId: () => "job_alert_test",
  };
  const context: ToolContext = {
    env: alertEnv({
      MCP_TRANSMONKEY_UPSTREAM: "https://mcp-transmonkey.test",
      TRANSMONKEY_MCP: undefined,
      MARKANY_MCP: undefined,
      ...options.env,
    }),
    bearer: "sk_live_secret_token_9876543210",
    deps,
    charge:
      options.charge ??
      (async (req) => ({ chargeId: "ch_alert_1", balanceAfter: 10, charged: req.cost })),
    waitUntil: options.waitUntil,
    requestMeta: {
      ip: options.ip ?? "203.0.113.42",
      country: "SG",
      colo: "SIN",
      rayId: "ray-gw-001",
      method: "POST",
      path: "/mcp",
      ua: "TestAgent/1.0",
    },
  };
  return { context, upstreamCalls };
}

beforeEach(() => {
  resetSecurityAlertStateForTest();
});

afterEach(() => {
  resetSecurityAlertStateForTest();
  vi.restoreAllMocks();
});

describe("gateway Feishu security alerts (7 core scenarios)", () => {
  it("1a. triggers non-blocking waitUntil Feishu P1 alert on invalid/missing admin token and admin misconfiguration", async () => {
    let releaseFeishu!: () => void;
    const deferred = new Promise<void>((resolve) => {
      releaseFeishu = resolve;
    });
    const { calls } = makeFeishuCapture(async () => {
      await deferred;
      return Response.json({ code: 0 });
    });

    const mockCtx = createMockCtx();
    const res = await worker.fetch(
      new Request("https://gateway.test/v1/admin/keys?usa_user_id=u1", {
        method: "GET",
        headers: {
          "x-admin-token": "wrong-super-secret-admin-token-999",
          "cf-connecting-ip": "198.51.100.10",
          "cf-ray": "ray-admin-1",
          "user-agent": "AdminScanner/2.0",
        },
      }),
      alertEnv(),
      mockCtx.ctx,
    );

    // Response MUST return immediately before Feishu resolves (non-blocking)
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ ok: false, error: "invalid_admin_token" });
    expect(mockCtx.waitUntil).toHaveBeenCalledTimes(1);

    releaseFeishu();
    await mockCtx.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(FEISHU_HOOK);
    expect(calls[0]!.body.msg_type).toBe("interactive");
    expect((calls[0]!.body.card as any).header.template).toBe("red");
    expect(calls[0]!.rawBody).toContain("mcp-credit-gateway");
    expect(calls[0]!.rawBody).toContain("invalid_admin_token");
    expect(calls[0]!.rawBody).toContain("198.51.100.10");
    expect(calls[0]!.rawBody).not.toContain("wrong-super-secret-admin-token-999");

    // Admin misconfigured (ADMIN_TOKEN too short) -> 500 P1 config alert
    resetSecurityAlertStateForTest();
    const cap2 = makeFeishuCapture();
    const ctx2 = createMockCtx();
    const misconf = await worker.fetch(
      new Request("https://gateway.test/v1/admin/ledger", {
        headers: { "cf-connecting-ip": "198.51.100.11" },
      }),
      alertEnv({ ADMIN_TOKEN: "short" }),
      ctx2.ctx,
    );
    expect(misconf.status).toBe(500);
    await expect(misconf.json()).resolves.toEqual({ ok: false, error: "misconfigured" });
    await ctx2.flush();
    expect(cap2.calls).toHaveLength(1);
    expect(cap2.calls[0]!.rawBody).toContain("misconfigured");
  });

  it("1b. triggers P1 alert on GATEWAY_SHARED_SECRET missing fail-fast and SSRF/attack URLs with zero upstream calls", async () => {
    const { calls } = makeFeishuCapture();
    const mockCtx = createMockCtx();

    // Missing GATEWAY_SHARED_SECRET -> 503 gateway_misconfigured P1, zero charge, zero upstream
    const chargeFn = vi.fn(async () => ({ chargeId: "should-not", balanceAfter: 1, charged: 1 }));
    const mounted = makeMcpContext({
      env: { GATEWAY_SHARED_SECRET: "  " },
      charge: chargeFn,
      waitUntil: mockCtx.waitUntil,
    });
    const res = await handleMcpBody(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "translate_text", arguments: { text: "hi" } },
      },
      mounted.context,
    );
    expect((res.body as any).result.structuredContent.error.code).toBe("gateway_misconfigured");
    expect(chargeFn).not.toHaveBeenCalled();
    expect(mounted.upstreamCalls).toEqual([]);
    await mockCtx.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.rawBody).toContain("gateway_misconfigured");

    // Pre-new URL() malformed numeric hosts + blocked_file_url + attack invalid_file_url -> P1, zero upstream
    const vectors = [
      { url: "https://169.254.170.2/v2/credentials.pdf", reason: "blocked_file_url", ip: "198.51.100.21" },
      { url: "https://127.0.0.1.nip.io/a.pdf", reason: "blocked_file_url", ip: "198.51.100.22" },
      { url: "https://metadata.tencentyun.com/a.pdf", reason: "blocked_file_url", ip: "198.51.100.23" },
      { url: "https://0x08080808/a.pdf", reason: "blocked_file_url", ip: "198.51.100.24" },
      { url: "https://0177.0.0.1/a.pdf", reason: "blocked_file_url", ip: "198.51.100.25" },
      { url: "https://2130706433/a.pdf", reason: "blocked_file_url", ip: "198.51.100.26" },
      { url: "https://files.example.com/a.pdf\r\nX-Injected: 1", reason: "invalid_file_url_control_chars", ip: "198.51.100.27" },
      { url: "https://files.example.com\\@127.0.0.1/a.pdf", reason: "invalid_file_url_backslash", ip: "198.51.100.28" },
      { url: "https://admin:pass123@files.example.com/a.pdf", reason: "invalid_file_url_userinfo", ip: "198.51.100.29" },
      { url: "file:///etc/passwd", reason: "invalid_file_url_scheme", ip: "198.51.100.30" },
      { url: "https://files.example.com:8443/a.pdf", reason: "invalid_file_url_port", ip: "198.51.100.31" },
    ];

    for (const vector of vectors) {
      resetSecurityAlertStateForTest();
      const cap = makeFeishuCapture();
      const ctx = createMockCtx();
      const local = makeMcpContext({ waitUntil: ctx.waitUntil, ip: vector.ip });
      const out = await handleMcpBody(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "convert_to_markdown", arguments: { files: [vector.url] } },
        },
        local.context,
      );
      expect((out.body as any).result.isError).toBe(true);
      expect(local.upstreamCalls).toEqual([]);
      await ctx.flush();
      expect(cap.calls, `expected Feishu alert for ${vector.url}`).toHaveLength(1);
      expect(cap.calls[0]!.rawBody).toContain(vector.reason);
      expect((cap.calls[0]!.body.card as any).header.template).toBe("red");
    }

    // Confirm canonical public IPv4 still passes while hex/octal/short forms are blocked pre-URL
    expect(validateFileUrl("https://8.8.8.8/report.pdf")).toBe("https://8.8.8.8/report.pdf");
    expect(() => validateFileUrl("https://0x08080808/report.pdf")).toThrow(/Numeric host literals/);
    expect(() => validateFileUrl("https://127.1/report.pdf")).toThrow(/Numeric host literals/);
  });

  it("1c. triggers P2 orange card alert on UserLock balance_did_not_drop", async () => {
    // Mint a real test key in D1/DO
    const mintRes = await worker.fetch(
      new Request("https://gateway.test/v1/admin/keys", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-admin-token": baseEnv.ADMIN_TOKEN,
        },
        body: JSON.stringify({
          usa_user_id: "user_balance_check",
          from_app: "imgkit",
          ticket: "ticket_balance_12345678",
          email_masked: null,
        }),
      }),
      baseEnv,
      createMockCtx().ctx,
    );
    expect(mintRes.status).toBe(200);
    const { id: keyId } = (await mintRes.json()) as { id: string; key: string };

    // Intercept USA status/download (balance stays 10 after debit!) and Feishu webhook
    const { calls } = makeFeishuCapture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://usa.test/")) {
        return Response.json({ code: 0, data: { free_cnt: 10, is_subscribed: false } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const stub = baseEnv.USER_LOCK.getByName("user_balance_check");
    const chargeRes = await runInDurableObject(stub, async (instance, state) => {
      const pending: Promise<unknown>[] = [];
      const waitSpy = vi.spyOn(state, "waitUntil").mockImplementation((promise: Promise<unknown>) => {
        pending.push(promise);
      });
      Object.defineProperty(instance, "env", {
        value: alertEnv(),
        configurable: true,
      });
      const res = await instance.handle(
        keyId,
        {
          op: "charge",
          cost: 2,
          tool: "convert_to_markdown",
          ref: null,
          idempotencyKey: "idem-balance-check-1",
        },
        { ip: "198.51.100.77", path: "/v1/charge" },
      );
      expect(waitSpy).toHaveBeenCalledTimes(1);
      await Promise.all(pending);
      return res;
    });

    expect(chargeRes.status).toBe(200);
    expect(warnSpy).toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect((calls[0]!.body.card as any).header.template).toBe("orange");
    expect(calls[0]!.rawBody).toContain("balance_did_not_drop");
    expect(calls[0]!.rawBody).toContain("before=10 after=10");
  });

  it("2. signs payload with Feishu HMAC-SHA256 when secret is configured and omits sign when unset", async () => {
    const fixedNow = 1_766_800_000_000;
    configureSecurityAlertForTest({ now: () => fixedNow });
    const { calls } = makeFeishuCapture();
    const ctx = createMockCtx();

    // With secret (using fallback alias FEISHU_ALERT_WEBHOOK + FEISHU_ALERT_SECRET too)
    await worker.fetch(
      new Request("https://gateway.test/v1/admin/ledger", {
        headers: { "x-admin-token": "bad", "cf-connecting-ip": "198.51.100.51" },
      }),
      {
        ...baseEnv,
        FEISHU_ALERT_WEBHOOK: FEISHU_HOOK,
        FEISHU_ALERT_SECRET: FEISHU_SECRET,
      } as Env,
      ctx.ctx,
    );
    await ctx.flush();

    expect(calls).toHaveLength(1);
    const signedBody = calls[0]!.body;
    expect(signedBody.timestamp).toBe(String(Math.floor(fixedNow / 1000)));
    expect(typeof signedBody.sign).toBe("string");
    expect(
      await verifyFeishuSignature(FEISHU_SECRET, String(signedBody.timestamp), String(signedBody.sign)),
    ).toBe(true);
    expect(await computeFeishuSign(FEISHU_SECRET, Math.floor(fixedNow / 1000))).toBe(signedBody.sign);

    // Without secret -> no sign or timestamp
    resetSecurityAlertStateForTest();
    const capUnsigned = makeFeishuCapture();
    const ctx2 = createMockCtx();
    await worker.fetch(
      new Request("https://gateway.test/v1/admin/ledger", {
        headers: { "x-admin-token": "bad", "cf-connecting-ip": "198.51.100.52" },
      }),
      alertEnv({ FEISHU_SECURITY_WEBHOOK_SECRET: undefined, FEISHU_ALERT_SECRET: undefined }),
      ctx2.ctx,
    );
    await ctx2.flush();
    expect(capUnsigned.calls).toHaveLength(1);
    expect(capUnsigned.calls[0]!.body.sign).toBeUndefined();
    expect(capUnsigned.calls[0]!.body.timestamp).toBeUndefined();
  });

  it("3. redacts credentials, userinfo, sensitive query keys, hook tokens, escapes CRLF, and truncates long URLs", async () => {
    const { calls } = makeFeishuCapture();
    const ctx = createMockCtx();
    const longPath = "a".repeat(520);
    const maliciousUrl =
      `https://admin:pass123@169.254.169.254/latest/${longPath}?token=abc123secret&api_key=mysecretkey&x=1\r\n**injected**`;

    const local = makeMcpContext({ waitUntil: ctx.waitUntil, ip: "198.51.100.60" });
    await handleMcpBody(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "convert_to_markdown", arguments: { files: [maliciousUrl] } },
      },
      local.context,
    );
    await ctx.flush();

    expect(calls).toHaveLength(1);
    const raw = calls[0]!.rawBody;
    expect(raw).not.toContain("pass123");
    expect(raw).not.toContain("abc123secret");
    expect(raw).not.toContain("mysecretkey");
    expect(raw).not.toContain("sk_live_secret_token");
    expect(raw).not.toContain("test_secret_hook_token_123");
    expect(raw).not.toContain(FEISHU_HOOK);
    expect(raw).not.toContain("\r\n**injected**");

    const sanitized = sanitizeSample(
      "Authorization: Bearer sk_live_abc123456 X-Gateway-Shared-Secret: gw-sec-999 X-Admin-Token: adm-sec-888 Cookie: sid=xyz https://open.feishu.cn/open-apis/bot/v2/hook/secret999\r\nnext",
      200,
    );
    expect(sanitized).not.toContain("sk_live_abc123456");
    expect(sanitized).not.toContain("gw-sec-999");
    expect(sanitized).not.toContain("adm-sec-888");
    expect(sanitized).not.toContain("sid=xyz");
    expect(sanitized).not.toContain("secret999");
    expect(sanitized).not.toMatch(/[\r\n]/);
    expect(sanitizeSample("https://evil.test/" + "z".repeat(500), 200).length).toBeLessThanOrEqual(200);

    // Cloud presigned URL params, #fragment secrets, malformed multi-@/backslash userinfo, Authorization: Basic
    const presigned = sanitizeSample(
      "https://bucket.s3.amazonaws.com/f.pdf?X-Amz-Signature=amzsig123&X-Amz-Credential=AKIASECRET&X-Amz-Security-Token=amztok456&OSSAccessKeyId=LTAISECRET&q-signature=qsig789&policy=eyJwb2xpY3kifQ==#access_token=fragtok999&secret=fragsec888",
      400,
    );
    expect(presigned).not.toContain("amzsig123");
    expect(presigned).not.toContain("AKIASECRET");
    expect(presigned).not.toContain("amztok456");
    expect(presigned).not.toContain("LTAISECRET");
    expect(presigned).not.toContain("qsig789");
    expect(presigned).not.toContain("eyJwb2xpY3kifQ==");
    expect(presigned).not.toContain("fragtok999");
    expect(presigned).not.toContain("fragsec888");

    const malformedUserinfo = sanitizeSample(
      "https://user:p@ssSecret@169.254.169.254/a https://admin:bsPass99\\@127.0.0.1/b Authorization: Basic dXNlcjpwYXNz Basic c2VjcmV0OnB3ZA==",
      300,
    );
    expect(malformedUserinfo).not.toContain("p@ssSecret");
    expect(malformedUserinfo).not.toContain("ssSecret");
    expect(malformedUserinfo).not.toContain("bsPass99");
    expect(malformedUserinfo).not.toContain("dXNlcjpwYXNz");
    expect(malformedUserinfo).not.toContain("c2VjcmV0OnB3ZA==");
  });

  it("4. enforces 60s dedupe, 50-hit early flush, config-key IP aggregation, and 30/min global token bucket", async () => {
    let now = 1_700_000_000_000;
    configureSecurityAlertForTest({ now: () => now });
    const { calls } = makeFeishuCapture();
    const ctx = createMockCtx();
    const envWithHook = alertEnv();

    // 5 identical hits in 60s -> only 1 Feishu call
    for (let i = 0; i < 5; i += 1) {
      reportSecurityAlert(envWithHook, ctx.waitUntil, {
        workerName: "mcp-credit-gateway",
        severity: "P1",
        reasonCode: "blocked_file_url",
        route: "/mcp",
        requestMeta: { ip: "198.51.100.1" },
      });
    }
    await ctx.flush();
    expect(calls).toHaveLength(1);

    // 46 more hits (total suppressed reaches 50) -> early flush triggers 2nd call with count 50
    for (let i = 0; i < 46; i += 1) {
      reportSecurityAlert(envWithHook, ctx.waitUntil, {
        workerName: "mcp-credit-gateway",
        severity: "P1",
        reasonCode: "blocked_file_url",
        route: "/mcp",
        requestMeta: { ip: "198.51.100.1" },
      });
    }
    await ctx.flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.rawBody).toContain("50");

    // 3 suppressed hits, then advance > 60s -> next hit sends and carries suppressed count 3
    for (let i = 0; i < 3; i += 1) {
      reportSecurityAlert(envWithHook, ctx.waitUntil, {
        workerName: "mcp-credit-gateway",
        severity: "P1",
        reasonCode: "blocked_file_url",
        route: "/mcp",
        requestMeta: { ip: "198.51.100.1" },
      });
    }
    now += 61_000;
    reportSecurityAlert(envWithHook, ctx.waitUntil, {
      workerName: "mcp-credit-gateway",
      severity: "P1",
      reasonCode: "blocked_file_url",
      route: "/mcp",
      requestMeta: { ip: "198.51.100.1" },
    });
    await ctx.flush();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.rawBody).toContain("3");

    // Different IP or reasonCode sends immediately
    reportSecurityAlert(envWithHook, ctx.waitUntil, {
      workerName: "mcp-credit-gateway",
      severity: "P1",
      reasonCode: "blocked_file_url",
      route: "/mcp",
      requestMeta: { ip: "198.51.100.2" },
    });
    await ctx.flush();
    expect(calls).toHaveLength(4);

    // Config-fault key does NOT explode per IP
    for (let i = 0; i < 5; i += 1) {
      reportSecurityAlert(envWithHook, ctx.waitUntil, {
        workerName: "mcp-credit-gateway",
        severity: "P1",
        reasonCode: "gateway_misconfigured",
        scope: "config",
        route: "/mcp",
        requestMeta: { ip: `198.51.100.${100 + i}` },
      });
    }
    await ctx.flush();
    expect(calls).toHaveLength(5);

    // Global 30/min token bucket caps bursts of distinct IPs
    resetSecurityAlertStateForTest();
    now = 1_800_000_000_000;
    configureSecurityAlertForTest({ now: () => now });
    const burst = makeFeishuCapture();
    const ctxBurst = createMockCtx();
    for (let i = 0; i < 40; i += 1) {
      reportSecurityAlert(envWithHook, ctxBurst.waitUntil, {
        workerName: "mcp-credit-gateway",
        severity: "P1",
        reasonCode: "invalid_admin_token",
        route: "/v1/admin/keys",
        requestMeta: { ip: `198.51.100.${i}` },
      });
    }
    await ctxBurst.flush();
    expect(burst.calls).toHaveLength(30);

    // Advancing 60s refills global bucket
    now += 61_000;
    reportSecurityAlert(envWithHook, ctxBurst.waitUntil, {
      workerName: "mcp-credit-gateway",
      severity: "P1",
      reasonCode: "invalid_admin_token",
      route: "/v1/admin/keys",
      requestMeta: { ip: "198.51.100.250" },
    });
    await ctxBurst.flush();
    expect(burst.calls).toHaveLength(31);

    // Flush + global bucket exhaustion off-by-1 regression check:
    // Key A sends 1st hit (29 tokens left), suppresses 49 hits, then 29 other keys drain bucket to 0.
    // 50th suppressed hit on Key A tries to flush while bucket=0 -> must record exactly 50 (not 51).
    resetSecurityAlertStateForTest();
    now = 1_900_000_000_000;
    configureSecurityAlertForTest({ now: () => now });
    const offByOne = makeFeishuCapture();
    const ctxOff = createMockCtx();
    reportSecurityAlert(envWithHook, ctxOff.waitUntil, {
      workerName: "mcp-credit-gateway",
      severity: "P1",
      reasonCode: "blocked_file_url",
      route: "/mcp",
      requestMeta: { ip: "198.51.100.200" },
    });
    for (let i = 0; i < 49; i += 1) {
      reportSecurityAlert(envWithHook, ctxOff.waitUntil, {
        workerName: "mcp-credit-gateway",
        severity: "P1",
        reasonCode: "blocked_file_url",
        route: "/mcp",
        requestMeta: { ip: "198.51.100.200" },
      });
    }
    for (let i = 0; i < 29; i += 1) {
      reportSecurityAlert(envWithHook, ctxOff.waitUntil, {
        workerName: "mcp-credit-gateway",
        severity: "P1",
        reasonCode: "invalid_admin_token",
        route: "/v1/admin/keys",
        requestMeta: { ip: `198.51.100.${i + 1}` },
      });
    }
    // Bucket now at 0. 50th suppressed hit attempts flush and is dropped by global cap.
    const flushedWhileEmpty = reportSecurityAlert(envWithHook, ctxOff.waitUntil, {
      workerName: "mcp-credit-gateway",
      severity: "P1",
      reasonCode: "blocked_file_url",
      route: "/mcp",
      requestMeta: { ip: "198.51.100.200" },
    });
    expect(flushedWhileEmpty).toBe(false);
    await ctxOff.flush();
    expect(offByOne.calls).toHaveLength(30);

    // Advance past 60s window so bucket refills; next hit carries exact suppressed count 50 (not 51).
    now += 61_000;
    reportSecurityAlert(envWithHook, ctxOff.waitUntil, {
      workerName: "mcp-credit-gateway",
      severity: "P1",
      reasonCode: "blocked_file_url",
      route: "/mcp",
      requestMeta: { ip: "198.51.100.200" },
    });
    await ctxOff.flush();
    expect(offByOne.calls).toHaveLength(31);
    expect(offByOne.calls[30]!.rawBody).toContain("已折叠 50 次重复拦截");
  });

  it("5. fails open on Feishu 500, business code!=0, network error, and timeout with zero console.error", async () => {
    expect(SECURITY_ALERT_TIMEOUT_MS).toBe(2_000);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const failureModes: Array<{
      name: string;
      responder: (url: string, init: RequestInit) => Response | Promise<Response>;
      timeoutMs?: number;
    }> = [
      { name: "http-500", responder: () => new Response("feishu down", { status: 500 }) },
      { name: "biz-error", responder: () => Response.json({ code: 19021, msg: "sign match fail" }) },
      {
        name: "network-error",
        responder: () => {
          throw new TypeError("network down");
        },
      },
      {
        name: "timeout-abort",
        timeoutMs: 30,
        responder: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      },
    ];

    for (const mode of failureModes) {
      resetSecurityAlertStateForTest();
      if (mode.timeoutMs) configureSecurityAlertForTest({ timeoutMs: mode.timeoutMs });
      makeFeishuCapture(mode.responder);
      const ctx = createMockCtx();

      const res = await worker.fetch(
        new Request("https://gateway.test/v1/admin/ledger", {
          headers: { "x-admin-token": "wrong", "cf-connecting-ip": "198.51.100.90" },
        }),
        alertEnv(),
        ctx.ctx,
      );
      expect(res.status, mode.name).toBe(401);
      const bodyText = await res.text();
      expect(bodyText, mode.name).toBe(JSON.stringify({ ok: false, error: "invalid_admin_token" }));
      expect(bodyText.toLowerCase()).not.toContain("feishu");
      expect(bodyText.toLowerCase()).not.toContain("webhook");

      await expect(ctx.flush()).resolves.toBeUndefined();
    }

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(4);
    for (const call of warnSpy.mock.calls) {
      expect(String(call[0])).toContain("Failed to send Feishu alert");
    }
  });

  it("6. stays silent with zero fetch when webhook is unset, disabled, or non-Feishu host", async () => {
    const { calls } = makeFeishuCapture();
    const disabledEnvs: Array<Partial<Env>> = [
      { FEISHU_SECURITY_WEBHOOK_URL: undefined, FEISHU_ALERT_WEBHOOK: undefined },
      { FEISHU_SECURITY_WEBHOOK_URL: "" },
      { FEISHU_SECURITY_WEBHOOK_URL: "off" },
      { FEISHU_SECURITY_WEBHOOK_URL: FEISHU_HOOK, FEISHU_ALERT_ENABLED: "0" },
      { FEISHU_SECURITY_WEBHOOK_URL: FEISHU_HOOK, FEISHU_ALERT_ENABLED: "false" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://evil.example.com/hook/123" },
      { FEISHU_SECURITY_WEBHOOK_URL: "http://open.feishu.cn/open-apis/bot/v2/hook/123" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://open.feishu.cn:8443/open-apis/bot/v2/hook/123" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://open.feishu.cn/other/path/123" },
      { FEISHU_SECURITY_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/" },
      { FEISHU_SECURITY_WEBHOOK_URL: "off", FEISHU_ALERT_WEBHOOK: FEISHU_HOOK },
    ];

    for (const envPatch of disabledEnvs) {
      const ctx = createMockCtx();
      const res = await worker.fetch(
        new Request("https://gateway.test/v1/admin/ledger", {
          headers: { "x-admin-token": "wrong" },
        }),
        { ...baseEnv, ...envPatch } as Env,
        ctx.ctx,
      );
      expect(res.status).toBe(401);
      await ctx.flush();
    }
    expect(calls).toHaveLength(0);

    // Empty-string primary env vars safely fall back to FEISHU_ALERT_WEBHOOK / FEISHU_ALERT_SECRET,
    // and default port :443 on open.larksuite.com with valid hook path is accepted.
    resetSecurityAlertStateForTest();
    const fallbackCap = makeFeishuCapture();
    const ctxFallback = createMockCtx();
    const larkHook = "https://open.larksuite.com:443/open-apis/bot/v2/hook/lark_token_ok";
    const sent = reportSecurityAlert(
      {
        FEISHU_SECURITY_WEBHOOK_URL: "   ",
        FEISHU_ALERT_WEBHOOK: larkHook,
        FEISHU_SECURITY_WEBHOOK_SECRET: "",
        FEISHU_ALERT_SECRET: FEISHU_SECRET,
      },
      ctxFallback.waitUntil,
      {
        workerName: "mcp-credit-gateway",
        severity: "P1",
        reasonCode: "invalid_admin_token",
        route: "/v1/admin/keys",
        requestMeta: { ip: "198.51.100.222" },
      },
    );
    expect(sent).toBe(true);
    await ctxFallback.flush();
    expect(fallbackCap.calls).toHaveLength(1);
    expect(fallbackCap.calls[0]!.url).toBe("https://open.larksuite.com/open-apis/bot/v2/hook/lark_token_ok");
    expect(typeof fallbackCap.calls[0]!.body.sign).toBe("string");
  });

  it("8. forwards /mcp requestMeta through chargeCredits to UserLock.handle", async () => {
    const mintRes = await worker.fetch(
      new Request("https://gateway.test/v1/admin/keys", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-admin-token": baseEnv.ADMIN_TOKEN,
        },
        body: JSON.stringify({
          usa_user_id: "user_mcp_meta_check",
          from_app: "imgkit",
          ticket: "ticket_mcp_meta_12345678",
          email_masked: null,
        }),
      }),
      baseEnv,
      createMockCtx().ctx,
    );
    expect(mintRes.status).toBe(200);
    const { key } = (await mintRes.json()) as { id: string; key: string };

    const handleMock = vi.fn(async () => ({
      status: 200,
      body: { ok: true, charged: 1, balance_after: 9, charge_id: "ch_mcp_meta" },
    }));
    const envWithMockLock = {
      ...baseEnv,
      USER_LOCK: {
        getByName: () => ({ handle: handleMock }),
      },
    } as unknown as Env;

    const meta = {
      ip: "198.51.100.88",
      country: "US",
      colo: "SJC",
      rayId: "ray-mcp-meta-1",
      method: "POST",
      path: "/mcp",
      ua: "McpClient/1.0",
    };

    const result = await chargeCredits(envWithMockLock, {
      bearer: key,
      cost: 1,
      tool: "convert_to_markdown",
      ref: "job_mcp_meta_1",
      requestMeta: meta,
    });
    expect(result.chargeId).toBe("ch_mcp_meta");
    expect(handleMock).toHaveBeenCalledTimes(1);
    expect((handleMock.mock.calls[0] as unknown[])[2]).toEqual(meta);
  });

  it("7. sends zero Feishu alerts on normal requests and non-security business errors (noise suppression)", async () => {
    const { calls } = makeFeishuCapture();
    const ctx = createMockCtx();
    const envWithHook = alertEnv();

    // Public routes
    await worker.fetch(new Request("https://gateway.test/"), envWithHook, ctx.ctx);
    await worker.fetch(new Request("https://gateway.test/privacy"), envWithHook, ctx.ctx);
    await worker.fetch(new Request("https://gateway.test/readme"), envWithHook, ctx.ctx);
    await worker.fetch(
      new Request("https://gateway.test/mcp", { method: "OPTIONS" }),
      envWithHook,
      ctx.ctx,
    );
    for (const method of ["initialize", "tools/list", "ping"]) {
      await worker.fetch(
        new Request("https://gateway.test/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
        }),
        { ...envWithHook, MCP_TRANSMONKEY_UPSTREAM: undefined, MCP_MARKANY_UPSTREAM: undefined } as Env,
        ctx.ctx,
      );
    }

    // Single ordinary API key error on /v1/me and missing Bearer on /mcp tools/call
    const badKeyRes = await worker.fetch(
      new Request("https://gateway.test/v1/me", {
        headers: { authorization: "Bearer sk_live_nonexistent_0000" },
      }),
      envWithHook,
      ctx.ctx,
    );
    expect(badKeyRes.status).toBe(401);

    const noBearerMcp = await worker.fetch(
      new Request("https://gateway.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "convert_to_markdown", arguments: { files: ["https://files.example.com/a.pdf"] } },
        }),
      }),
      envWithHook,
      ctx.ctx,
    );
    expect(noBearerMcp.status).toBe(401);

    // 402 insufficient_credits, .docx unsupported_file_type, file_too_large (413), invalid_arguments, benign URL typo
    const localNoisy = makeMcpContext({
      waitUntil: ctx.waitUntil,
      upstreamFetch: async (_url, init) => {
        if (init.method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: { "content-type": "application/pdf", "content-length": String(50 * 1024 * 1024) },
          });
        }
        return Response.json({ code: 0, data: {} });
      },
      charge: async () => {
        throw new AppError(402, "insufficient_credits", "Insufficient credits.");
      },
    });
    // file_too_large (413)
    const tooLarge = await handleMcpBody(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "convert_to_markdown", arguments: { files: ["https://files.example.com/big.pdf"] } },
      },
      localNoisy.context,
    );
    expect((tooLarge.body as any).result.structuredContent.error.code).toBe("file_too_large");

    // 402 insufficient_credits
    const local402 = makeMcpContext({
      waitUntil: ctx.waitUntil,
      upstreamFetch: async () =>
        new Response(null, { status: 200, headers: { "content-type": "application/pdf", "content-length": "1024" } }),
      charge: async () => {
        throw new AppError(402, "insufficient_credits", "Insufficient credits.");
      },
    });
    const res402 = await handleMcpBody(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "convert_to_markdown", arguments: { files: ["https://files.example.com/ok.pdf"] } },
      },
      local402.context,
    );
    expect((res402.body as any).result.structuredContent.error.code).toBe("insufficient_credits");

    // .docx unsupported_file_type, invalid_arguments, benign URL typo
    for (const args of [
      { files: ["https://files.example.com/a.docx"] },
      { files: ["https://files.example.com/a.pdf"], unknown_param: 1 },
      { files: ["not-a-valid-url"] },
    ]) {
      const out = await handleMcpBody(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "convert_to_markdown", arguments: args },
        },
        local402.context,
      );
      expect((out.body as any).result.isError).toBe(true);
    }

    // Legitimate successful tool call
    const localOk = makeMcpContext({
      waitUntil: ctx.waitUntil,
      upstreamFetch: async (url, init) => {
        if (init.method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: { "content-type": "application/pdf", "content-length": "1024" },
          });
        }
        if (url.endsWith("/create")) {
          return Response.json({ code: 0, data: { task_id: "t_ok", backend: "pipeline" } });
        }
        return Response.json({
          code: 0,
          data: {
            task_id: "t_ok",
            status: 10,
            results: { "ok.pdf": { md_content: "# OK" } },
          },
        });
      },
    });
    const okRes = await handleMcpBody(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "convert_to_markdown", arguments: { files: ["https://files.example.com/ok.pdf"] } },
      },
      localOk.context,
    );
    expect((okRes.body as any).result.isError).toBe(false);

    await ctx.flush();
    expect(calls).toHaveLength(0);
  });
});
