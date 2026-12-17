import { describe, expect, it } from "vitest";
import { videoGenerationPrompt } from "../../src/utils/video-generation-intent.js";

describe("videoGenerationPrompt", () => {
  it("ignores messages when video generation metadata is absent or disabled", () => {
    expect(videoGenerationPrompt("hello", {})).toBe("hello");
    expect(videoGenerationPrompt("hello", { video_generation: { enabled: false } })).toBe("hello");
  });

  it("asks the agent to call generate_video with the envelope aspect ratio and duration", () => {
    const prompt = videoGenerationPrompt("Make a clip", {
      video_generation: { enabled: true, aspect_ratio: "16:9", duration: 8 }
    });
    expect(prompt).toContain("Make a clip");
    expect(prompt).toContain("Use the generate_video tool.");
    expect(prompt).toContain("aspect_ratio='16:9'");
    expect(prompt).toContain("duration=8");
  });

  it("only adds the tool hint when no parameters are supplied", () => {
    expect(videoGenerationPrompt("Make a clip", { video_generation: { enabled: true } }))
      .toBe("Make a clip\n\nUse the generate_video tool.");
  });
});
