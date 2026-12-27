export const SECURITY_ALERT_TIMEOUT_MS = 2_000;
export const SECURITY_ALERT_WINDOW_MS = 60_000;
export const SECURITY_ALERT_FLUSH_THRESHOLD = 50;
export const SECURITY_ALERT_MAX_KEYS = 500;
export const SECURITY_ALERT_GLOBAL_MAX_PER_MIN = 30;

export interface SecurityAlertEnv {
  FEISHU_SECURITY_WEBHOOK_URL?: string;
  FEISHU_ALERT_WEBHOOK?: string;
  FEISHU_SECURITY_WEBHOOK_SECRET?: string;
  FEISHU_ALERT_SECRET?: string;
  FEISHU_ALERT_ENABLED?: string;
}

export interface SecurityRequestMeta {
  ip: string;
  country: string;
  colo: string;
  rayId: string;
  method: string;
  path: string;
  ua: string;
}

export type SecuritySeverity = "P1" | "P2";

export type WaitUntilFn = (promise: Promise<unknown>) => void;

export interface SecurityAlertEvent {
  workerName: string;
  severity: SecuritySeverity;
  reasonCode: string;
  route: string;
  tool?: string;
  detail?: string;
  sample?: string;
  scope?: "request" | "config";
  requestMeta?: Partial<SecurityRequestMeta>;
}

interface RateLimitEntry {
  lastSentAt: number;
  suppressed: number;
}

