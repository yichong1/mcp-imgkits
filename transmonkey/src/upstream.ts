import {
  MAX_UPSTREAM_TEXT_CHARS,
  MAX_UPSTREAM_TEXTS_PER_CALL,
  docBaseUrl,
  imageBaseUrl,
  jobPollIntervalMs,
  textBaseUrl,
  upstreamTimeoutMs,
} from "./config";
import type { Env } from "./env";
import { errorMessage, mapUpstreamHttpStatus, redactSecrets, UpstreamError, withSecurityMeta } from "./errors";

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

export function deepGet(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const part of path.split(".")) {
    const record = asRecord(current);
    if (!record || !(part in record)) return undefined;
    current = record[part];
  }
  return current;
}

function deepFindString(value: unknown, keys: string[], depth = 0): string | undefined {
  if (depth > 4) return undefined;
  const record = asRecord(value);
  if (record) {
    for (const key of keys) {
      const hit = record[key];
      if (typeof hit === "string" && hit.trim()) return hit;
      if (typeof hit === "number" && Number.isFinite(hit)) return String(hit);
    }
    for (const child of Object.values(record)) {
      const hit = deepFindString(child, keys, depth + 1);
      if (hit) return hit;
    }
  } else if (Array.isArray(value)) {
    for (const child of value) {
      const hit = deepFindString(child, keys, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

function upstreamRemark(payload: unknown): string | undefined {
  const record = asRecord(payload);
  if (!record) return undefined;
  for (const key of ["remark", "message", "msg", "error"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return redactSecrets(value.trim());
  }
  return undefined;
}

/**
 * ImgKits-style envelope: `{code:0,msg:"ok",data:...}`. Treat only explicit
 * failure signals as errors; unknown success shapes are passed through so an
 * upstream addition does not break the Worker.
 */
export function unwrapUpstream(payload: unknown): unknown {
  if (Array.isArray(payload)) return payload;
  const record = asRecord(payload);
  if (!record) return payload;

  const code = record.code;
  if (code !== undefined) {
    const numeric = typeof code === "number" ? code : Number(code);
    const failed =
      code === false ||
      code === 1 ||
      code === "1" ||
      (Number.isFinite(numeric) && (numeric < 0 || numeric >= 400));
    if (failed) {
      throw new UpstreamError(
        `Translation upstream rejected the request: ${upstreamRemark(record) ?? `code ${String(code)}`}`,
        undefined,
        "upstream_rejected",
        { upstream_code: code },
      );
    }
  }

  if (record.ok === false || record.success === false) {
    throw new UpstreamError(
      `Translation upstream rejected the request: ${upstreamRemark(record) ?? "unknown error"}`,
      undefined,
      "upstream_rejected",
    );
  }

  if (record.data !== undefined && record.data !== null) return record.data;
  if (record.result !== undefined && (code === 0 || code === "0" || code === 200 || code === "200")) {
    return record.result;
  }
  return record;
}

function translationValue(item: unknown): string | undefined {
  if (typeof item === "string") return item;
  const record = asRecord(item);
  if (!record) return undefined;
  for (const key of ["translated", "translation", "text", "content", "target", "value"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function collectArrays(value: unknown, out: unknown[][], depth = 0): void {
  if (depth > 4) return;
  if (Array.isArray(value)) {
    out.push(value);
    for (const item of value) {
      if (item !== null && typeof item === "object") collectArrays(item, out, depth + 1);
    }
    return;
  }
  const record = asRecord(value);
  if (record) {
    for (const child of Object.values(record)) {
      if (child !== null && typeof child === "object") collectArrays(child, out, depth + 1);
    }
  }
}

function mapTranslationArray(candidate: unknown[]): string[] | undefined {
  const mapped = candidate.map((item, fallbackIndex) => {
    const value = translationValue(item);
    if (value === undefined) return undefined;
    const record = asRecord(item);
    const rawIndex = record?.index;
    const index =
      typeof rawIndex === "number"
        ? rawIndex
        : typeof rawIndex === "string" && rawIndex.trim() !== "" && Number.isFinite(Number(rawIndex))
          ? Number(rawIndex)
          : undefined;
    return { value, index, fallbackIndex };
  });
  if (mapped.some((item) => item === undefined)) return undefined;

  const items = mapped as Array<{ value: string; index?: number; fallbackIndex: number }>;
  if (items.every((item) => item.index !== undefined)) {
    items.sort((a, b) => (a.index as number) - (b.index as number));
  }
  return items.map((item) => item.value);
}

/**
 * Pull the translated string array out of the various shapes returned by the
 * text endpoint (`{result:[{index,translated}]}`, `{result:[string]}`, or a
 * bare array).
 */
export function extractTranslations(payload: unknown, expected: number): string[] {
  if (typeof payload === "string" && expected === 1) return [payload];

  const candidates: unknown[][] = [];
  collectArrays(payload, candidates);

  let closest: string[] | undefined;
  for (const candidate of candidates) {
    const mapped = mapTranslationArray(candidate);
    if (!mapped) continue;
    if (mapped.length === expected) return mapped;
    if (!closest) closest = mapped;
  }

  // Some APIs return an object keyed by index.
  const record = asRecord(payload);
  if (record) {
    const numericKeys = Object.keys(record).filter((key) => /^\d+$/.test(key));
    if (numericKeys.length === expected) {
      const values = numericKeys
        .sort((a, b) => Number(a) - Number(b))
        .map((key) => translationValue(record[key]));
      if (values.every((value): value is string => value !== undefined)) return values;
    }
  }

  throw new UpstreamError(
    `Translation upstream returned ${closest?.length ?? 0} result(s) for ${expected} input item(s).`,
    undefined,
    "invalid_upstream_response",
    { expected, received: closest?.length ?? 0, remark: upstreamRemark(payload) },
  );
}

export function extractJobId(payload: unknown): string | undefined {
  return deepFindString(payload, ["jobId", "job_id", "uuid", "taskId", "task_id"]) ?? deepFindString(payload, ["id"]);
}

export function extractTaskId(payload: unknown): string | undefined {
  return deepFindString(payload, ["taskId", "task_id", "jobId", "job_id", "uuid"]) ?? deepFindString(payload, ["id"]);
}

/** Collect only result-looking URLs; never walk the original input file URL. */
export function collectResultUrls(value: unknown): string[] {
  const urls = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      if (/^https?:\/\//i.test(node.trim())) urls.add(node.trim());
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const record = asRecord(node);
    if (record) {
      for (const child of Object.values(record)) walk(child);
    }
  };
  walk(value);
  return [...urls].slice(0, 50);
}

export type JobItemError = {
  index: number;
  code?: string;
  message: string;
};

export type JobState = {
  state: "pending" | "done" | "partial_failed" | "failed";
  status?: number | string;
  status_str?: string;
  completion_status?: string;
  total_count?: number;
  succeeded_count?: number;
  failed_count?: number;
  item_errors?: JobItemError[];
  error_code?: string;
  result?: unknown;
  result_urls: string[];
  remark?: string;
  payload: unknown;
};

const DONE_WORDS = new Set(["done", "success", "succeeded", "complete", "completed", "finished", "ready", "ok"]);
const FAILED_WORDS = new Set([
  "fail",
  "failed",
  "error",
  "expired",
  "pay_expired",
  "cancelled",
  "canceled",
  "timeout",
  "rejected",
]);

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

function stripTruncationSuffix(text: string): string {
  let s = text.trimEnd();
  if (s.endsWith("]")) {
    const openIdx = s.lastIndexOf("[");
    if (openIdx !== -1) {
      const lower = s.slice(openIdx).toLowerCase();
      if (lower === "[truncated]" || lower.startsWith("[truncated;")) {
        s = s.slice(0, openIdx).trimEnd();
        if (s.endsWith("...")) {
          s = s.slice(0, -3).trimEnd();
        } else if (s.endsWith("…")) {
          s = s.slice(0, -1).trimEnd();
        }
      }
    }
  }
  let end = s.length;
  while (end > 0) {
    const ch = s.charCodeAt(end - 1);
    if (ch === 59 || ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      end -= 1;
    } else {
      break;
    }
  }
  return s.slice(0, end).trim();
}

function normalizeItemErrorEntry(index: number, raw: unknown): JobItemError | undefined {
  if (!Number.isInteger(index) || index < 0) return undefined;
  if (typeof raw === "string") {
    const message = stripTruncationSuffix(redactSecrets(raw.trim()));
    if (!message) return undefined;
    return { index, message };
  }
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rawCode = rec.code ?? rec.error_code ?? rec.errorCode;
  const code = typeof rawCode === "string" && rawCode.trim() ? rawCode.trim().toLowerCase() : undefined;
  const rawMsg = rec.message ?? rec.error ?? rec.reason ?? rec.detail;
  const msg = typeof rawMsg === "string" ? stripTruncationSuffix(redactSecrets(rawMsg.trim())) : "";
  const message = msg || (code ? code.replace(/_/g, " ") : "");
  if (!message && !code) return undefined;
  return {
    index,
    ...(code ? { code } : {}),
    message,
  };
}

function parseRemarkItemErrors(remark?: string): JobItemError[] {
  if (!remark) return [];
  const cleaned = stripTruncationSuffix(remark);
  if (!cleaned) return [];
  const byIndex = new Map<number, JobItemError>();
  const segmentRegex = /#(\d+)\s+([a-z][a-z0-9_]*)(?:(?:\s*[:\-]\s*|\s+)([^;]+))?(?=;|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = segmentRegex.exec(cleaned)) !== null) {
    const idx = Number(match[1]);
    const code = match[2].trim().toLowerCase();
    const message = typeof match[3] === "string" ? stripTruncationSuffix(redactSecrets(match[3].trim())) : "";
    const normalized = normalizeItemErrorEntry(idx, { code, message });
    if (normalized) byIndex.set(normalized.index, normalized);
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function extractItemErrors(rawErrors: unknown, remark?: string): JobItemError[] {
  const byIndex = new Map<number, JobItemError>();
  if (Array.isArray(rawErrors)) {
    for (let i = 0; i < rawErrors.length; i += 1) {
      const entry = rawErrors[i];
      if (!entry) continue;
      const rec = asRecord(entry);
      const idx = nonNegativeInt(rec?.index) ?? i;
      const normalized = normalizeItemErrorEntry(idx, entry);
      if (normalized) byIndex.set(normalized.index, normalized);
    }
  } else {
    const rec = asRecord(rawErrors);
    if (rec) {
      for (const [key, value] of Object.entries(rec)) {
        const valueRec = asRecord(value);
        const idx = nonNegativeInt(valueRec?.index) ?? nonNegativeInt(key);
        if (idx === undefined) continue;
        const normalized = normalizeItemErrorEntry(idx, value);
        if (normalized) byIndex.set(normalized.index, normalized);
      }
    }
  }
  if (byIndex.size === 0 && remark) {
    for (const entry of parseRemarkItemErrors(remark)) {
      byIndex.set(entry.index, entry);
    }
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function isValidImageResultEntry(entry: unknown): boolean {
  if (typeof entry === "string") {
    return /^https?:\/\//i.test(entry.trim());
  }
  const rec = asRecord(entry);
  if (!rec) return false;
  for (const key of [
    "result_url",
    "resultUrl",
    "url",
    "translated_url",
    "translatedUrl",
    "translatedFileUrl",
    "translated_file_url",
    "downloadUrl",
    "download_url",
  ]) {
    const val = rec[key];
    if (typeof val === "string" && /^https?:\/\//i.test(val.trim())) return true;
  }
  return false;
}

function statusToState(raw: unknown, statusStr?: string): "pending" | "done" | "failed" | undefined {
  const word = statusStr?.trim().toLowerCase();
  if (word) {
    if (DONE_WORDS.has(word)) return "done";
    if (FAILED_WORDS.has(word)) return "failed";
  }
  if (typeof raw === "number" || (typeof raw === "string" && /^-?\d+$/.test(raw.trim()))) {
    const numeric = Number(raw);
    if (numeric === 10) return "done";
    if (numeric === -1 || numeric === -2) return "failed";
    if (numeric >= 0 && numeric < 10) return "pending";
  }
  if (typeof raw === "string" && raw.trim()) {
    const value = raw.trim().toLowerCase();
    if (DONE_WORDS.has(value)) return "done";
    if (FAILED_WORDS.has(value)) return "failed";
  }
  return undefined;
}

/**
 * Map doc/image job status to a small stable state. Doc: -2 expired, -1 fail,
 * 0 waiting, 1 queried, 2 translating, 10 done. Image: -1 fail, 0 waiting,
 * 2 processing, 10 done (or partial_failed/failed when batch items fail).
 */
export function normalizeJobState(payload: unknown): JobState {
  const record = asRecord(payload) ?? {};
  const rawStatus = record.status ?? record.state ?? record.status_code ?? record.statusCode;
  const statusStr =
    typeof record.status_str === "string"
      ? record.status_str
      : typeof record.statusStr === "string"
        ? record.statusStr
        : undefined;

  let baseState = statusToState(rawStatus, statusStr);
  if (!baseState) {
    if (record.done === true || record.finished === true || record.completed === true) baseState = "done";
    else if (record.failed === true || record.error === true) baseState = "failed";
    else if (typeof record.progress === "number" && record.progress >= 100) baseState = "done";
    else baseState = "pending";
  }

  const rawCompletion =
    typeof record.completion_status === "string" && record.completion_status.trim()
      ? record.completion_status.trim().toLowerCase()
      : undefined;

  const explicitTotal = nonNegativeInt(record.total_count);
  const explicitSucceeded = nonNegativeInt(record.succeeded_count);
  const explicitFailed = nonNegativeInt(record.failed_count);
  const explicitErrorCode =
    typeof record.error_code === "string" && record.error_code.trim()
      ? record.error_code.trim()
      : typeof record.errorCode === "string" && record.errorCode.trim()
        ? record.errorCode.trim()
        : undefined;

  const remark = upstreamRemark(payload);

  const result =
    record.result ??
    record.output ??
    record.translated ??
    record.translatedFileUrl ??
    record.resultUrl ??
    record.result_url;

  const urls = collectResultUrls(result);
  for (const key of ["translatedFileUrl", "resultUrl", "result_url", "downloadUrl", "output", "files"]) {
    for (const url of collectResultUrls(record[key])) if (!urls.includes(url)) urls.push(url);
  }

  const resultArray = Array.isArray(result) ? result : undefined;
  const originImgs = Array.isArray(record.img)
    ? record.img
    : Array.isArray(record.origin_img)
      ? record.origin_img
      : undefined;

  let arrayTotal = 0;
  let arraySucceeded = 0;
  const arrayFailedIndices: number[] = [];
  if (resultArray) {
    arrayTotal = Math.max(resultArray.length, originImgs?.length ?? 0);
    for (let i = 0; i < arrayTotal; i += 1) {
      if (isValidImageResultEntry(resultArray[i])) {
        arraySucceeded += 1;
      } else {
        arrayFailedIndices.push(i);
      }
    }
  }

  const isTerminalCompletion =
    rawCompletion === "partial_failed" || rawCompletion === "failed" || rawCompletion === "succeeded";
  const isTerminal = baseState !== "pending" || isTerminalCompletion;

  const totalCount = explicitTotal ?? (resultArray && isTerminal ? arrayTotal : undefined);
  const succeededCount =
    explicitSucceeded ??
    (resultArray && isTerminal
      ? arraySucceeded
      : totalCount !== undefined && explicitFailed !== undefined
        ? Math.max(0, totalCount - explicitFailed)
        : undefined);
  const failedCount =
    explicitFailed ??
    (totalCount !== undefined && succeededCount !== undefined
      ? Math.max(0, totalCount - succeededCount)
      : resultArray && isTerminal
        ? arrayFailedIndices.length
        : undefined);

  let itemErrors = extractItemErrors(record.item_errors ?? record.itemErrors, remark);

  let state: JobState["state"] = baseState;
  if (isTerminal) {
    const effectiveSucceeded = succeededCount ?? urls.length;
    const effectiveFailed =
      failedCount ?? (totalCount !== undefined ? Math.max(0, totalCount - effectiveSucceeded) : 0);
    const hasFailureSignal =
      rawCompletion === "partial_failed" ||
      effectiveFailed > 0 ||
      (resultArray !== undefined && arrayFailedIndices.length > 0);

    if (
      baseState === "failed" ||
      rawCompletion === "failed" ||
      (hasFailureSignal && effectiveSucceeded === 0) ||
      (resultArray !== undefined && arrayTotal > 0 && arraySucceeded === 0 && urls.length === 0)
    ) {
      state = "failed";
    } else if (hasFailureSignal && effectiveSucceeded > 0) {
      state = "partial_failed";
    } else {
      state = "done";
    }
  }

  if (state === "partial_failed" || state === "failed") {
    if (arrayFailedIndices.length > 0) {
      const covered = new Set(itemErrors.map((entry) => entry.index));
      const merged = [...itemErrors];
      for (const idx of arrayFailedIndices) {
        if (!covered.has(idx)) {
          merged.push({
            index: idx,
            code: explicitErrorCode ?? "translation_failed",
            message: "Image translation failed for this item",
          });
        }
      }
      itemErrors = merged.sort((a, b) => a.index - b.index);
    }
  }

  let errorCode = explicitErrorCode;
  if (!errorCode && state === "partial_failed") {
    const distinctCodes = new Set(itemErrors.map((entry) => entry.code).filter((c): c is string => Boolean(c)));
    errorCode = distinctCodes.size === 1 ? [...distinctCodes][0] : "partial_failed";
  } else if (!errorCode && state === "failed") {
    errorCode = itemErrors.find((entry) => entry.code)?.code;
  }

  return {
    state,
    ...(typeof rawStatus === "number" || typeof rawStatus === "string" ? { status: rawStatus } : {}),
    ...(statusStr ? { status_str: statusStr } : {}),
    ...(rawCompletion ? { completion_status: rawCompletion } : {}),
    ...(totalCount !== undefined ? { total_count: totalCount } : {}),
    ...(succeededCount !== undefined ? { succeeded_count: succeededCount } : {}),
    ...(failedCount !== undefined ? { failed_count: failedCount } : {}),
    ...(itemErrors.length > 0 ? { item_errors: itemErrors } : {}),
    ...(errorCode ? { error_code: errorCode } : {}),
    ...(result !== undefined ? { result } : {}),
    result_urls: urls,
    ...(remark ? { remark } : {}),
    payload,
  };
}

export interface PollResult {
  state: JobState;
  timed_out: boolean;
}

/**
 * Poll a status function until done/failed or the deadline. The first poll is
 * immediate so `timeoutMs: 0` still returns a fresh status snapshot.
 */
export async function pollJob(
  poll: () => Promise<unknown>,
  options: { timeoutMs: number; intervalMs: number },
): Promise<PollResult> {
  const deadline = Date.now() + Math.max(0, options.timeoutMs);
  let last: JobState | undefined;

  for (;;) {
    last = normalizeJobState(await poll());
    if (last.state !== "pending") return { state: last, timed_out: false };

    const remaining = deadline - Date.now();
    if (remaining <= 0) return { state: last, timed_out: true };

    const sleepMs = Math.min(Math.max(50, options.intervalMs), remaining);
    await new Promise<void>((resolve) => setTimeout(resolve, sleepMs));
  }
}

export interface TextChunkPlan {
  chunks: string[];
  separators: string[];
}

function isLowSurrogate(code: number): boolean {
  return (code & 0xfc00) === 0xdc00;
}

function chooseBoundary(window: string): { cut: number; separator: string } | undefined {
  const minUseful = Math.max(1, Math.floor(window.length * 0.4));

  const paragraph = window.lastIndexOf("\n\n");
  if (paragraph >= minUseful) return { cut: paragraph, separator: "\n\n" };

  const line = window.lastIndexOf("\n");
  if (line >= minUseful) return { cut: line, separator: "\n" };

  let best: { cut: number; separator: string } | undefined;
  const sentence = /[.!?。！？；;]\s+/gu;
  for (let match = sentence.exec(window); match; match = sentence.exec(window)) {
    if (match.index >= minUseful) {
      best = { cut: match.index + 1, separator: match[0].slice(1) };
    }
  }
  if (best) return best;

  const whitespace = /\s+/gu;
  for (let match = whitespace.exec(window); match; match = whitespace.exec(window)) {
    if (match.index >= minUseful) {
      best = { cut: match.index, separator: match[0] };
    }
  }
  return best;
}

/**
 * Split long text into upstream-safe pieces (<=1,900 characters) while keeping
 * the original whitespace in `separators` so the translated pieces can be
 * joined back without losing spaces or paragraph breaks.
 */
export function chunkTextForUpstream(text: string, maxChars = MAX_UPSTREAM_TEXT_CHARS): TextChunkPlan {
  if (text.length <= maxChars) return { chunks: [text], separators: [""] };

  const chunks: string[] = [];
  const separators: string[] = [];
  let start = 0;

  while (start < text.length) {
    let hardEnd = Math.min(start + maxChars, text.length);
    if (hardEnd < text.length && isLowSurrogate(text.charCodeAt(hardEnd))) hardEnd -= 1;
    if (hardEnd <= start) hardEnd = Math.min(start + 1, text.length);

    let cut = hardEnd - start;
    let separator = "";
    if (hardEnd < text.length) {
      const window = text.slice(start, hardEnd);
      const boundary = chooseBoundary(window);
      if (boundary && boundary.cut > 0 && boundary.cut < cut) {
        cut = boundary.cut;
        separator = boundary.separator;
      }
    }

    const chunk = text.slice(start, start + cut);
    if (chunk.length > 0) {
      chunks.push(chunk);
      separators.push(separator);
    }
    start = start + cut + separator.length;
  }

  if (chunks.length === 0) return { chunks: [text], separators: [""] };
  separators[separators.length - 1] = "";
  return { chunks, separators };
}

function requireUpstreamToken(env: Env): string {
  const token = env.UPSTREAM_API_TOKEN?.trim();
  if (!token) {
    throw new UpstreamError(
      "UPSTREAM_API_TOKEN is not configured on this Worker. Set it with `wrangler secret put UPSTREAM_API_TOKEN` before using paid translation tools.",
      undefined,
      "upstream_not_configured",
    );
  }
  return token;
}

export async function postUpstream(env: Env, baseUrl: string, path: string, body: unknown): Promise<unknown> {
  const token = requireUpstreamToken(env);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        channel: "ai",
        "user-agent": "mcp-transmonkey/0.1.0",
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(upstreamTimeoutMs(env)),
    });
  } catch (error) {
    throw new UpstreamError(
      `Translation upstream request failed (${redactSecrets(errorMessage(error), [token])}).`,
      undefined,
      "upstream_unreachable",
    );
  }

  if (response.status >= 300 && response.status < 400) {
    throw withSecurityMeta(
      new UpstreamError(
        `Translation upstream returned a redirect (HTTP ${response.status}); redirects are not followed.`,
        response.status,
        "upstream_redirect",
      ),
      "upstream_redirect",
      path,
    );
  }

  const text = await response.text().catch(() => "");
  if (!response.ok) {
    // Ignore the body. Error pages and auth failures sometimes echo credentials.
    throw mapUpstreamHttpStatus(response.status, "Translation upstream");
  }

  let payload: unknown;
  try {
    payload = text.trim() ? JSON.parse(text) : undefined;
  } catch {
    throw new UpstreamError(
      `Translation upstream returned non-JSON (HTTP ${response.status}).`,
      response.status,
      "invalid_upstream_response",
    );
  }
  if (payload === undefined) {
    throw new UpstreamError(
      "Translation upstream returned an empty body.",
      response.status,
      "invalid_upstream_response",
    );
  }

  try {
    return unwrapUpstream(payload);
  } catch (error) {
    if (error instanceof UpstreamError) {
      throw new UpstreamError(redactSecrets(error.message, [token]), error.status, error.code, error.details);
    }
    throw error;
  }
}

/** Translate one or more strings, splitting long inputs into <=1,900 chars. */
export async function translateTexts(
  env: Env,
  options: { from: string; to: string; texts: string[] },
): Promise<string[]> {
  requireUpstreamToken(env);

  const plans = options.texts.map((text) =>
    text.trim() === "" ? { empty: true, chunks: [] as string[], separators: [] as string[] } : {
      empty: false,
      ...chunkTextForUpstream(text),
    },
  );

  const flat: string[] = [];
  for (const plan of plans) for (const chunk of plan.chunks) flat.push(chunk);

  const translatedChunks: string[] = [];
  for (let offset = 0; offset < flat.length; offset += MAX_UPSTREAM_TEXTS_PER_CALL) {
    const batch = flat.slice(offset, offset + MAX_UPSTREAM_TEXTS_PER_CALL);
    const payload = await postUpstream(env, textBaseUrl(env), "/translate/text", {
      from: options.from,
      to: options.to,
      contents: batch,
    });
    translatedChunks.push(...extractTranslations(payload, batch.length));
  }

  let cursor = 0;
  return plans.map((plan, index) => {
    if (plan.empty) return options.texts[index];
    const pieces = translatedChunks.slice(cursor, cursor + plan.chunks.length);
    cursor += plan.chunks.length;
    return pieces.map((piece, i) => piece + (plan.separators[i] ?? "")).join("");
  });
}

export interface DocCostInput {
  doc: string;
  from: string;
  to: string;
  fileName: string;
  userId: string;
}

export function docCost(env: Env, input: DocCostInput): Promise<unknown> {
  return postUpstream(env, docBaseUrl(env), "/doc-translate/cost", {
    doc: input.doc,
    from: input.from,
    to: input.to,
    fileName: input.fileName,
    userId: input.userId,
    previewCredits: 1,
    fastCreation: 1,
  });
}

export function docPreview(env: Env, taskId: string): Promise<unknown> {
  return postUpstream(env, docBaseUrl(env), "/doc-translate/preview", { taskId });
}

export function docCreate(env: Env, input: DocCostInput): Promise<unknown> {
  return postUpstream(env, docBaseUrl(env), "/doc-translate/create", {
    doc: input.doc,
    from: input.from,
    to: input.to,
    fileName: input.fileName,
    userId: input.userId,
  });
}

export function docStatus(env: Env, jobId: string): Promise<unknown> {
  return postUpstream(env, docBaseUrl(env), "/doc-translate/status", { jobId });
}

export interface ImageCreateInput {
  imgs: string[];
  from: string;
  to: string;
  userId: string;
  font: string;
  paste: number;
}

export function imageCreate(env: Env, input: ImageCreateInput): Promise<unknown> {
  return postUpstream(env, imageBaseUrl(env), "/img-translate/create", {
    imgs: input.imgs,
    from: input.from,
    to: input.to,
    paste: input.paste,
    font: input.font,
    userId: input.userId,
  });
}

export function imageStatus(env: Env, jobId: string): Promise<unknown> {
  return postUpstream(env, imageBaseUrl(env), "/img-translate/status", { jobId });
}

export function defaultPollInterval(env: Env): number {
  return jobPollIntervalMs(env);
}
