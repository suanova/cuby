import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../../../src/core/agent-runtime/loop.js";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";
import { Config } from "../../../src/config/schema.js";

const roots: string[] = [];

function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-background-delivery-"));
  roots.push(root);
  return root;
}

function makeLoop(): AgentLoop {
  return new AgentLoop({
    bus: new MessageBus(),
    config: new Config({
      fileMemory: { enabled: false },
      memmyMemory: { enabled: false },
    }),
    provider: {
      generation: { maxTokens: 4096 },
      getDefaultModel: () => "test-model",
      chatWithRetry: vi.fn(),
    },
    workspace: tmpRoot(),
    model: "test-model",
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("AgentLoop.deliverBackgroundMessage", () => {
  it("records the delivered media message in the session and publishes it outbound", async () => {
    const loop = makeLoop();
    const sessionKey = "websocket:chat-video";
    const session = loop.sessions.getOrCreate(sessionKey);
    loop.sessions.save(session);

    const nextOutbound = loop.bus.nextOutbound();
    await loop.deliverBackgroundMessage({
      sessionKey,
      channel: "websocket",
      chatId: "chat-video",
      content: "视频生成好了，请查收。",
      media: ["/tmp/media/generated/vid_abc123def456.mp4"],
      metadata: {
        proactiveDelivery: "video_generation",
        videoGeneration: {
          jobId: "vidjob_abc123def456",
          taskId: "task-1",
          status: "succeeded",
          artifactIds: ["vid_abc123def456"],
          model: "wan3.0-video",
        },
      },
    });

    const outbound = await nextOutbound;
    expect(outbound.channel).toBe("websocket");
    expect(outbound.chatId).toBe("chat-video");
    expect(outbound.content).toBe("视频生成好了，请查收。");
    expect(outbound.media).toEqual(["/tmp/media/generated/vid_abc123def456.mp4"]);
    expect(outbound.metadata).toMatchObject({
      proactiveDelivery: "video_generation",
      videoGeneration: {
        jobId: "vidjob_abc123def456",
        taskId: "task-1",
        status: "succeeded",
        artifactIds: ["vid_abc123def456"],
        model: "wan3.0-video",
      },
    });

    const saved = loop.sessions.get(sessionKey);
    const last = saved?.messages.at(-1);
    expect(last).toMatchObject({
      role: "assistant",
      content: "视频生成好了，请查收。",
      channelDelivery: true,
      media: ["/tmp/media/generated/vid_abc123def456.mp4"],
      videoGeneration: {
        jobId: "vidjob_abc123def456",
        status: "succeeded",
      },
    });
  });

  it("still publishes a text-only failure message without attachments", async () => {
    const loop = makeLoop();
    const nextOutbound = loop.bus.nextOutbound();
    await loop.deliverBackgroundMessage({
      sessionKey: "websocket:chat-video",
      channel: "websocket",
      chatId: "chat-video",
      content: "视频生成失败：relay quota exhausted",
      metadata: {
        proactiveDelivery: "video_generation",
        videoGeneration: { jobId: "vidjob_failed", status: "failed" },
      },
    });

    const outbound = await nextOutbound;
    expect(outbound.media).toEqual([]);
    expect(outbound.content).toContain("视频生成失败");
    expect(outbound.metadata.proactiveDelivery).toBe("video_generation");
  });
});
