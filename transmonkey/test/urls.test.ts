import { describe, expect, it } from "vitest";
import { assertPublicUrl } from "../src/urls";
import { translateDocument } from "../src/tools/translate-document";
import { jsonResponse, mockFetch, testCtx } from "./helpers";

const BLOCKED_SSRF_URLS = [
  "http://127.0.0.1.nip.io/a.pdf",
  "http://100-100-100-200.nip.io/a.pdf",
  "https://127.0.0.1.sslip.io/a.pdf",
  "https://169.254.169.254.xip.io/a.pdf",
  "https://app.lvh.me/a.pdf",
  "https://sub.localtest.me/a.pdf",
  "https://app.vcap.me/a.pdf",
  "http://100.100.100.200/latest/meta-data/x.pdf",
  "http://169.254.169.254/latest/meta-data/x.pdf",
  "http://169.254.170.2/v2/credentials",
  "http://metadata.google.internal/a.pdf",
  "http://metadata.goog/a.pdf",
  "http://metadata.tencentyun.com/latest/meta-data/a.pdf",
  "https://.example.com/a.pdf",
  "http://instance-data/a.pdf",
  "http://service.internal/a.pdf",
  "http://printer.local/a.pdf",
  "http://127.0.0.1:4000/a.pdf",
  "https://cdn.example.net:8443/a.pdf",
  "http://[::ffff:100.100.100.200]/a.pdf",
  "http://[::ffff:127.0.0.1]/a.pdf",
  "http://[::1]/a.pdf",
  "http://[fe80::1]/a.pdf",
  "http://[fc00::1]/a.pdf",
  "http://[64:ff9b::169.254.169.254]/a.pdf",
  "http://2130706433/a.pdf",
  "http://0x7f000001/a.pdf",
  "http://localhost/a.pdf",
  "http://intranet/a.pdf",
  "http://@127.0.0.1/a.pdf",
  "https://user:pass@cdn.example.net/a.pdf",
  "https://cdn.example.net\\@127.0.0.1/a.pdf",
  "https://cdn.example.net/a.pdf\r\n",
  "ftp://cdn.example.net/a.pdf",
];

describe("assertPublicUrl SSRF protection", () => {
  it("accepts valid public http/https URLs on default ports", () => {
    expect(assertPublicUrl("https://cdn.example.net/doc.pdf", "doc_url")).toBe("https://cdn.example.net/doc.pdf");
    expect(assertPublicUrl("http://cdn.example.net:80/doc.pdf", "doc_url")).toBe("http://cdn.example.net/doc.pdf");
    expect(assertPublicUrl("https://cdn.example.net:443/doc.pdf", "doc_url")).toBe("https://cdn.example.net/doc.pdf");
    expect(assertPublicUrl("http://93.184.216.34/doc.pdf", "doc_url")).toBe("http://93.184.216.34/doc.pdf");
  });

  it("blocks all private, metadata, port, IPv6-mapped, and wildcard DNS SSRF vectors", () => {
    for (const bad of BLOCKED_SSRF_URLS) {
      expect(() => assertPublicUrl(bad, "doc_url"), `expected reject for ${bad}`).toThrow();
    }
  });

  it("blocks SSRF targets in translate_document before any upstream fetch", async () => {
    const { calls } = mockFetch(() => jsonResponse({ code: 0, data: {} }));
    for (const bad of [
      "http://127.0.0.1.nip.io/a.pdf",
      "http://100.100.100.200/latest/meta-data/x.pdf",
      "http://169.254.169.254/latest/meta-data/x.pdf",
      "http://169.254.170.2/v2/credentials",
      "http://metadata.google.internal/a.pdf",
      "http://127.0.0.1:4000/a.pdf",
      "http://[::ffff:100.100.100.200]/a.pdf",
    ]) {
      await expect(
        translateDocument(testCtx, { doc_url: bad, to: "zh", wait_seconds: 0 }),
      ).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
  });
});
