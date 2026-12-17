import { detectVideoMime } from "../utils/media-mime.js";

const DEFAULT_VIDEO_TIMEOUT_SECONDS = 600;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MAX_VIDEO_BYTES = 256 * 1024 * 1024;

/** Terminal task states the unified relay reports. */
const SUCCESS_STATES = new Set(["SUCCESS", "SUCCEEDED", "COMPLETED", "DONE"]);
const FAILURE_STATES = new Set(["FAILURE", "FAILED", "CANCELLED", "CANCELED", "EXPIRED", "TIMEOUT"]);

export class VideoGenerationError extends Error {
  readonly status: number | null;
  readonly errorCategory: "quota_exhausted" | "model_failed" | null;

  constructor(
    message: string,
    options: { status?: number | null; errorCategory?: "quota_exhausted" | "model_failed" | null } = {},
  ) {
    super(message);
    this.name = "VideoGenerationError";
    this.status = options.status ?? null;
    this.errorCategory = options.errorCategory ?? null;
  }
}

export interface GeneratedVideoAsset {
  data: Buffer;
  mime: string;
}

export class GeneratedVideoResponse {
  videos: GeneratedVideoAsset[];
  taskId: string;
  raw: Record<string, any>;

  constructor(init: Partial<GeneratedVideoResponse> & {
    videos?: GeneratedVideoAsset[];
    taskId?: string;
    raw?: Record<string, any>;
  } = {}) {
    this.videos = init.videos ?? [];
    this.taskId = init.taskId ?? "";
    this.raw = init.raw ?? {};
  }
}

/** A task accepted by the relay; polling and downloading happen in `waitForCompletion`. */
export class SubmittedVideoTask {
  taskId: string;
  raw: Record<string, any>;
  /** Epoch ms deadline measured from submission, covering polling and download. */
  deadlineMs: number;

  constructor(init: {
    taskId: string;
    raw?: Record<string, any>;
    deadlineMs?: number;
  }) {
    this.taskId = init.taskId;
    this.raw = init.raw ?? {};
    this.deadlineMs = init.deadlineMs ?? (Date.now() + DEFAULT_VIDEO_TIMEOUT_SECONDS * 1000);
  }
}

export interface VideoGenerationArgs {
  prompt: string;
  model: string;
  /** Whole seconds; omitted lets the relay default apply. */
  duration?: number | null;
  /** Provider resolution label such as `720P` or `768P`; omitted lets the relay default apply. */
  resolution?: string | null;
  /** Aspect ratio such as `16:9`; omitted lets the relay default apply. */
  aspectRatio?: string | null;
  abortSignal?: AbortSignal | null;
}

export abstract class VideoGenerationProvider {
  static providerName = "";
  providerName = "";
  apiKey: string | null;
  apiBase: string;
  extraHeaders: Record<string, string>;
  extraBody: Record<string, any>;
  /** Total wall-clock budget for submit + polling + download, in seconds. */
  timeout: number;
  pollIntervalMs: number;
  fetchImpl: typeof fetch;

  constructor({
    apiKey,
    apiBase,
    extraHeaders,
    extraBody,
    timeout,
    pollIntervalMs,
    fetchImpl,
  }: {
    apiKey?: string | null;
    apiBase?: string | null;
    extraHeaders?: Record<string, string> | null;
    extraBody?: Record<string, any> | null;
    timeout?: number | null;
    pollIntervalMs?: number | null;
    fetchImpl?: typeof fetch | null;
  } = {}) {
    this.apiKey = apiKey ?? null;
    this.apiBase = (apiBase ?? this.defaultBaseUrl()).replace(/\/+$/, "");
    this.extraHeaders = extraHeaders ?? {};
    this.extraBody = extraBody ?? {};
    this.timeout = timeout && timeout > 0 ? timeout : DEFAULT_VIDEO_TIMEOUT_SECONDS;
    this.pollIntervalMs = pollIntervalMs && pollIntervalMs > 0 ? pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
    this.fetchImpl = fetchImpl ?? fetch;
  }

  defaultBaseUrl(): string {
    return "";
  }

