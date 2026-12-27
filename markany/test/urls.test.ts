import { describe, expect, it } from "vitest";
import { assertPublicUrl } from "../src/urls";
import { decodeBlindWatermark } from "../src/tools/decode-blind-watermark";
import { jsonResponse, mockFetch, testCtx } from "./helpers";

describe("assertPublicUrl", () => {
  it("accepts a public https URL", () => {
    expect(assertPublicUrl("https://cdn.example.net/image.png", "source_url")).toBe(
      "https://cdn.example.net/image.png",
    );
  });

  it("accepts a public IP literal", () => {
    expect(assertPublicUrl("http://93.184.216.34/a.png", "source_url")).toBe("http://93.184.216.34/a.png");
  });

  it("rejects non-http protocols", () => {
    expect(() => assertPublicUrl("ftp://cdn.example.net/a.png", "source_url")).toThrow(/http or https/);
  });

  it("rejects embedded credentials", () => {
    expect(() => assertPublicUrl("https://user:pass@cdn.example.net/a.png", "source_url")).toThrow(/credentials/);
  });

  it("rejects localhost and metadata hosts", () => {
    for (const url of [
      "http://localhost/a.png",
      "http://metadata.google.internal/latest",
      "http://kubernetes.default.svc/api",
      "http://printer.local/a.png",
    ]) {
      expect(() => assertPublicUrl(url, "source_url")).toThrow();
    }
  });

  it("rejects private and reserved IPv4 ranges", () => {
    for (const url of [
      "http://127.0.0.1/a.png",
      "http://10.1.2.3/a.png",
      "http://172.16.0.1/a.png",
      "http://192.168.1.1/a.png",
      "http://169.254.169.254/latest/meta-data",
      "http://100.64.0.1/a.png",
    ]) {
      expect(() => assertPublicUrl(url, "source_url")).toThrow();
    }
  });

  it("rejects numeric host obfuscation", () => {
    expect(() => assertPublicUrl("http://2130706433/a.png", "source_url")).toThrow();
    expect(() => assertPublicUrl("http://0x7f000001/a.png", "source_url")).toThrow();
  });

  it("rejects single-label hostnames", () => {
    expect(() => assertPublicUrl("http://intranet/a.png", "source_url")).toThrow();
  });

  it("rejects wildcard loopback DNS, CGNAT, ECS metadata, non-default ports, IPv6-mapped, and parser tricks", () => {
    for (const url of [
      "http://127.0.0.1.nip.io/a.pdf",
      "http://100-100-100-200.nip.io/a.png",
      "https://127.0.0.1.sslip.io/a.png",
      "https://127.0.0.1.xip.io/a.png",
      "https://app.lvh.me/a.png",
      "https://sub.localtest.me/a.png",
      "https://app.vcap.me/a.png",
      "http://100.100.100.200/latest/meta-data/x.pdf",
      "http://169.254.169.254/latest/meta-data/x.pdf",
      "http://169.254.170.2/v2/credentials",
      "http://metadata.google.internal/a.pdf",
      "http://metadata.goog/a.png",
      "http://metadata.tencentyun.com/latest/meta-data/a.png",
      "https://.example.com/a.png",
      "http://127.0.0.1:4000/a.pdf",
      "https://cdn.example.net:8443/a.png",
      "http://[::ffff:100.100.100.200]/a.pdf",
      "http://@127.0.0.1/a.png",
      "https://cdn.example.net\\@127.0.0.1/a.png",
      "https://cdn.example.net/a.png\r\n",
    ]) {
      expect(() => assertPublicUrl(url, "source_url"), `expected reject for ${url}`).toThrow();
    }
  });

  it("rejects untrimmed trailing CRLF in decode_blind_watermark without calling upstream", async () => {
    const { fetchMock } = mockFetch(() => jsonResponse({}));
    await expect(
      decodeBlindWatermark(testCtx, {
        source_url: "https://cdn.example.net/a.png\r\n",
        wait_seconds: 1,
      }),
    ).rejects.toThrow(/control characters/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
