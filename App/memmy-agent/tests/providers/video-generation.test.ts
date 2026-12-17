import { describe, expect, it } from "vitest";
import {
  UnifiedVideoTaskGenerationClient,
  VideoGenerationError,
  getVideoGenProvider
} from "../../src/providers/video-generation.js";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom", "latin1"), Buffer.alloc(16)]);

type Call = { url: string; method: string; headers: Record<string, string>; body: any };

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function scriptFetch(responses: Array<Response | Error>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const url = input.toString();
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value])
    );
    calls.push({
      url,
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? JSON.parse(init.body) : null
    });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch: ${url}`);
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function client(fetchImpl: typeof fetch) {
  return new UnifiedVideoTaskGenerationClient({
    apiKey: "sk-video-secret",
    apiBase: "https://relay.example/v1/",
    pollIntervalMs: 1,
    timeout: 5,
    fetchImpl,
  });
}

describe("UnifiedVideoTaskGenerationClient", () => {
  it("registers as the openai video provider", () => {
    expect(getVideoGenProvider("openai")).toBe(UnifiedVideoTaskGenerationClient);
  });

  it("submits a task, polls until SUCCESS, and downloads without leaking the key to the CDN", async () => {
    const { calls, fetchImpl } = scriptFetch([
      json({ task_id: "task-1", status: "QUEUED" }),
      json({ data: { status: "IN_PROGRESS", progress: 40 } }),
      json({ data: { status: "SUCCESS", result_url: "https://cdn.other.example/video.mp4?sig=abc" } }),
      new Response(MP4, { status: 200, headers: { "Content-Type": "video/mp4" } })
    ]);
    const response = await client(fetchImpl).generate({
      model: "wan3.0-video",
      prompt: "a cat surfing",
      duration: 6,
      resolution: "720P",
      aspectRatio: "16:9"
    });

    expect(response.taskId).toBe("task-1");
    expect(response.videos).toHaveLength(1);
    expect(response.videos[0]!.mime).toBe("video/mp4");
    expect(response.videos[0]!.data.equals(MP4)).toBe(true);

    const [submit, poll1, poll2, download] = calls;
    expect(submit).toMatchObject({
      url: "https://relay.example/v1/video/generations",
      method: "POST",
      headers: { authorization: "Bearer sk-video-secret", "content-type": "application/json" },
      body: {
        model: "wan3.0-video",
        prompt: "a cat surfing",
        duration: 6,
        resolution: "720P",
        ratio: "16:9"
      }
    });
    expect(poll1!.method).toBe("GET");
    expect(poll1!.url).toBe("https://relay.example/v1/video/generations/task-1");
    expect(poll1!.headers.authorization).toBe("Bearer sk-video-secret");
    expect(poll2!.url).toBe("https://relay.example/v1/video/generations/task-1");
    expect(download!.url).toBe("https://cdn.other.example/video.mp4?sig=abc");
    expect(download!.headers.authorization).toBeUndefined();
  });

  it("keeps polling after transient transport and 5xx errors", async () => {
    const { calls, fetchImpl } = scriptFetch([
      json({ id: "task-2" }),
      new TypeError("socket hang up"),
      json({ error: "upstream busy" }, 503),
      json({ id: "task-2", status: "SUCCEEDED", output: { video_url: "https://cdn.example/out.webm" } }),
      new Response(MP4, { status: 200 })
    ]);
    const response = await client(fetchImpl).generate({ model: "MiniMax-H3", prompt: "waves" });

    expect(response.taskId).toBe("task-2");
    expect(calls.filter((call) => call.url.endsWith("/task-2"))).toHaveLength(3);
  });

  it("classifies quota and provider failures", async () => {
    const quota = scriptFetch([
      json({ error: { message: "insufficient quota" } }, 402)
    ]);
    await expect(client(quota.fetchImpl).generate({ model: "wan3.0-video", prompt: "x" }))
      .rejects.toMatchObject({ errorCategory: "quota_exhausted", status: 402 });

    const failed = scriptFetch([
      json({ task_id: "task-3" }),
      json({ data: { status: "FAILURE", fail_reason: "prompt rejected" } })
    ]);
    await expect(client(failed.fetchImpl).generate({ model: "wan3.0-video", prompt: "x" }))
      .rejects.toSatisfy((error: unknown) => (
        error instanceof VideoGenerationError
        && error.errorCategory === "model_failed"
        && error.message.includes("prompt rejected")
      ));
  });

  it("rejects non-video downloads", async () => {
    const { fetchImpl } = scriptFetch([
      json({ task_id: "task-4" }),
      json({ data: { status: "SUCCESS", result_url: "https://cdn.example/page.mp4" } }),
      new Response("<html>denied</html>", { status: 200, headers: { "Content-Type": "video/mp4" } })
    ]);
    await expect(client(fetchImpl).generate({ model: "wan3.0-video", prompt: "x" }))
      .rejects.toMatchObject({ errorCategory: "model_failed" });
  });

  it("exposes submit and waitForCompletion separately for background jobs", async () => {
    const { calls, fetchImpl } = scriptFetch([
      json({ task_id: "task-split", status: "QUEUED" }),
      json({ data: { status: "SUCCESS", result_url: "https://cdn.other.example/split.mp4" } }),
      new Response(MP4, { status: 200, headers: { "Content-Type": "video/mp4" } })
    ]);
    const videoClient = client(fetchImpl);

    const submitted = await videoClient.submit({ model: "wan3.0-video", prompt: "split flow", duration: 5 });
    expect(submitted.taskId).toBe("task-split");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", url: "https://relay.example/v1/video/generations" });

    const response = await videoClient.waitForCompletion(submitted);
    expect(response.taskId).toBe("task-split");
    expect(response.videos).toHaveLength(1);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://relay.example/v1/video/generations",
      "GET https://relay.example/v1/video/generations/task-split",
      "GET https://cdn.other.example/split.mp4"
    ]);
  });
});