  /** Submits a generation task and returns as soon as the relay accepts it. */
  abstract submit(args: VideoGenerationArgs): Promise<SubmittedVideoTask>;

  /** Polls a submitted task until it succeeds and downloads the produced video. */
  abstract waitForCompletion(
    task: SubmittedVideoTask,
    options?: { abortSignal?: AbortSignal | null },
  ): Promise<GeneratedVideoResponse>;

  /** Synchronous convenience path: submit, then wait for the video to finish. */
  async generate(args: VideoGenerationArgs): Promise<GeneratedVideoResponse> {
    const task = await this.submit(args);
    return this.waitForCompletion(task, { abortSignal: args.abortSignal });
  }
}

export type VideoGenerationProviderClass = (new (init?: any) => VideoGenerationProvider) & {
  providerName: string;
  displayName?: string;
};

const VIDEO_GEN_PROVIDERS = new Map<string, VideoGenerationProviderClass>();

export function registerVideoGenProvider(cls: VideoGenerationProviderClass): void {
  const name = cls.providerName;
  if (!name) throw new Error(`${cls.name} must set providerName`);
  VIDEO_GEN_PROVIDERS.set(name, cls);
}

export function getVideoGenProvider(name: string): VideoGenerationProviderClass | null {
  return VIDEO_GEN_PROVIDERS.get(name) ?? null;
}

export function videoGenProviderNames(): string[] {
  return [...VIDEO_GEN_PROVIDERS.keys()];
}

export function videoGenProviderLabel(name: string): string {
  return getVideoGenProvider(name)?.displayName ?? name;
}

export function videoGenProviderConfigured(name: string, config: Record<string, any>): boolean {
  if (!getVideoGenProvider(name)) return false;
  return Boolean(config.apiKey);
}

/**
 * The unified async video relay protocol used by Cuberouter (and any relay that exposes the
 * same task endpoints): `POST /video/generations` submits, `GET /video/generations/{id}` polls
 * until the task reports a `result_url`, which is then streamed to disk.
 */
export class UnifiedVideoTaskGenerationClient extends VideoGenerationProvider {
  static providerName = "openai";
  static displayName = "OpenAI-compatible video tasks";
  providerName = "openai";

  override async submit(args: VideoGenerationArgs): Promise<SubmittedVideoTask> {
    if (!this.apiKey) {
      throw new VideoGenerationError("Video generation API key is not configured.");
    }
    if (!this.apiBase) {
      throw new VideoGenerationError("Video generation API base is not configured.");
    }
    const deadline = Date.now() + this.timeout * 1000;
    const body: Record<string, any> = {
      model: args.model,
      prompt: args.prompt,
      ...(typeof args.duration === "number" && Number.isFinite(args.duration) ? { duration: args.duration } : {}),
      ...(args.resolution ? { resolution: args.resolution } : {}),
      ...(args.aspectRatio ? { ratio: args.aspectRatio } : {}),
      ...this.extraBody,
    };
    const submitted = await this.requestJson(
      "POST",
      `${this.apiBase}/video/generations`,
      body,
      deadline,
      args.abortSignal,
    );
    const submittedTask = unwrapTask(submitted);
    const taskId = stringValue(submittedTask.task_id) ?? stringValue(submittedTask.id)
      ?? stringValue((submitted as any)?.task_id) ?? stringValue((submitted as any)?.id);
    if (!taskId) {
      throw new VideoGenerationError(
        `Video generation did not return a task id: ${safeText(submitted)}`,
        { errorCategory: "model_failed" },
      );
    }
    return new SubmittedVideoTask({ taskId, raw: submittedTask, deadlineMs: deadline });
  }

  override async waitForCompletion(
    submitted: SubmittedVideoTask,
    options: { abortSignal?: AbortSignal | null } = {},
  ): Promise<GeneratedVideoResponse> {
    const taskId = submitted.taskId;
    const deadline = submitted.deadlineMs;
    const abortSignal = options.abortSignal ?? null;
    const task = await this.waitForTask(taskId, deadline, abortSignal);
    const resultUrl = findVideoUrl(task);
    if (!resultUrl) {
      throw new VideoGenerationError(
        `Video generation task ${taskId} succeeded without a downloadable video URL: ${safeText(task)}`,
        { errorCategory: "model_failed" },
      );
    }
    const asset = await this.download(resultUrl, deadline, abortSignal);
    return new GeneratedVideoResponse({ videos: [asset], taskId, raw: task });
  }

