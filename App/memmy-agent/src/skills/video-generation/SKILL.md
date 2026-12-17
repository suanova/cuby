---
name: video-generation
description: Generate videos from text prompts with the configured video model.
---

# Video Generation

Use the `generate_video` tool when the user asks you to create, generate, render, or animate a video.

If the `generate_video` tool is not available in the current tool list, tell the user that video generation is not enabled for this Cuby instance.

## When To Use

- Text-to-video: call `generate_video` with a concrete `prompt`.
- Optional parameters: `duration` (integer seconds), `resolution` (for example `720P`), `aspect_ratio` (for example `16:9`).
  Only pass a value you know the model accepts; when unsure, omit it and let the model default apply.
- Video generation is slow (usually two to three minutes) and costs more than images. Generate one clip unless
  the user asks for alternatives; do not submit the same prompt again for the same request.
- In desktop chats, `generate_video` returns immediately with `status: "running"` and a job id. Generation continues
  in the background, and the finished video is delivered to the chat automatically. After the tool returns:
  - Reply briefly and naturally in the user's language: tell them the video is generating in the background and
    usually takes about 2-3 minutes, and that it will appear here automatically once it is ready.
  - Do NOT call `generate_video` again for the same request, do NOT call the `message` tool or another media tool
    for this video, and do NOT poll or wait.
- On other channels, `generate_video` waits and returns artifact metadata; call the `message` tool with the artifact
  `path` in the `media` parameter to deliver the video to the user.
- If `generate_video` itself returns an error (for example `model_error`), tell the user briefly what failed; do not
  retry the identical request repeatedly. If a background generation fails, the failure notice is delivered to the
  chat automatically.

## Prompt Rules

Write one vivid paragraph covering:

- Subject, action, and scene.
- Camera behavior, such as "slow dolly-in", "static tripod shot", or "aerial orbit".
- Lighting, mood, and visual style.
- Any on-screen text, quoted exactly.
- For follow-up clips, keep character and setting descriptions consistent with the previous prompt.

## Artifact Rules

Generated videos are stored under Cuby's media directory as `vid_*` artifacts with a JSON sidecar:

- `id`: generated video id starting with `vid_`.
- `path`: local file path (returned by the tool only on non-desktop channels; desktop delivery is automatic).
- `mime`, `duration`, `resolution`, `aspect_ratio`: what was produced.

In user-facing replies, do not expose local filesystem paths and never paste or invent video URLs. In desktop chats,
just confirm the video is generating; after it finishes, keep any closing note short.
