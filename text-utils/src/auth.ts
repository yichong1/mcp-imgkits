import { GATEWAY_ACCESS_CHANNEL } from "./config";

const textEncoder = new TextEncoder();

export interface GatewayAuthEnv {
  GATEWAY_SHARED_SECRET?: string;
}

export type GatewayAuthResult =
  | {
      ok: true;
      authToken: string;
      accessChannel: string;
      chargeId?: string;
    }
  | {
      ok: false;
      status: 401 | 403;
      code: "unauthorized" | "forbidden" | "gateway_auth_not_configured";
      message: string;
      alertReason:
        | "gateway_auth_not_configured"
        | "invalid_gateway_secret"
        | "invalid_access_channel"
        | "missing_gateway_bearer";
      alertScope: "config" | "request";
    };

export function parseBearer(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

export function headerValue(request: Request, name: string): string | undefined {
  const value = request.headers.get(name)?.trim();
  return value || undefined;
}

/**
 * Constant-time string comparison via SHA-256 digests so neither content nor
 * length leaks through early-exit timing.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
  ]);
  const left = new Uint8Array(digestA);
  const right = new Uint8Array(digestB);
  let diff = left.length ^ right.length;
  for (let i = 0; i < left.length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Fail-closed gateway authentication for non-public /mcp requests.
 *
 * - Never trusts caller-supplied `sk_live_` Bearer prefixes on their own.
 * - Requires GATEWAY_SHARED_SECRET to be configured on this Worker.
 * - Verifies `X-Gateway-Shared-Secret` in constant time.
 * - Requires `X-Access-Channel: mcp-gateway`.
 * - Requires a non-empty forwarded Bearer token from mcp-credit-gateway.
 * - Cannot be bypassed by ALLOW_DIRECT_MCP.
 */
export async function verifyGatewayRequest(
  request: Request,
  env: GatewayAuthEnv,
): Promise<GatewayAuthResult> {
  const sharedSecret = env.GATEWAY_SHARED_SECRET?.trim();
  if (!sharedSecret) {
    return {
      ok: false,
      status: 403,
      code: "gateway_auth_not_configured",
      message:
        "GATEWAY_SHARED_SECRET is not configured on this Worker. Direct MCP execution is disabled.",
      alertReason: "gateway_auth_not_configured",
      alertScope: "config",
    };
  }

  const providedSecret = headerValue(request, "x-gateway-shared-secret");
  if (!providedSecret || !(await timingSafeEqual(providedSecret, sharedSecret))) {
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      message:
        "Missing or invalid X-Gateway-Shared-Secret. Call this server through https://mcp.imgkits.com/mcp.",
      alertReason: "invalid_gateway_secret",
      alertScope: "request",
    };
  }

  const accessChannel = headerValue(request, "x-access-channel");
  if (accessChannel !== GATEWAY_ACCESS_CHANNEL) {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message:
        "Direct MCP access is disabled. Call this server through https://mcp.imgkits.com/mcp " +
        "(mcp-credit-gateway forwards with `X-Access-Channel: mcp-gateway`).",
      alertReason: "invalid_access_channel",
      alertScope: "request",
    };
  }

  const token = parseBearer(request.headers.get("authorization"));
  if (!token) {
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      message:
        "Missing Authorization header. Send `Authorization: Bearer ...` via mcp-credit-gateway.",
      alertReason: "missing_gateway_bearer",
      alertScope: "request",
    };
  }

  const chargeId = headerValue(request, "x-mcp-charge-id");
  return {
    ok: true,
    authToken: token,
    accessChannel,
    ...(chargeId ? { chargeId } : {}),
  };
}