  private async waitForTask(
    taskId: string,
    deadline: number,
    abortSignal?: AbortSignal | null,
  ): Promise<Record<string, any>> {
    const taskUrl = `${this.apiBase}/video/generations/${encodeURIComponent(taskId)}`;
    while (Date.now() < deadline) {
      throwIfAborted(abortSignal);
      await sleep(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())), abortSignal);
      if (Date.now() >= deadline) break;
      let detail: Record<string, any>;
      try {
        detail = await this.requestJson("GET", taskUrl, null, deadline, abortSignal);
      } catch (error) {
        // A transient polling failure must not discard a task that is still running upstream.
        if (error instanceof VideoGenerationError && (error.status === null || error.status === 429 || error.status >= 500)) {
          continue;
        }
        throw error;
      }
      const task = unwrapTask(detail);
      const status = String(task.status ?? "").toUpperCase();
      if (SUCCESS_STATES.has(status) || task.succeeded === true || task.success === true) return task;
      if (FAILURE_STATES.has(status)) {
        const reason = failureReason(task);
        throw new VideoGenerationError(
          `Video generation task ${taskId} failed${reason ? `: ${reason}` : ""}`,
          { errorCategory: "model_failed" },
        );
      }
    }
    throwIfAborted(abortSignal);
    throw new VideoGenerationError(
      `Video generation timed out after ${this.timeout}s (task ${taskId})`,
      { errorCategory: "model_failed" },
    );
  }

  private async requestJson(
    method: "GET" | "POST",
    url: string,
    body: Record<string, any> | null,
    deadline: number,
    abortSignal?: AbortSignal | null,
  ): Promise<Record<string, any>> {
    const remaining = Math.max(1, deadline - Date.now());
    const response = await this.fetchWithTimeout(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...this.extraHeaders,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, remaining, abortSignal);
    const text = await response.text().catch(() => "");
    let json: Record<string, any> | null = null;
    try {
      const parsed = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed;
    } catch {
      json = null;
    }
    if (!response.ok) {
      throw new VideoGenerationError(
        `Video generation request failed (HTTP ${response.status}): ${messageFromPayload(json, text)}`,
        { status: response.status, errorCategory: classifyError(response.status, text) },
      );
    }
    if (!json) {
      throw new VideoGenerationError(
        `Video generation returned a non-JSON response: ${text.slice(0, 200)}`,
        { status: response.status, errorCategory: "model_failed" },
      );
    }
    return json;
  }

  private async download(
    url: string,
    deadline: number,
    abortSignal?: AbortSignal | null,
  ): Promise<GeneratedVideoAsset> {
    const remaining = Math.max(1, deadline - Date.now());
    // Only send the credential back to the relay itself: the result URL is a signed object-store
    // link on another origin, and attaching the bearer there would hand the key to a third party.
    const headers: Record<string, string> = isSameOrigin(url, this.apiBase)
      ? { Authorization: `Bearer ${this.apiKey}`, ...this.extraHeaders }
      : {};
    let response: Response;
    try {
      response = await this.fetchWithTimeout(url, { method: "GET", headers }, remaining, abortSignal);
    } catch (error) {
      throw wrapTransportError(error, abortSignal, "downloading the generated video");
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new VideoGenerationError(
        `Downloading the generated video failed (HTTP ${response.status}): ${text.slice(0, 200)}`,
        { status: response.status, errorCategory: "model_failed" },
      );
    }
    const declared = response.headers.get("content-type");
    const length = Number(response.headers.get("content-length") ?? NaN);
    if (Number.isFinite(length) && length > MAX_VIDEO_BYTES) {
      throw new VideoGenerationError("Generated video exceeds the size limit", { errorCategory: "model_failed" });
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (!data.length) {
      throw new VideoGenerationError("Generated video was empty", { errorCategory: "model_failed" });
    }
    if (data.length > MAX_VIDEO_BYTES) {
      throw new VideoGenerationError("Generated video exceeds the size limit", { errorCategory: "model_failed" });
    }
    const mime = detectVideoMime(data, { declared, url });
    if (!mime) {
      throw new VideoGenerationError(
        `Downloaded file is not a supported video (content-type: ${declared ?? "unknown"})`,
        { errorCategory: "model_failed" },
      );
    }
    return { data, mime };
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    abortSignal?: AbortSignal | null,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const onAbort = () => controller.abort(abortSignal?.reason ?? new Error("aborted"));
    if (abortSignal) {
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      throw wrapTransportError(error, abortSignal);
    } finally {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
    }
  }
}

