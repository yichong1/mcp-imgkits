import { AppError } from "./http";

export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_URL_LENGTH = 2048;

// PDF + raster images only. DOCX is deliberately excluded from this release.
const ALLOWED_EXTENSIONS = new Set([
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "bmp",
  "tif",
  "tiff",
]);

const BLOCKED_DOMAINS = [
  // Local / private / reserved TLDs & internal domains
  "localhost",
  "local",
  "localdomain",
  "internal",
  "intranet",
  "lan",
  "corp",
  "home.arpa",
  "test",
  "invalid",
  "example",
  "metadata.goog",
  "metadata.tencentyun.com",
  // Wildcard loopback / IP-embedding / DNS-rebinding services
  "nip.io",
  "sslip.io",
  "xip.io",
  "xip.name",
  "lvh.me",
  "localtest.me",
  "vcap.me",
  "localho.st",
  "traefik.me",
  "rbndr.us",
  "1u.ms",
  "rebind.network",
  "rebind.it",
];

const BLOCKED_HOSTS = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
  "instance-data",
  "kubernetes.default",
  "kubernetes.default.svc",
]);

const CANONICAL_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const NUMERIC_LITERAL_HOST_RE =
  /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){0,3}$/i;
const DANGEROUS_SCHEME_WITHOUT_SLASHES_RE =
  /^(?:file|gopher|dict|ftp|ftps|php|phar|javascript|data|ldap|ldaps|smb|sftp|ssh|telnet|tftp|vbscript|jar|netdoc|expect):/i;

function matchesBlockedDomain(host: string): boolean {
  return BLOCKED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isMalformedNumericHost(host: string): boolean {
  return NUMERIC_LITERAL_HOST_RE.test(host) && !CANONICAL_IPV4_RE.test(host);
}

function isSuspiciousHttpAuthority(authority: string): boolean {
  if (!authority) return false;
  if (authority.includes("@")) return true;
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) return false;
    const bare = authority.slice(1, closeIdx);
    try {
      assertPublicIpv6(bare, authority);
    } catch {
      return true;
    }
    const rest = authority.slice(closeIdx + 1);
    return Boolean(rest && rest !== ":80");
  }
  const colonIdx = authority.indexOf(":");
  if (colonIdx >= 0 && authority.indexOf(":", colonIdx + 1) >= 0) return false;
  const rawHost = colonIdx >= 0 ? authority.slice(0, colonIdx) : authority;
  const rawPort = colonIdx >= 0 ? authority.slice(colonIdx + 1) : "";
  if (rawPort && rawPort !== "80") return true;
  const host = rawHost.toLowerCase().replace(/\.+$/, "");
  if (!host) return false;
  if (isMalformedNumericHost(host)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    try {
      assertPublicIpv4(host, authority);
    } catch {
      return true;
    }
    return false;
  }
  return BLOCKED_HOSTS.has(host) || matchesBlockedDomain(host) || !host.includes(".");
}

export interface UrlOptions {
  maxFiles?: number;
}

