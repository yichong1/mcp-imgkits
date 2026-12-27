import { ToolError } from "./errors";

export const DEFAULT_MAX_URL_LENGTH = 2048;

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

/**
 * Private, reserved, metadata, and known wildcard loopback / DNS-rebinding
 * domains. Both exact matches (`nip.io`) and subdomains (`127.0.0.1.nip.io`)
 * are rejected at the edge.
 */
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

function matchesBlockedDomain(host: string): boolean {
  return BLOCKED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Strict edge SSRF guard for caller-provided public http(s) URLs.
 * Rejects control characters, backslashes, userinfo (`@`), non-default ports,
 * single-label hostnames, private/reserved/metadata IPv4 & IPv6 literals,
 * cloud metadata hostnames, and wildcard loopback / rebinding DNS domains.
 */
export function assertPublicUrl(raw: string, field: string, maxLength = DEFAULT_MAX_URL_LENGTH): string {
  if (typeof raw !== "string") {
    throw new ToolError(`${field} is not a valid absolute URL.`, "invalid_url");
  }
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    throw new ToolError(`${field} must not contain control characters.`, "invalid_url");
  }
  const value = raw.trim();
  if (!value) {
    throw new ToolError(`${field} is required.`, "invalid_url");
  }
  if (value.length > maxLength) {
    throw new ToolError(`${field} must be <= ${maxLength} characters.`, "invalid_url");
  }
  if (/\s/.test(value)) {
    throw new ToolError(`${field} must not contain whitespace.`, "invalid_url");
  }
  if (value.includes("\\")) {
    throw new ToolError(`${field} must not contain backslashes.`, "invalid_url");
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(value);
  if (!schemeMatch) {
    throw new ToolError(`${field} is not a valid absolute URL.`, "invalid_url");
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw new ToolError(`${field} must use http or https.`, "invalid_url");
  }
  const authority = value.slice(schemeMatch[0].length).split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("@")) {
    throw new ToolError(`${field} must not contain embedded credentials.`, "invalid_url");
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ToolError(`${field} is not a valid absolute URL.`, "invalid_url");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ToolError(`${field} must use http or https.`, "invalid_url");
  }
  if (url.username || url.password) {
    throw new ToolError(`${field} must not contain embedded credentials.`, "invalid_url");
  }
  if (url.port) {
    const defaultPort = url.protocol === "https:" ? "443" : "80";
    if (url.port !== defaultPort) {
      throw new ToolError(
        `${field} must use the default port (80 for http, 443 for https).`,
        "blocked_url",
      );
    }
  }

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost || rawHost.startsWith(".") || rawHost.includes("..")) {
    throw new ToolError(`${field} has an invalid hostname.`, "invalid_url");
  }
  const host = rawHost.replace(/\.+$/, "");
  if (!host) {
    throw new ToolError(`${field} has no hostname.`, "invalid_url");
  }

  if ((host.startsWith("[") && host.endsWith("]")) || host.includes(":")) {
    const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    assertPublicIpv6(bare, field);
    return url.toString();
  }

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    assertPublicIpv4(host, field);
    return url.toString();
  }

  if (BLOCKED_HOSTS.has(host) || matchesBlockedDomain(host)) {
    throw new ToolError(
      `${field} points to a private, local, metadata, or wildcard-loopback host.`,
      "blocked_url",
    );
  }
  if (!host.includes(".")) {
    throw new ToolError(`${field} must use a public multi-label hostname.`, "blocked_url");
  }
  // Reject non-canonical numeric hosts such as 0x7f000001, 0177.0.0.1, or 2130706433.
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){0,3}$/i.test(host)) {
    throw new ToolError(`${field} must not use a numeric host literal.`, "blocked_url");
  }

  return url.toString();
}

function assertPublicIpv4(host: string, field: string): void {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw new ToolError(`${field} has an invalid IPv4 address.`, "invalid_url");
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
    throw new ToolError(`${field} points to a private or reserved IPv4 address.`, "blocked_url");
  }
}

function assertPublicIpv6(rawHost: string, field: string): void {
  const host = rawHost.toLowerCase();
  if (host.includes("%")) {
    throw new ToolError(`${field} must not contain an IPv6 zone identifier.`, "blocked_url");
  }
  const groups = expandIpv6(host);
  if (!groups) {
    throw new ToolError(`${field} has an invalid IPv6 address.`, "blocked_url");
  }

  const [g0, g1, g2] = groups as [number, number, number, number, number, number, number, number];
  // Only global unicast (2000::/3) is potentially public. Everything outside it
  // (::, ::1, ::/96, ::ffff:0:0/96, 64:ff9b::/96, 100::/64, fc00::/7, fe80::/10,
  // fec0::/10, ff00::/8, etc.) is non-public.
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
    throw new ToolError(`${field} points to a private or reserved IPv6 address.`, "blocked_url");
  }
}

function expandIpv6(raw: string): number[] | null {
  let host = raw;
  // Support embedded dotted-quad IPv4 suffix (e.g. ::ffff:100.100.100.200).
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
