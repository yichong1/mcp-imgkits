import type { SecurityAlertEnv, SecurityRequestMeta, WaitUntilFn } from "./security-alert";

/**
 * Bindings and vars this Worker expects.
 *
 * `UPSTREAM_API_TOKEN` is a Worker secret. It is a newly issued
 * server-to-server token and must never be a key copied out of a frontend
 * bundle or another business repo.
 *
 * `GATEWAY_SHARED_SECRET` is required. Every non-public `/mcp` request fails
 * closed unless `X-Gateway-Shared-Secret` matches in constant time and
 * `X-Access-Channel` equals `mcp-gateway`.
 */
export interface Env extends SecurityAlertEnv {
  UPSTREAM_API_TOKEN?: string;
  GATEWAY_SHARED_SECRET?: string;

  /**
   * Deprecated: kept for env compatibility only. Direct unauthenticated MCP
   * execution is permanently disabled and cannot be re-enabled via this var.
   */
  ALLOW_DIRECT_MCP?: string;

  TRANSLATE_TEXT_BASE_URL?: string;
  DOC_TRANSLATE_BASE_URL?: string;
  IMAGE_TRANSLATE_BASE_URL?: string;

  UPSTREAM_TIMEOUT_MS?: string;
  JOB_POLL_INTERVAL_MS?: string;

  COST_TRANSLATE_TEXT?: string;
  COST_TRANSLATE_DOCUMENT?: string;
  COST_TRANSLATE_IMAGE?: string;
  COST_TRANSLATE_SUBTITLE?: string;
  COST_DETECT_LANGUAGE?: string;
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