/** Validate a user-provided file URL before any credit charge or upstream call. */
export function validateFileUrl(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new AppError(400, "invalid_file_url", "Each file must be a public https URL string.");
  }
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    throw new AppError(
      400,
      "invalid_file_url",
      "File URL must not contain control characters.",
      false,
      undefined,
      undefined,
      "invalid_file_url_control_chars",
      raw,
    );
  }
  const value = raw.trim();
  if (!value) throw new AppError(400, "invalid_file_url", "File URL must not be empty.");
  if (value.length > MAX_FILE_URL_LENGTH) {
    throw new AppError(400, "invalid_file_url", `File URL must be at most ${MAX_FILE_URL_LENGTH} characters.`);
  }
  if (/\s/.test(value)) {
    throw new AppError(400, "invalid_file_url", "File URL must not contain whitespace.");
  }
  if (value.includes("\\")) {
    throw new AppError(
      400,
      "invalid_file_url",
      "File URL must not contain backslashes.",
      false,
      undefined,
      undefined,
      "invalid_file_url_backslash",
      value,
    );
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(value);
  if (!schemeMatch) {
    if (DANGEROUS_SCHEME_WITHOUT_SLASHES_RE.test(value)) {
      throw new AppError(
        400,
        "invalid_file_url",
        "File URL is not a valid absolute URL.",
        false,
        undefined,
        undefined,
        "invalid_file_url_scheme",
        value,
      );
    }
    throw new AppError(400, "invalid_file_url", "File URL is not a valid absolute URL.");
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  const authority = value.slice(schemeMatch[0].length).split(/[/?#]/, 1)[0] ?? "";
  if (scheme !== "https") {
    const securityReason =
      scheme !== "http"
        ? "invalid_file_url_scheme"
        : isSuspiciousHttpAuthority(authority)
          ? "blocked_file_url"
          : undefined;
    throw new AppError(
      400,
      "invalid_file_url",
      "Only public https URLs are accepted.",
      false,
      undefined,
      undefined,
      securityReason,
      securityReason ? value : undefined,
    );
  }
  if (authority.includes("@")) {
    throw new AppError(
      400,
      "invalid_file_url",
      "File URLs must not contain embedded credentials.",
      false,
      undefined,
      undefined,
      "invalid_file_url_userinfo",
      value,
    );
  }

  // Reject malformed/non-canonical numeric IP literals BEFORE WHATWG URL normalizes them
  // (e.g. 0x08080808, 0x7f000001, 0177.0.0.1, 2130706433, 127.1).
  if (!authority.startsWith("[")) {
    const colonIdx = authority.indexOf(":");
    if (colonIdx < 0 || authority.indexOf(":", colonIdx + 1) < 0) {
      const rawAuthorityHost = colonIdx >= 0 ? authority.slice(0, colonIdx) : authority;
      const trimmedAuthorityHost = rawAuthorityHost.toLowerCase().replace(/\.+$/, "");
      if (trimmedAuthorityHost && isMalformedNumericHost(trimmedAuthorityHost)) {
        throw new AppError(
          400,
          "blocked_file_url",
          "Numeric host literals are not allowed.",
          false,
          undefined,
          undefined,
          "blocked_file_url",
          value,
        );
      }
    }
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError(400, "invalid_file_url", "File URL is not a valid absolute URL.");
  }

  if (url.protocol !== "https:") {
    throw new AppError(
      400,
      "invalid_file_url",
      "Only public https URLs are accepted.",
      false,
      undefined,
      undefined,
      "invalid_file_url_scheme",
      value,
    );
  }
  if (url.username || url.password) {
    throw new AppError(
      400,
      "invalid_file_url",
      "File URLs must not contain embedded credentials.",
      false,
      undefined,
      undefined,
      "invalid_file_url_userinfo",
      value,
    );
  }
  if (url.port && url.port !== "443") {
    throw new AppError(
      400,
      "invalid_file_url",
      "File URLs must use the default https port.",
      false,
      undefined,
      undefined,
      "invalid_file_url_port",
      value,
    );
  }

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost || rawHost.startsWith(".") || rawHost.includes("..")) {
    throw new AppError(400, "invalid_file_url", "File URL has an invalid hostname.");
  }
  const host = rawHost.replace(/\.+$/, "");
  if (!host) throw new AppError(400, "invalid_file_url", "File URL has no hostname.");

  if ((host.startsWith("[") && host.endsWith("]")) || host.includes(":")) {
    const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    assertPublicIpv6(bare, value);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    assertPublicIpv4(host, value);
  } else {
    if (BLOCKED_HOSTS.has(host) || matchesBlockedDomain(host)) {
      throw new AppError(
        400,
        "blocked_file_url",
        "Private, local, metadata, or wildcard-loopback hosts are not allowed.",
        false,
        undefined,
        undefined,
        "blocked_file_url",
        value,
      );
    }
    if (!host.includes(".")) {
      throw new AppError(
        400,
        "blocked_file_url",
        "Single-label hosts are not allowed.",
        false,
        undefined,
        undefined,
        "blocked_file_url",
        value,
      );
    }
    // Reject non-canonical numeric hosts (for example 0x7f000001, 0177.0.0.1, or 2130706433).
    if (NUMERIC_LITERAL_HOST_RE.test(host)) {
      throw new AppError(
        400,
        "blocked_file_url",
        "Numeric host literals are not allowed.",
        false,
        undefined,
        undefined,
        "blocked_file_url",
        value,
      );
    }
  }

  const extension = extensionOf(url.pathname);
  if (!extension) {
    throw new AppError(
      400,
      "unsupported_file_type",
      "File URL must point directly to a file with a supported extension (pdf, png, jpeg, webp, bmp, tiff).",
    );
  }
  if (extension === "docx" || extension === "doc") {
    throw new AppError(
      400,
      "unsupported_file_type",
      "DOCX/DOC input is not supported in this release. Use PDF or an image.",
    );
  }
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    throw new AppError(
      400,
      "unsupported_file_type",
      "Unsupported file type. Supported: pdf, png, jpeg, webp, bmp, tiff.",
    );
  }

  return url.toString();
}

export function validateFileUrls(raw: unknown, options: UrlOptions = {}): string[] {
  const maxFiles = options.maxFiles ?? MAX_FILES;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AppError(400, "invalid_files", `Provide between 1 and ${maxFiles} file URLs in "files".`);
  }
  if (raw.length > maxFiles) {
    throw new AppError(400, "too_many_files", `At most ${maxFiles} files are allowed per call.`);
  }
  const urls = raw.map((item) => validateFileUrl(item));
  if (new Set(urls).size !== urls.length) {
    throw new AppError(400, "duplicate_file_url", "Duplicate file URLs are not allowed.");
  }
  return urls;
}

