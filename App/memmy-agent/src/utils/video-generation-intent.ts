export function videoGenerationPrompt(text: string, config: Record<string, any> = {}): string {
  const videoConfig = config.video_generation ?? config.videoGeneration ?? {};
  if (!videoConfig.enabled) return text;
  const parts = ["Use the generate_video tool."];
  const aspect = videoConfig.aspect_ratio ?? videoConfig.aspectRatio;
  if (typeof aspect === "string" && aspect.trim()) {
    parts.push(`Use aspect_ratio='${aspect.trim()}'.`);
  }
  const duration = videoConfig.duration;
  if (typeof duration === "number" && Number.isFinite(duration)) {
    parts.push(`Use duration=${duration}.`);
  }
  return `${text}\n\n${parts.join(" ")}`;
}