interface TestConfig {
  allowAnyWebhookUrl?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const DISABLED_VALUES = new Set(["0", "false", "off", "disabled", "none"]);

const CONFIG_REASON_CODES = new Set([
  "misconfigured",
  "gateway_misconfigured",
  "gateway_auth_not_configured",
]);

const ALLOWED_WEBHOOK_HOSTS = new Set(["open.feishu.cn", "open.larksuite.com"]);
const ALLOWED_WEBHOOK_PATH_RE = /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+\/?$/;

const SENSITIVE_QUERY_RE =
  /([?&;#\s])(token|access_token|id_token|refresh_token|security_token|security-token|session_token|sessiontoken|key|api_key|apikey|secret|sig|sign|signature|policy|credential|auth|authorization|password|passwd|pwd|ticket|cookie|session|session_id|ossaccesskeyid|awsaccesskeyid|q-signature|q-ak|q-sign-time|q-key-time|x-amz-[a-z0-9_-]+|x-oss-[a-z0-9_-]+|x-cos-[a-z0-9_-]+|x-goog-[a-z0-9_-]+|x-admin-token|x-gateway-shared-secret|x-rapidapi-proxy-secret)=([^&#\s\r\n]+)/gi;

const SENSITIVE_HEADER_RE =
  /\b(x-gateway-shared-secret|x-admin-token|x-rapidapi-proxy-secret|cookie)\s*[:=]\s*[^\s,;]+/gi;

const textEncoder = new TextEncoder();

const rateLimitState = new Map<string, RateLimitEntry>();
let globalTokens = SECURITY_ALERT_GLOBAL_MAX_PER_MIN;
let globalLastRefillAt: number | null = null;
let testConfig: TestConfig = {};

export function configureSecurityAlertForTest(config: TestConfig): void {
  testConfig = { ...testConfig, ...config };
}

export function resetSecurityAlertStateForTest(): void {
  rateLimitState.clear();
  globalTokens = SECURITY_ALERT_GLOBAL_MAX_PER_MIN;
  globalLastRefillAt = null;
  testConfig = {};
}

export function bindWaitUntil(
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void } | null,
): WaitUntilFn | undefined {
  if (!ctx || typeof ctx.waitUntil !== "function") return undefined;
  return (promise: Promise<unknown>) => {
    ctx.waitUntil!(promise);
  };
}

export function extractRequestMeta(request: Request): SecurityRequestMeta {
  const cf = (request as Request & { cf?: { country?: string; colo?: string } }).cf;
  const ip =
    request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  const country = cf?.country?.trim() || request.headers.get("cf-ipcountry")?.trim() || "unknown";
  const colo = cf?.colo?.trim() || "unknown";
  const rayId = request.headers.get("cf-ray")?.trim() || "n/a";
  let path = "/";
  try {
    path = new URL(request.url).pathname;
  } catch {
    path = "/";
  }
  const ua = sanitizeSample(request.headers.get("user-agent") ?? "", 120);
  return { ip, country, colo, rayId, method: request.method, path, ua };
}

export function sanitizeSample(
  raw: string,
  maxLen = 200,
  extraSecrets: Array<string | undefined> = [],
): string {
  if (!raw) return "";
  let out = String(raw);

  for (const secret of extraSecrets) {
    const trimmed = secret?.trim();
    if (!trimmed || trimmed.length < 4) continue;
    out = out.split(trimmed).join("[redacted]");
  }

  // Redact Feishu/Lark webhook hook tokens.
  out = out.replace(/\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+/gi, "/open-apis/bot/v2/hook/[redacted]");
  out = out.replace(/\/hook\/[A-Za-z0-9_-]+/gi, "/hook/[redacted]");

  // Redact URL userinfo including malformed multi-@ or backslash variants
  // (e.g. scheme://user:p@ss@host, scheme://user:pass\@host -> scheme://[redacted]@host).
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s?#\r\n]+)@/g, "$1[redacted]@");

  // Redact sensitive query/fragment parameters (incl. cloud presigned URL params).
  out = out.replace(SENSITIVE_QUERY_RE, "$1$2=[redacted]");

  // Redact API keys, Bearer/Basic/Digest tokens, and sensitive header values.
  out = out.replace(/\bsk_live_[A-Za-z0-9_-]+/gi, "sk_live_[redacted]");
  out = out.replace(/\b(Bearer|Basic|Digest)\s+[^\s,;]+/gi, "$1 [redacted]");
  out = out.replace(
    /\b(authorization)\s*[:=]\s*(?:(?:Bearer|Basic|Digest|Token|ApiKey)\s+)?[^\s,;]+/gi,
    "$1: [redacted]",
  );
  out = out.replace(SENSITIVE_HEADER_RE, "$1: [redacted]");

  // Escape control characters to prevent log/card newline injection.
  out = out.replace(/[\u0000-\u001F\u007F]/g, (ch) => {
    if (ch === "\r") return "\\r";
    if (ch === "\n") return "\\n";
    if (ch === "\t") return "\\t";
    return `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
  });

  // Neutralize backticks so inline-code spans in lark_md cannot be broken out of.
  out = out.replace(/`/g, "'");

  if (out.length > maxLen) {
    out = `${out.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return out;
}

export async function computeFeishuSign(secret: string, timestampSec: number): Promise<string> {
  const keyBytes = textEncoder.encode(`${timestampSec}\n${secret}`);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", cryptoKey, new Uint8Array());
  const bytes = new Uint8Array(sigBuffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function isAlertEnabled(env: SecurityAlertEnv): boolean {
  const flag = env.FEISHU_ALERT_ENABLED?.trim().toLowerCase();
  if (flag && DISABLED_VALUES.has(flag)) return false;
  return true;
}

function resolveWebhookUrl(env: SecurityAlertEnv): string | null {
  const primary = env.FEISHU_SECURITY_WEBHOOK_URL?.trim();
  const raw = primary || env.FEISHU_ALERT_WEBHOOK?.trim() || "";
  if (!raw || DISABLED_VALUES.has(raw.toLowerCase())) return null;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;

  if (testConfig.allowAnyWebhookUrl) {
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  }

  const host = parsed.hostname.toLowerCase();
  const validPort = !parsed.port || parsed.port === "443";
  if (
    parsed.protocol !== "https:" ||
    !ALLOWED_WEBHOOK_HOSTS.has(host) ||
    !validPort ||
    !ALLOWED_WEBHOOK_PATH_RE.test(parsed.pathname)
  ) {
    return null;
  }
  return parsed.toString();
}

function resolveWebhookSecret(env: SecurityAlertEnv): string | undefined {
  const secret = env.FEISHU_SECURITY_WEBHOOK_SECRET?.trim() || env.FEISHU_ALERT_SECRET?.trim() || "";
  return secret || undefined;
}

function currentNow(): number {
  return testConfig.now ? testConfig.now() : Date.now();
}

function consumeGlobalToken(now: number): boolean {
  if (globalLastRefillAt === null) {
    globalLastRefillAt = now;
    globalTokens = SECURITY_ALERT_GLOBAL_MAX_PER_MIN;
  } else if (now > globalLastRefillAt) {
    const elapsed = now - globalLastRefillAt;
    const refill = (elapsed / SECURITY_ALERT_WINDOW_MS) * SECURITY_ALERT_GLOBAL_MAX_PER_MIN;
    globalTokens = Math.min(SECURITY_ALERT_GLOBAL_MAX_PER_MIN, globalTokens + refill);
    globalLastRefillAt = now;
  }
  if (globalTokens < 1) return false;
  globalTokens -= 1;
  return true;
}

function formatShanghaiTime(nowMs: number): string {
  const shanghai = new Date(nowMs + 8 * 60 * 60 * 1000);
  return `${shanghai.toISOString().replace("T", " ").slice(0, 19)} CST (+08:00)`;
}

function createTimeoutSignal(ms: number): { signal: AbortSignal; cleanup: () => void } {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(ms), cleanup: () => undefined };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("Feishu security alert request timed out"));
  }, ms);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

function buildInteractiveCard(
  event: SecurityAlertEvent,
  suppressedCount: number,
  nowMs: number,
  extraSecrets: Array<string | undefined>,
): Record<string, unknown> {
  const meta = event.requestMeta ?? {};
  const workerName = sanitizeSample(event.workerName, 80, extraSecrets);
  const reasonCode = sanitizeSample(event.reasonCode, 80, extraSecrets);
  const route = sanitizeSample(event.route || meta.path || "/", 120, extraSecrets);
  const tool = event.tool ? sanitizeSample(event.tool, 80, extraSecrets) : "";
  const detail = event.detail ? sanitizeSample(event.detail, 200, extraSecrets) : "";
  const sample = event.sample ? sanitizeSample(event.sample, 200, extraSecrets) : "";
  const ip = sanitizeSample(meta.ip ?? "unknown", 64, extraSecrets);
  const country = sanitizeSample(meta.country ?? "unknown", 32, extraSecrets);
  const colo = sanitizeSample(meta.colo ?? "unknown", 32, extraSecrets);
  const rayId = sanitizeSample(meta.rayId ?? "n/a", 64, extraSecrets);
  const ua = sanitizeSample(meta.ua ?? "", 120, extraSecrets) || "n/a";

  const lines: string[] = [
    `**级别**: ${event.severity}`,
    `**Worker**: \`${workerName}\``,
    `**原因码**: \`${reasonCode}\`${detail ? ` (${detail})` : ""}`,
    `**路由 / 工具**: \`${route}\`${tool ? ` / \`${tool}\`` : ""}`,
    `**来源 IP / Country / Colo**: \`${ip}\` / \`${country}\` / \`${colo}\``,
    `**CF-Ray**: \`${rayId}\``,
  ];
  if (sample) {
    lines.push(`**脱敏样本**: \`${sample}\``);
  }
  lines.push(`**User-Agent**: \`${ua}\``);
  lines.push(
    `**折叠统计**: ${suppressedCount > 0 ? `已折叠 ${suppressedCount} 次重复拦截` : "0 次折叠（首次触发）"}`,
  );
  lines.push(`**时间**: ${formatShanghaiTime(nowMs)}`);

  const headerIcon = event.severity === "P1" ? "🚨" : "⚠️";
  return {
    msg_type: "interactive",
    card: {
      header: {
        template: event.severity === "P1" ? "red" : "orange",
        title: {
          tag: "plain_text",
          content: `${headerIcon} 安全拦截 [${workerName}] ${reasonCode}`,
        },
      },
      elements: [
        {
          tag: "div",
          text: {
            tag: "lark_md",
            content: lines.join("\n"),
          },
        },
      ],
    },
  };
}

async function postFeishuFailOpen(params: {
  webhookUrl: string;
  webhookSecret?: string;
  cardPayload: Record<string, unknown>;
  nowMs: number;
}): Promise<void> {
  const timeoutMs = testConfig.timeoutMs ?? SECURITY_ALERT_TIMEOUT_MS;
  const { signal, cleanup } = createTimeoutSignal(timeoutMs);
  try {
    let payload: Record<string, unknown> = params.cardPayload;
    if (params.webhookSecret) {
      const timestampSec = Math.floor(params.nowMs / 1000);
      const sign = await computeFeishuSign(params.webhookSecret, timestampSec);
      payload = {
        timestamp: String(timestampSec),
        sign,
        ...params.cardPayload,
      };
    }

    const fetchFn = testConfig.fetchImpl ?? globalThis.fetch;
    const response = await fetchFn(params.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      console.warn("[security-alert] Failed to send Feishu alert:", `HTTP ${response.status}`);
      return;
    }

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const ok =
      body !== null &&
      typeof body === "object" &&
      (body.code === 0 || body.StatusCode === 0);
    if (!ok) {
      const feishuCode =
        body && typeof body === "object" ? String(body.code ?? body.StatusCode ?? "unknown") : "invalid_json";
      console.warn("[security-alert] Failed to send Feishu alert:", `code=${feishuCode}`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.name : "unknown_error";
    console.warn("[security-alert] Failed to send Feishu alert:", reason);
  } finally {
    cleanup();
  }
}

/**
 * Non-blocking, fail-open, rate-limited security alert reporter for Feishu.
 * Never awaits the outbound webhook on the caller's request path.
 */
export function reportSecurityAlert(
  env: SecurityAlertEnv | undefined,
  waitUntil: WaitUntilFn | undefined,
  event: SecurityAlertEvent,
): boolean {
  if (!env || !isAlertEnabled(env)) return false;
  const webhookUrl = resolveWebhookUrl(env);
  if (!webhookUrl) return false;
  const webhookSecret = resolveWebhookSecret(env);

  const nowMs = currentNow();
  const isConfigScope = event.scope === "config" || CONFIG_REASON_CODES.has(event.reasonCode);
  const ip = event.requestMeta?.ip || "unknown";
  const route = event.route || event.requestMeta?.path || "/";
  const dedupeKey = isConfigScope
    ? `${event.workerName}|config|${event.reasonCode}`
    : `${event.workerName}|${ip}|${route}|${event.reasonCode}`;

  const existing = rateLimitState.get(dedupeKey);
  let suppressedCount = 0;
  let prevState: RateLimitEntry | null = null;

  if (!existing) {
    if (rateLimitState.size >= SECURITY_ALERT_MAX_KEYS) {
      const oldestKey = rateLimitState.keys().next().value;
      if (oldestKey !== undefined) rateLimitState.delete(oldestKey);
    }
    rateLimitState.set(dedupeKey, { lastSentAt: nowMs, suppressed: 0 });
  } else if (nowMs - existing.lastSentAt >= SECURITY_ALERT_WINDOW_MS) {
    prevState = { lastSentAt: existing.lastSentAt, suppressed: existing.suppressed };
    suppressedCount = existing.suppressed;
    existing.lastSentAt = nowMs;
    existing.suppressed = 0;
  } else {
    prevState = { lastSentAt: existing.lastSentAt, suppressed: existing.suppressed };
    existing.suppressed += 1;
    if (existing.suppressed >= SECURITY_ALERT_FLUSH_THRESHOLD) {
      suppressedCount = existing.suppressed;
      existing.lastSentAt = nowMs;
      existing.suppressed = 0;
    } else {
      return false;
    }
  }

  if (!consumeGlobalToken(nowMs)) {
    if (prevState) {
      rateLimitState.set(dedupeKey, {
        lastSentAt: prevState.lastSentAt,
        suppressed: prevState.suppressed + 1,
      });
    } else {
      rateLimitState.delete(dedupeKey);
    }
    return false;
  }

  const cardPayload = buildInteractiveCard(event, suppressedCount, nowMs, [
    webhookUrl,
    webhookSecret,
  ]);

  const promise = postFeishuFailOpen({
    webhookUrl,
    ...(webhookSecret ? { webhookSecret } : {}),
    cardPayload,
    nowMs,
  });

  if (typeof waitUntil === "function") {
    waitUntil(promise);
  } else {
    void promise;
  }
  return true;
}
