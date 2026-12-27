import { describe, expect, it } from "vitest";
import { assertPublicUrl } from "../src/urls";
import { validateHttpUrl } from "../src/tools/common";
import { transcribeAudio } from "../src/tools/transcribe-audio";
import { separateStems } from "../src/tools/separate-stems";
import { generateSubtitles } from "../src/tools/generate-subtitles";
import { textToSpeech } from "../src/tools/text-to-speech";
import { cloneVoiceTts } from "../src/tools/clone-voice-tts";
import { jsonResponse, mockFetch, testCtx } from "./helpers";

const BLOCKED_SSRF_URLS = [
  "http://127.0.0.1.nip.io/a.pdf",
  "http://100-100-100-200.nip.io/a.wav",
  "https://127.0.0.1.sslip.io/a.wav",
  "https://127.0.0.1.xip.io/a.wav",
  "https://app.lvh.me/a.wav",
  "https://sub.localtest.me/a.wav",
  "https://app.vcap.me/a.wav",
  "http://100.100.100.200/latest/meta-data/x.pdf",
  "http://169.254.169.254/latest/meta-data/x.pdf",
  "http://169.254.170.2/v2/credentials",
  "http://metadata.google.internal/a.pdf",
  "http://metadata.goog/a.wav",
  "http://metadata.tencentyun.com/latest/meta-data/a.wav",
  "https://.example.com/a.wav",
  "http://instance-data/a.wav",
  "http://127.0.0.1:4000/a.pdf",
  "https://cdn.example.net:8443/a.wav",
  "http://[::ffff:100.100.100.200]/a.pdf",
  "http://[::1]/a.wav",
  "http://@127.0.0.1/a.wav",
  "https://user:pass@cdn.example.net/a.wav",
  "https://cdn.example.net\\@127.0.0.1/a.wav",
  "https://cdn.example.net/a.wav\r\n",
  "http://intranet/a.wav",
  "ftp://cdn.example.net/a.wav",
];

describe("mcp-audio SSRF protection", () => {
  it("accepts public http/https audio URLs on default ports", () => {
    expect(assertPublicUrl("https://cdn.example.net/song.wav", "audio_url")).toBe("https://cdn.example.net/song.wav");
    expect(validateHttpUrl("http://cdn.example.net/song.mp3", "audio_url", 2048)).toBe("http://cdn.example.net/song.mp3");
  });

  it("blocks all SSRF vectors in assertPublicUrl / validateHttpUrl", () => {
    for (const bad of BLOCKED_SSRF_URLS) {
      expect(() => validateHttpUrl(bad, "audio_url", 2048), `expected reject for ${bad}`).toThrow();
    }
  });

  it("blocks SSRF URLs across all URL-taking audio tools before any upstream fetch", async () => {
    const { fetchMock } = mockFetch(() => jsonResponse({ code: 0, data: {} }));
    const targets = [
      "http://127.0.0.1.nip.io/a.pdf",
      "http://100.100.100.200/latest/meta-data/x.pdf",
      "http://169.254.169.254/latest/meta-data/x.pdf",
      "http://169.254.170.2/v2/credentials",
      "http://metadata.google.internal/a.pdf",
      "http://metadata.tencentyun.com/latest/meta-data/a.wav",
      "https://.example.com/a.wav",
      "https://cdn.example.net/a.wav\r\n",
      "http://127.0.0.1:4000/a.pdf",
      "http://[::ffff:100.100.100.200]/a.pdf",
    ];
    for (const bad of targets) {
      await expect(
        transcribeAudio(testCtx, { audio_url: bad, response_format: "simple", wait_seconds: 1 }),
      ).rejects.toThrow();
      await expect(
        separateStems(testCtx, { audio_url: bad, wait_seconds: 1 }),
      ).rejects.toThrow();
      await expect(
        generateSubtitles(testCtx, { audio_url: bad, format: "srt", wait_seconds: 1 }),
      ).rejects.toThrow();
      await expect(
        textToSpeech(testCtx, { text: "hi", refer_audio: bad, wait_seconds: 1 }),
      ).rejects.toThrow();
      await expect(
        cloneVoiceTts(testCtx, {
          text: "hi",
          clone_audio_url: bad,
          authorization_confirmed: true,
          wait_seconds: 1,
        }),
      ).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
