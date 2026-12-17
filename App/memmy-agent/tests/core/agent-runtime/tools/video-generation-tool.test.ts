import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VideoGenerationToolConfig } from "../../../../src/config/schema.js";
import { VideoGenerationTool } from "../../../../src/core/agent-runtime/tools/video-generation.js";
import { RequestContext } from "../../../../src/core/agent-runtime/tools/context.js";
import { VideoGenerationJobManager } from "../../../../src/core/agent-runtime/video-generation-jobs.js";
import {
  GeneratedVideoResponse,
  SubmittedVideoTask,
  VideoGenerationError,
  VideoGenerationProvider,
  registerVideoGenProvider
} from "../../../../src/providers/video-generation.js";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom", "latin1"), Buffer.alloc(24)]);
const roots: string[] = [];
const oldConfig = process.env.CUBY_CONFIG;

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

class FakeVideoClient extends VideoGenerationProvider {
  static override providerName = "video_test";
  override providerName = "video_test";
  static instances: FakeVideoClient[] = [];
  static submitResults: Array<SubmittedVideoTask | Error> = [];
  static results: Array<GeneratedVideoResponse | Error> = [];
  static waitGate: Promise<void> | null = null;
  submissions: any[] = [];
  waits: Array<{ task: SubmittedVideoTask; options: any }> = [];

  constructor(init: any = {}) {
    super(init);
    FakeVideoClient.instances.push(this);
  }

  async submit(args: any): Promise<SubmittedVideoTask> {
    this.submissions.push(args);
    const scripted = FakeVideoClient.submitResults.shift();
    if (scripted instanceof Error) throw scripted;
    return scripted ?? new SubmittedVideoTask({ taskId: "task-1", raw: {}, deadlineMs: Date.now() + 60_000 });
  }

  async waitForCompletion(
    task: SubmittedVideoTask,
    options: any = {}
  ): Promise<GeneratedVideoResponse> {
    this.waits.push({ task, options });
    if (FakeVideoClient.waitGate) await FakeVideoClient.waitGate;
    const scripted = FakeVideoClient.results.shift();
    if (scripted instanceof Error) throw scripted;
    if (scripted) return scripted;
    return new GeneratedVideoResponse({
      videos: [{ data: MP4, mime: "video/mp4" }],
      taskId: task.taskId,
      raw: {}
    });
  }
}

registerVideoGenProvider(FakeVideoClient);

function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-video-tool-"));
  roots.push(root);
  return root;
}

function assignedVideoSelection({
  provider = "video_test",
  model = "wan3.0-video",
  apiKey = "sk-video-test",
  apiBase = "https://relay.example/v1"
}: {
  provider?: string;
  model?: string;
  apiKey?: string | null;
  apiBase?: string;
} = {}): any {
  return {
    preset: `video-${provider}`,
    presetId: `video-${provider}`,
    provider,
    endpointId: "video",
    protocol: "video-generation",
    model,
    source: "byok",
    ownerAccountId: null,
    capability: "video_generation",
    capabilities: ["video_generation"],
    providerConfig: {
      provider,
      endpointId: "video",
      protocol: "video-generation",
      apiBase,
      apiKey: apiKey ?? undefined,
      extraHeaders: {},
      extraBody: {}
    },
    snapshot: { provider: null, model, contextWindowTokens: 0, signature: [] }
  };
}

function desktopContext(chatId = "chat-1", language = "zh-CN"): RequestContext {
  return new RequestContext({
    channel: "websocket",
    chatId,
    sessionKey: `websocket:${chatId}`,
    metadata: { webui_language: language }
  });
}

