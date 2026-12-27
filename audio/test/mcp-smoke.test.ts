import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { jsonResponse, testEnv } from "./helpers";

const executionCtx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

function parseSse(text: string): Record<string, unknown> {
  const line = text.split("\n").find((candidate) => candidate.startsWith("data: "));
  if (!line) throw new Error(`No SSE data line in response: ${text}`);
  return JSON.parse(line.slice("data: ".length)) as Record<string, unknown>;
}

async function rpc(
  method: string,
  params: unknown,
  id: number,
  authenticated = true,
  extraHeaders: Record<string, string> = {},
  env = testEnv,
): Promise<Response> {
  return worker.fetch(
    new Request("https://example.workers.dev/mcp", {
      method: "POST",
      headers: {
        host: "example.workers.dev",
        ...(authenticated
          ? {
              authorization: "Bearer sk_live_test_0123456789abcdef",
              "x-access-channel": "mcp-gateway",
              "x-gateway-shared-secret": testEnv.GATEWAY_SHARED_SECRET!,
              "x-mcp-charge-id": "ch_smoke_gateway",
            }
          : {}),
        ...extraHeaders,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
    env,
    executionCtx,
  );
}

const INITIALIZE_PARAMS = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "vitest", version: "1" },
};

describe("MCP smoke & security", () => {
  it("serves health and lists audio tools without Bearer", async () => {
    const health = await worker.fetch(
      new Request("https://example.workers.dev/health"),
      testEnv,
      executionCtx,
    );
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as {
      service: string;
      direct_mcp_allowed: boolean;
      tools: Record<string, unknown>;
    };
    expect(healthBody.service).toBe("mcp-audio");
    expect(healthBody.direct_mcp_allowed).toBe(false);
    expect(healthBody.tools).toHaveProperty("text_to_sound_effect");

    const init = await rpc("initialize", INITIALIZE_PARAMS, 1, false);
    expect(init.status).toBe(200);
    const initBody = parseSse(await init.text());
    expect((initBody.result as Record<string, unknown>).serverInfo).toMatchObject({ name: "mcp-audio" });

    const list = await rpc("tools/list", {}, 2, false);
    expect(list.status).toBe(200);
    const listBody = parseSse(await list.text());
    const tools = (listBody.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      "text_to_sound_effect",
      "separate_stems",
      "transcribe_audio",
      "generate_subtitles",
      "text_to_speech",
      "clone_voice_tts",
    ]);
  });

  it("rejects tools/call without gateway auth and blocks forged sk_live_forged123 even with ALLOW_DIRECT_MCP=1", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const anon = await rpc(
      "tools/call",
      { name: "text_to_sound_effect", arguments: { prompt: "rain" } },
      1,
      false,
    );
    expect(anon.status).toBe(401);

    const forged = await rpc(
      "tools/call",
      { name: "transcribe_audio", arguments: { audio_url: "https://cdn.example.net/a.wav" } },
      2,
      false,
      { authorization: "Bearer sk_live_forged123", "x-access-channel": "mcp-gateway" },
      { ...testEnv, ALLOW_DIRECT_MCP: "1" },
    );
    expect(forged.status).toBe(401);

    const unconfigured = await rpc(
      "tools/call",
      { name: "transcribe_audio", arguments: { audio_url: "https://cdn.example.net/a.wav" } },
      3,
      false,
      { authorization: "Bearer sk_live_forged123", "x-access-channel": "mcp-gateway" },
      { ...testEnv, GATEWAY_SHARED_SECRET: undefined, ALLOW_DIRECT_MCP: "1" },
    );
    expect(unconfigured.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls text_to_sound_effect and transcribe_audio end-to-end via valid gateway and blocks SSRF audio_url", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/faster-whisper/create")) {
        return jsonResponse({ code: 0, data: { jobId: "w-smoke", status: 0, result: null } });
      }
      if (url.includes("/faster-whisper/result")) {
        return jsonResponse({
          code: 0,
          data: { jobId: "w-smoke", status: 10, status_str: "done", result: { segments: [{ text: "hello" }] } },
        });
      }
      if (url.includes("/create")) {
        return jsonResponse({
          code: 0,
          data: { jobId: "job-smoke", status: 0, result: null, duration: 10, steps: 25 },
        });
      }
      return jsonResponse({
        code: 0,
        data: {
          jobId: "job-smoke",
          status: 10,
          status_str: "done",
          result: "https://cdn.example.net/tangoflux/job-smoke.wav",
          duration: 10,
          steps: 25,
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    // SSRF audio_url via gateway must be rejected before calling upstream
    const ssrf = await rpc(
      "tools/call",
      { name: "transcribe_audio", arguments: { audio_url: "http://127.0.0.1.nip.io/a.wav", wait_seconds: 5 } },
      3,
    );
    expect(ssrf.status).toBe(200);
    expect((parseSse(await ssrf.text()).result as { isError?: boolean }).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // Legitimate public audio_url via gateway succeeds
    const whisper = await rpc(
      "tools/call",
      { name: "transcribe_audio", arguments: { audio_url: "https://cdn.example.net/a.wav", wait_seconds: 5 } },
      4,
    );
    expect(whisper.status).toBe(200);
    const whisperResult = parseSse(await whisper.text()).result as {
      isError?: boolean;
      structuredContent: { ok: boolean; text: string };
    };
    expect(whisperResult.isError).toBeFalsy();
    expect(whisperResult.structuredContent).toMatchObject({ ok: true, text: "hello" });

    // Legitimate text_to_sound_effect via gateway succeeds
    const call = await rpc(
      "tools/call",
      { name: "text_to_sound_effect", arguments: { prompt: "gentle rain", wait_seconds: 5 } },
      5,
    );
    expect(call.status).toBe(200);
    const body = parseSse(await call.text());
    const result = body.result as {
      isError?: boolean;
      structuredContent: { ok: boolean; audio_url: string; job_id: string };
    };
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      job_id: "job-smoke",
      audio_url: "https://cdn.example.net/tangoflux/job-smoke.wav",
    });
  });
});