function extensionOf(pathname: string): string {
  const last = pathname.split("/").pop() ?? "";
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    // Keep the raw segment when percent-decoding fails.
  }
  const dot = decoded.lastIndexOf(".");
  if (dot < 0 || dot === decoded.length - 1) return "";
  return decoded.slice(dot + 1).toLowerCase();
}

function assertPublicIpv4(host: string, sample: string): void {
  const parts = host.split(".").map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    throw new AppError(
      400,
      "blocked_file_url",
      "Invalid IP address in file URL.",
      false,
      undefined,
      undefined,
      "blocked_file_url",
      sample,
    );
  }
  const [a, b, c] = parts as [number, number, number, number];
  const blocked =
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224;
  if (blocked) {
    throw new AppError(
      400,
      "blocked_file_url",
      "Private, local, or metadata IP addresses are not allowed.",
      false,
      undefined,
      undefined,
      "blocked_file_url",
      sample,
    );
  }
}

function assertPublicIpv6(rawHost: string, sample: string): void {
  const host = rawHost.toLowerCase();
  if (host.includes("%")) {
    throw new AppError(
      400,
      "blocked_file_url",
      "IPv6 zone identifiers are not allowed.",
      false,
      undefined,
      undefined,
      "blocked_file_url",
      sample,
    );
  }
  const groups = expandIpv6(host);
  if (!groups) {
    throw new AppError(
      400,
      "blocked_file_url",
      "Invalid IPv6 address in file URL.",
      false,
      undefined,
      undefined,
      "blocked_file_url",
      sample,
    );
  }

  const [g0, g1, g2] = groups as [number, number, number, number, number, number, number, number];
  const notGlobalUnicast = (g0 & 0xe000) !== 0x2000;
  const teredo = g0 === 0x2001 && g1 === 0x0000;
  const benchmarking = g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000;
  const orchid = g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020);
  const documentation = g0 === 0x2001 && g1 === 0x0db8;
  const sixToFour = g0 === 0x2002;
  const documentation2 = g0 === 0x3fff && g1 < 0x1000;

  if (
    notGlobalUnicast ||
    teredo ||
    benchmarking ||
    orchid ||
    documentation ||
    sixToFour ||
    documentation2
  ) {
    throw new AppError(
      400,
      "blocked_file_url",
      "Private, local, or metadata IPv6 addresses are not allowed.",
      false,
      undefined,
      undefined,
      "blocked_file_url",
      sample,
    );
  }
}

function expandIpv6(raw: string): number[] | null {
  let host = raw;
  const lastColon = host.lastIndexOf(":");
  if (lastColon >= 0 && host.slice(lastColon + 1).includes(".")) {
    const ipv4Part = host.slice(lastColon + 1);
    const octets = ipv4Part.split(".").map(Number);
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = host.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const groups: string[] = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return null;
  const parsed = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  return parsed.some((group) => Number.isNaN(group)) ? null : parsed;
}

interface PreflightOptions {
  fetchImpl: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
}

/**
 * Best-effort size/content-type check before charging. A HEAD request is not
 * followed across redirects, so a public URL cannot redirect this Worker into
 * a private network. Non-2xx or failed HEAD requests are ignored; the upstream
 * gateway enforces its own hard size limit.
 */
export async function preflightFileUrls(urls: string[], options: PreflightOptions): Promise<void> {
  const maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
  const timeoutMs = options.timeoutMs ?? 4_000;
  await Promise.all(
    urls.map(async (url) => {
      try {
        const response = await options.fetchImpl(url, {
          method: "HEAD",
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: "application/pdf,image/*;q=0.9,*/*;q=0.1" },
        });
        if (!response.ok) return;
        const htmlType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (htmlType.startsWith("text/html")) {
          throw new AppError(415, "unsupported_file_type", "The URL returned an HTML page, not a PDF or image.");
        }
        const length = Number(response.headers.get("content-length") ?? "");
        if (Number.isFinite(length) && length > maxBytes) {
          throw new AppError(
            413,
            "file_too_large",
            `Each file must be at most ${Math.floor(maxBytes / (1024 * 1024))} MiB.`,
          );
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        // Network failure, timeout, or HEAD unsupported: let the upstream decide.
      }
    }),
  );
}
