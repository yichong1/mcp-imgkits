import { createMcpHandler } from "agents/mcp/server";
import { headerValue, parseBearer, verifyGatewayRequest, type GatewayAuthResult } from "./auth";
import {
  GATEWAY_ACCESS_CHANNEL,
  MCP_ROUTE,
  SERVICE_NAME,
  SERVICE_VERSION,
  costFor,
  directMcpAllowed,
} from "./config";
import type { Env } from "./env";
import {
  bindWaitUntil,
  extractRequestMeta,
  reportSecurityAlert,
  type SecurityRequestMeta,
  type WaitUntilFn,
} from "./security-alert";
import { createTextUtilsServer } from "./server";

const PRIVACY_SHORT =
  "Text is processed in-memory only and not stored; do not send secrets. Calls are metered.";

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, X-Access-Channel, X-Mcp-Charge-Id, X-Gateway-Shared-Secret",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "mcp-session-id",
  "access-control-max-age": "86400",
};

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extraHeaders },
  });
}

function authError(result: Extract<GatewayAuthResult, { ok: false }>): Response {
  const extra: Record<string, string> =
    result.status === 401 ? { "www-authenticate": 'Bearer realm="mcp-text-utils"' } : {};
  return jsonResponse(
    { ok: false, error: { code: result.code, message: result.message } },
    result.status,
    extra,
  );
}

const PUBLIC_MCP_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "notifications/cancelled",
  "tools/list",
  "ping",
]);

function isPublicMcpMethod(method: string): boolean {
  return PUBLIC_MCP_METHODS.has(method) || method.startsWith("notifications/");
}

interface McpBodyInspection {
  parsed: boolean;
  allPublic: boolean;
}

async function inspectMcpBody(request: Request): Promise<McpBodyInspection> {
  let text: string;
  try {
    text = await request.clone().text();
  } catch {
    return { parsed: false, allPublic: false };
  }
  if (!text.trim()) return { parsed: false, allPublic: false };

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { parsed: false, allPublic: false };
  }

  const items = Array.isArray(body) ? body : [body];
  if (items.length === 0) return { parsed: true, allPublic: false };

  for (const item of items) {
    if (
      typeof item !== "object" ||
      item === null ||
      !("method" in item) ||
      typeof (item as { method?: unknown }).method !== "string"
    ) {
      return { parsed: true, allPublic: false };
    }
    if (!isPublicMcpMethod((item as { method: string }).method)) {
      return { parsed: true, allPublic: false };
    }
  }
  return { parsed: true, allPublic: true };
}

export interface McpAuthContext {
  authToken: string;
  chargeId?: string;
  accessChannel?: string;
  waitUntil?: WaitUntilFn;
  requestMeta?: SecurityRequestMeta;
}

export function createHandler(env: Env, auth: McpAuthContext) {
  return createMcpHandler(() => createTextUtilsServer({ env, ...auth }), {
    route: MCP_ROUTE,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const waitUntil = bindWaitUntil(ctx);
    const requestMeta = extractRequestMeta(request);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return jsonResponse({
        ok: true,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        mcp_endpoint: MCP_ROUTE,
        transport: "Streamable HTTP (stateless)",
        workers_dev_only: true,
        upstream_configured: false,
        billing: "gateway-only",
        billing_note:
          "mcp-credit-gateway deducts credits before forwarding; this Worker never calls a charge endpoint.",
        direct_mcp_allowed: directMcpAllowed(env),
        auth_note:
          "initialize/tools.list/ping public; tools/call requires verified mcp-credit-gateway (X-Gateway-Shared-Secret + X-Access-Channel + Bearer)",
        gateway: {
          public_endpoint: "https://mcp.imgkits.com/mcp",
          required_channel: GATEWAY_ACCESS_CHANNEL,
          shared_secret_configured: Boolean(env.GATEWAY_SHARED_SECRET?.trim()),
        },
        tools: {
          convert_text_style: {
            cost: costFor(env, "convert_text_style"),
            type: "sync",
            note: "pure algorithm; modes: morse|binary|old_english|fancy|upper|lower|title|reverse",
          },
          count_text: {
            cost: costFor(env, "count_text"),
            type: "sync",
            note: "chars/words/lines/bytes; pure algorithm",
          },
          deferred: ["bank_statement_parse"],
        },
        privacy_policy: PRIVACY_SHORT,
        privacy: "https://mcp.imgkits.com",
        api_keys: "https://mcp.imgkits.com",
        auth: "Authorization: Bearer sk_live_... via mcp-credit-gateway (issued on mcp.imgkits.com)",
      });
    }

    if (url.pathname !== MCP_ROUTE) {
      return jsonResponse({ ok: false, error: { code: "not_found", message: "Not found" } }, 404);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 200, headers: CORS_HEADERS });
    }

    const token = parseBearer(request.headers.get("authorization"));
    const chargeId = headerValue(request, "x-mcp-charge-id");
    const accessChannel = headerValue(request, "x-access-channel");

    if (request.method === "POST") {
      const inspection = await inspectMcpBody(request);
      if (inspection.allPublic) {
        const handler = createHandler(env, {
          authToken: token ?? "",
          ...(chargeId ? { chargeId } : {}),
          ...(accessChannel ? { accessChannel } : {}),
          waitUntil,
          requestMeta,
        });
        return handler(request, env, ctx);
      }
    }

    const auth = await verifyGatewayRequest(request, env);
    if (!auth.ok) {
      reportSecurityAlert(env, waitUntil, {
        workerName: SERVICE_NAME,
        severity: "P1",
        reasonCode: auth.alertReason,
        scope: auth.alertScope,
        route: url.pathname,
        detail: auth.message,
        requestMeta,
      });
      return authError(auth);
    }

    const handler = createHandler(env, {
      authToken: auth.authToken,
      ...(auth.chargeId ? { chargeId: auth.chargeId } : {}),
      accessChannel: auth.accessChannel,
      waitUntil,
      requestMeta,
    });
    return handler(request, env, ctx);
  },
};