registerVideoGenProvider(UnifiedVideoTaskGenerationClient);

function sleep(ms: number, abortSignal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

function throwIfAborted(abortSignal?: AbortSignal | null): void {
  if (abortSignal?.aborted) {
    throw new VideoGenerationError("Video generation was cancelled", { errorCategory: "model_failed" });
  }
}

function wrapTransportError(error: unknown, abortSignal?: AbortSignal | null, action = "video generation"): VideoGenerationError {
  if (error instanceof VideoGenerationError) return error;
  if (abortSignal?.aborted) {
    return new VideoGenerationError("Video generation was cancelled", { errorCategory: "model_failed" });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new VideoGenerationError(`${action} failed: ${message}`, { errorCategory: "model_failed" });
}

function unwrapTask(json: unknown): Record<string, any> {
  let node: any = json && typeof json === "object" ? json : {};
  for (let depth = 0; depth < 3; depth += 1) {
    if (looksLikeTask(node)) return node;
    const inner = node?.data;
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) break;
    node = inner;
  }
  return node && typeof node === "object" ? node : {};
}

function looksLikeTask(value: any): boolean {
  return Boolean(value) && typeof value === "object" && (
    typeof value.status === "string"
    || typeof value.result_url === "string"
    || typeof value.task_id === "string"
  );
}

function findVideoUrl(task: unknown, depth = 0): string | null {
  if (!task || typeof task !== "object" || Array.isArray(task) || depth > 4) return null;
  const record = task as Record<string, unknown>;
  for (const key of ["result_url", "resultUrl", "video_url", "videoUrl"]) {
    const value = record[key];
    if (typeof value === "string" && /^https?:\/\//i.test(value)) return value;
  }
  for (const key of ["content", "output", "result", "data"]) {
    const found = findVideoUrl(record[key], depth + 1);
    if (found) return found;
  }
  return null;
}

function failureReason(task: Record<string, any>): string {
  const direct = task.fail_reason ?? task.failReason ?? task.error ?? task.message;
  if (typeof direct === "string" && direct.trim()) return direct.trim().slice(0, 300);
  if (direct && typeof direct === "object") {
    const nested = (direct as any).message ?? (direct as any).error;
    if (typeof nested === "string" && nested.trim()) return nested.trim().slice(0, 300);
  }
  return typeof task.status === "string" ? task.status : "";
}

function messageFromPayload(json: Record<string, any> | null, text: string): string {
  if (json) {
    const error = json.error;
    if (typeof error === "string" && error.trim()) return error.trim().slice(0, 300);
    if (error && typeof error === "object" && typeof (error as any).message === "string") {
      return (error as any).message.trim().slice(0, 300);
    }
    if (typeof json.message === "string" && json.message.trim()) return json.message.trim().slice(0, 300);
  }
  return (text || "empty response").slice(0, 300);
}

function classifyError(status: number, text: string): "quota_exhausted" | "model_failed" {
  if (status === 402 || status === 429) return "quota_exhausted";
  return /quota|insufficient|balance|余额|额度|40309/i.test(text) ? "quota_exhausted" : "model_failed";
}

function isSameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function safeText(value: unknown): string {
  try {
    return JSON.stringify(value).slice(0, 300);
  } catch {
    return String(value).slice(0, 300);
  }
}
