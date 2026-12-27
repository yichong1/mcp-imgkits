import { describe, expect, it } from "vitest";
import { validateFileUrl } from "../src/mcp/urls";

const BLOCKED_SSRF_URLS = [
  "http://127.0.0.1.nip.io/a.pdf",
  "https://127.0.0.1.nip.io/a.pdf",
  "https://100-100-100-200.nip.io/a.pdf",
  "https://127.0.0.1.sslip.io/a.pdf",
  "https://127.0.0.1.xip.io/a.pdf",
  "https://app.lvh.me/a.pdf",
  "https://sub.localtest.me/a.pdf",
  "https://app.vcap.me/a.pdf",
  "http://100.100.100.200/latest/meta-data/x.pdf",
  "https://100.100.100.200/latest/meta-data/x.pdf",
  "http://169.254.169.254/latest/meta-data/x.pdf",
  "https://169.254.169.254/latest/meta-data/x.pdf",
  "http://169.254.170.2/v2/credentials",
  "https://169.254.170.2/v2/credentials.pdf",
  "http://metadata.google.internal/a.pdf",
  "https://metadata.google.internal/a.pdf",
  "https://metadata.goog/a.pdf",
  "http://metadata.tencentyun.com/latest/meta-data/a.pdf",
  "https://metadata.tencentyun.com/latest/meta-data/a.pdf",
  "https://.example.com/a.pdf",
  "https://instance-data/a.pdf",
  "https://service.internal/a.pdf",
  "https://printer.local/a.pdf",
  "http://127.0.0.1:4000/a.pdf",
  "https://files.example.com:8443/a.pdf",
  "http://[::ffff:100.100.100.200]/a.pdf",
  "https://[::ffff:100.100.100.200]/a.pdf",
  "https://[::1]/a.pdf",
  "https://[fe80::1]/a.pdf",
  "https://[fc00::1]/a.pdf",
  "https://@127.0.0.1/a.pdf",
  "https://user:pass@files.example.com/a.pdf",
  "https://files.example.com\\@127.0.0.1/a.pdf",
  "https://files.example.com/a.pdf\r\n",
  "https://intranet/a.pdf",
];

describe("gateway validateFileUrl SSRF protection", () => {
  it("accepts public https PDF and image URLs", () => {
    expect(validateFileUrl("https://files.example.com/doc.pdf")).toBe("https://files.example.com/doc.pdf");
    expect(validateFileUrl("https://files.example.com:443/scan.png")).toBe("https://files.example.com/scan.png");
  });

  it("blocks all SSRF, metadata, private IP, IPv6-mapped, non-default port, and wildcard DNS vectors", () => {
    for (const url of BLOCKED_SSRF_URLS) {
      expect(() => validateFileUrl(url), `expected reject for ${url}`).toThrow();
    }
  });
});