afterEach(() => {
  process.env.CUBY_CONFIG = oldConfig;
  FakeVideoClient.instances = [];
  FakeVideoClient.submitResults = [];
  FakeVideoClient.results = [];
  FakeVideoClient.waitGate = null;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("VideoGenerationTool", () => {
  it("exposes the generate_video schema and enables only when the assignment resolves", () => {
    const tool = new VideoGenerationTool();
    expect(tool.name).toBe("generate_video");
    expect(tool.parameters.required).toEqual(["prompt"]);
    expect(tool.parameters.properties.duration).toEqual({ type: "integer", minimum: 1, maximum: 600 });

    const config = new VideoGenerationToolConfig();
    expect(config.enabled).toBe(true);
    const context = {
      workspace: tmpRoot(),
      config: { videoGeneration: config },
      modelSelectionResolver: () => assignedVideoSelection()
    };
    expect(VideoGenerationTool.enabled(context)).toBe(true);
    expect((VideoGenerationTool.create(context) as VideoGenerationTool).modelSelection)
      .toEqual(assignedVideoSelection());
    expect(VideoGenerationTool.enabled({ ...context, modelSelectionResolver: () => null })).toBe(false);
    expect(VideoGenerationTool.enabled({
      ...context,
      config: { videoGeneration: new VideoGenerationToolConfig({ enabled: false }) }
    })).toBe(false);
  });

  it("fails closed when the selection disappears between enable and create", async () => {
    const context = {
      workspace: tmpRoot(),
      config: { videoGeneration: new VideoGenerationToolConfig({ enabled: true }) },
      modelSelectionResolver: () => assignedVideoSelection()
    };
    expect(VideoGenerationTool.enabled(context)).toBe(true);
    const tool = VideoGenerationTool.create({
      ...context,
      modelSelectionResolver: () => null
    }) as VideoGenerationTool;

    await expect(tool.execute({ prompt: "a cat" })).resolves.toBe("Error: model_selection_unavailable");
    expect(FakeVideoClient.instances).toHaveLength(0);
  });

  it("generates a video artifact synchronously outside desktop chats", async () => {
    const root = tmpRoot();
    process.env.CUBY_CONFIG = path.join(root, "config.yaml");
    const tool = new VideoGenerationTool({
      config: new VideoGenerationToolConfig({
        enabled: true,
        timeoutSeconds: 120,
        pollIntervalSeconds: 2,
        maxVideosPerTurn: 2
      }),
      modelSelection: assignedVideoSelection()
    });
    tool.setContext(new RequestContext({ channel: "telegram", chatId: "42", sessionKey: "telegram:42" }));

    const payload = JSON.parse(await tool.execute({
      prompt: "a cat surfing",
      duration: 5,
      resolution: "720P",
      aspect_ratio: "16:9"
    }));

    expect(payload.artifacts).toHaveLength(1);
    const artifact = payload.artifacts[0];
    expect(artifact.id).toMatch(/^vid_[0-9a-f]{12}$/);
    expect(artifact.path).toMatch(/\.mp4$/);
    expect(artifact.mime).toBe("video/mp4");
    expect(artifact.duration).toBe(5);
    expect(artifact.resolution).toBe("720P");
    expect(artifact.aspect_ratio).toBe("16:9");
    expect(artifact.model).toBe("wan3.0-video");
    expect(artifact.provider).toBe("video_test");
    expect(artifact.size_bytes).toBe(MP4.length);
    expect(fs.existsSync(artifact.path)).toBe(true);
    expect(JSON.parse(fs.readFileSync(artifact.path.replace(/\.mp4$/, ".json"), "utf8")))
      .toMatchObject({ id: artifact.id, prompt: "a cat surfing", duration: 5 });
    expect(payload.next_step).toContain("message tool");

    const fake = FakeVideoClient.instances[0]!;
    expect(fake.apiKey).toBe("sk-video-test");
    expect(fake.apiBase).toBe("https://relay.example/v1");
    expect(fake.timeout).toBe(120);
    expect(fake.pollIntervalMs).toBe(2000);
    expect(fake.submissions[0]).toMatchObject({
      prompt: "a cat surfing",
      model: "wan3.0-video",
      duration: 5,
      resolution: "720P",
      aspectRatio: "16:9"
    });
    expect(fake.waits).toHaveLength(1);
  });

  it("submits a desktop video job in the background and delivers the finished video", async () => {
    const root = tmpRoot();
    process.env.CUBY_CONFIG = path.join(root, "config.yaml");
    const gate = deferred<void>();
    FakeVideoClient.waitGate = gate.promise;
    const manager = new VideoGenerationJobManager();
    const delivered: any[] = [];
    const tool = new VideoGenerationTool({
      config: new VideoGenerationToolConfig({
        enabled: true,
        timeoutSeconds: 120,
        pollIntervalSeconds: 2,
        maxVideosPerTurn: 1
      }),
      modelSelection: assignedVideoSelection(),
      jobs: manager,
      deliver: async (message) => {
        delivered.push(message);
      }
    });
    tool.setContext(desktopContext());

    const started = JSON.parse(await tool.execute({
      prompt: "waves at sunset",
      duration: 5,
      resolution: "720P",
      aspect_ratio: "16:9"
    }));
    expect(started.job_id).toMatch(/^vidjob_[0-9a-f]{12}$/);
    expect(started.status).toBe("running");
    expect(started.task_id).toBe("task-1");
    expect(started.estimated_duration).toBe("2-3 minutes");
    expect(started.next_step).toContain("Do not call generate_video again");

    // The turn returns immediately; the job is still running and nothing is delivered yet.
    expect(manager.get(started.job_id)?.status).toBe("running");
    expect(delivered).toHaveLength(0);

    // A second call in the same turn hits the per-turn quota without submitting again.
    await expect(tool.execute({ prompt: "another clip" })).resolves.toBe(
      "Error: video generation quota is exhausted for this turn (1/1 videos started)."
    );
    const fake = FakeVideoClient.instances[0]!;
    expect(fake.submissions).toHaveLength(1);
    expect(fake.submissions[0]).toMatchObject({
      prompt: "waves at sunset",
      model: "wan3.0-video",
      duration: 5,
      resolution: "720P",
      aspectRatio: "16:9",
      abortSignal: null
    });
    expect(fake.waits).toHaveLength(1);
    expect(fake.waits[0]!.task.taskId).toBe("task-1");

    gate.resolve();
    const settled = await manager.waitFor(started.job_id);
    expect(settled).toMatchObject({ status: "succeeded" });

    expect(delivered).toHaveLength(1);
    const message = delivered[0];
    expect(message.channel).toBe("websocket");
    expect(message.chatId).toBe("chat-1");
    expect(message.sessionKey).toBe("websocket:chat-1");
    expect(message.content).toBe("视频生成好了，请查收。");
    expect(message.media).toHaveLength(1);
    expect(message.media[0]).toMatch(/\.mp4$/);
    expect(fs.existsSync(message.media[0])).toBe(true);
    expect(message.metadata).toMatchObject({
      proactiveDelivery: "video_generation",
      videoGeneration: {
        jobId: started.job_id,
        taskId: "task-1",
        status: "succeeded",
        model: "wan3.0-video"
      }
    });
    expect(message.metadata.videoGeneration.artifactIds).toHaveLength(1);
    expect(settled?.artifactIds).toEqual(message.metadata.videoGeneration.artifactIds);
  });

  it("delivers a background failure as a proactive message and localizes it", async () => {
    const root = tmpRoot();
    process.env.CUBY_CONFIG = path.join(root, "config.yaml");
    const gate = deferred<void>();
    FakeVideoClient.waitGate = gate.promise;
    FakeVideoClient.results = [
      new VideoGenerationError("relay quota exhausted", { status: 402, errorCategory: "quota_exhausted" })
    ];
    const manager = new VideoGenerationJobManager();
    const delivered: any[] = [];
    const tool = new VideoGenerationTool({
      config: new VideoGenerationToolConfig({ enabled: true }),
      modelSelection: assignedVideoSelection({ apiKey: "sk-must-not-leak" }),
      jobs: manager,
      deliver: async (message) => {
        delivered.push(message);
      }
    });
    tool.setContext(desktopContext("chat-2", "en-US"));

    const started = JSON.parse(await tool.execute({ prompt: "x" }));
    gate.resolve();
    const settled = await manager.waitFor(started.job_id);
    expect(settled?.status).toBe("failed");

    expect(delivered).toHaveLength(1);
    expect(delivered[0].content).toBe(
      "Video generation failed: the video model quota is exhausted or the request was rate limited."
    );
    expect(delivered[0].media).toBeUndefined();
    expect(delivered[0].metadata.proactiveDelivery).toBe("video_generation");
    expect(delivered[0].metadata.videoGeneration).toMatchObject({
      jobId: started.job_id,
      status: "failed",
      errorCategory: "quota_exhausted",
      error: "relay quota exhausted"
    });
    expect(JSON.stringify(delivered)).not.toContain("sk-must-not-leak");
  });

  it("returns submit failures synchronously with model_error context", async () => {
    FakeVideoClient.submitResults = [
      new VideoGenerationError("relay quota exhausted", { status: 402, errorCategory: "quota_exhausted" })
    ];
    const manager = new VideoGenerationJobManager();
    const delivered: any[] = [];
    const tool = new VideoGenerationTool({
      config: new VideoGenerationToolConfig({ enabled: true }),
      modelSelection: assignedVideoSelection({ apiKey: "sk-must-not-leak" }),
      jobs: manager,
      deliver: async (message) => {
        delivered.push(message);
      }
    });
    tool.setContext(desktopContext());

    const result = await tool.execute({ prompt: "x" });
    expect(result).toContain("Error: relay quota exhausted");
    expect(result).not.toContain("sk-must-not-leak");
    const line = result.split("\n").find((item) => item.startsWith("model_error: "))!;
    expect(JSON.parse(line.slice("model_error: ".length))).toEqual({
      category: "quota_exhausted",
      presetId: "video-video_test",
      source: "byok",
      provider: "video_test",
      model: "wan3.0-video",
      capability: "video_generation"
    });
    expect(manager.list()).toHaveLength(0);
    expect(delivered).toHaveLength(0);
    expect(FakeVideoClient.instances[0]!.waits).toHaveLength(0);
  });

  it("rejects invalid durations before calling the provider", async () => {
    const tool = new VideoGenerationTool({
      config: new VideoGenerationToolConfig({ enabled: true }),
      modelSelection: assignedVideoSelection()
    });

    await expect(tool.execute({ prompt: "x", duration: 1.5 }))
      .resolves.toBe("Error: duration must be an integer between 1 and 600 seconds");
    await expect(tool.execute({ prompt: "x", duration: 601 }))
      .resolves.toBe("Error: duration must be an integer between 1 and 600 seconds");
    expect(FakeVideoClient.instances.every((instance) => instance.submissions.length === 0)).toBe(true);
  });

  it("enforces the per-turn video quota in synchronous mode", async () => {
    process.env.CUBY_CONFIG = path.join(tmpRoot(), "config.yaml");
    const tool = new VideoGenerationTool({
      config: new VideoGenerationToolConfig({ enabled: true, maxVideosPerTurn: 1 }),
      modelSelection: assignedVideoSelection()
    });

    expect(JSON.parse(await tool.execute({ prompt: "first" })).artifacts).toHaveLength(1);
    await expect(tool.execute({ prompt: "second" })).resolves.toBe(
      "Error: video generation quota is exhausted for this turn (1/1 videos started)."
    );
    expect(FakeVideoClient.instances.reduce((total, instance) => total + instance.submissions.length, 0)).toBe(1);
  });

  it("reports synchronous quota failures with model_error context and without leaking the key", async () => {
    process.env.CUBY_CONFIG = path.join(tmpRoot(), "config.yaml");
    FakeVideoClient.submitResults = [
      new VideoGenerationError("relay quota exhausted", { status: 402, errorCategory: "quota_exhausted" })
    ];
    const tool = new VideoGenerationTool({
      config: new VideoGenerationToolConfig({ enabled: true }),
      modelSelection: assignedVideoSelection({ apiKey: "sk-must-not-leak" })
    });

    const result = await tool.execute({ prompt: "x" });
    expect(result).toContain("Error: relay quota exhausted");
    expect(result).not.toContain("sk-must-not-leak");
    const line = result.split("\n").find((item) => item.startsWith("model_error: "))!;
    expect(JSON.parse(line.slice("model_error: ".length))).toEqual({
      category: "quota_exhausted",
      presetId: "video-video_test",
      source: "byok",
      provider: "video_test",
      model: "wan3.0-video",
      capability: "video_generation"
    });
  });
});
