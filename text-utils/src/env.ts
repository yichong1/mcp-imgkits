import type { SecurityAlertEnv, SecurityRequestMeta, WaitUntilFn } from "./security-alert";

/**
 * Bindings and vars this Worker expects.
 *
 * Pure-algorithm text utils: no UPSTREAM secrets.
 * GATEWAY_SHARED_SECRET is required (fail-closed gateway auth).
 */
export interface Env extends SecurityAlertEnv {
  GATEWAY_SHARED_SECRET?: string;

  /**
   * Deprecated: kept for env compatibility only. Direct unauthenticated MCP
   * execution is permanently disabled and cannot be re-enabled via this var.
   */
  ALLOW_DIRECT_MCP?: string;

  COST_CONVERT_TEXT_STYLE?: string;
  COST_COUNT_TEXT?: string;
}

/** Per-request context handed to every tool implementation. */
export interface ToolContext {
  env: Env;
  /** The caller's `sk_live_...` token. Never persisted or logged. */
  authToken: string;
  /** Optional `X-Mcp-Charge-Id` forwarded by mcp-credit-gateway. */
  chargeId?: string;
  /** Optional `X-Access-Channel` (e.g. `mcp-gateway`). */
  accessChannel?: string;
  /** Optional Worker ExecutionContext.waitUntil hook for non-blocking security alerts. */
  waitUntil?: WaitUntilFn;
  /** Optional request metadata for security alert attribution. */
  requestMeta?: SecurityRequestMeta;
}
