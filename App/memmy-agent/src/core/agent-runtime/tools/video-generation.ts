import { Tool, type ToolExecutionContext } from "./base.js";
import { RequestContext, RequestContextStore } from "./context.js";
import { VideoGenerationToolConfig } from "../../../config/schema.js";
import {
  ArtifactError,
  generatedVideoToolResult,
  storeGeneratedVideoArtifact,
} from "../../../utils/artifacts.js";
import {
  GeneratedVideoResponse,
  SubmittedVideoTask,
  VideoGenerationArgs,
  VideoGenerationError,
  VideoGenerationProvider,
  getVideoGenProvider,
} from "../../../providers/video-generation.js";
import type { ResolvedModelSelection } from "../../../providers/model-catalog.js";
import {
  VideoGenerationJobManager,
  type VideoGenerationJobRecord,
} from "../video-generation-jobs.js";
import { WEBUI_LANGUAGE_METADATA_KEY } from "../../session/webui-turns.js";

export { VideoGenerationToolConfig };

type BackgroundDeliveryTarget = {
  channel: string;
  chatId: string;
  sessionKey: string;
  language: string | null;
};

export type BackgroundMessageDelivery = {
  sessionKey?: string | null;
  channel: string;
  chatId: string;
  content: string;
  media?: string[];
  metadata?: Record<string, any>;
};

type BackgroundDeliver = (message: BackgroundMessageDelivery) => Promise<void> | void;

export class VideoGenerationTool extends Tool {
  static configKey = "videoGeneration";

  config: VideoGenerationToolConfig;
  modelSelection: ResolvedModelSelection | null;
  private readonly catalogSelectionRequired: boolean;
  private readonly jobs: VideoGenerationJobManager | null;
  private readonly deliver: BackgroundDeliver | null;
  private readonly requestContext = new RequestContextStore();
  private generatedVideosThisTurn = 0;

  static configCls(): typeof VideoGenerationToolConfig {
    return VideoGenerationToolConfig;
  }

  static enabled(ctx: any): boolean {
    const cfg = ctx?.config?.videoGeneration ?? ctx?.config?.tools?.videoGeneration;
    if (!cfg?.enabled) return false;
    if (ctx?.modelSelectionResolver) {
      try {
        return Boolean(ctx.modelSelectionResolver({ capability: "video_generation" }));
      } catch {
        return false;
      }
    }
    return cfg instanceof VideoGenerationToolConfig ? cfg.enabled : new VideoGenerationToolConfig(cfg).enabled;
  }

  static create(ctx: any): Tool {
    const rawConfig = ctx?.config?.videoGeneration ?? ctx?.config?.tools?.videoGeneration ?? {};
    const config =
      rawConfig instanceof VideoGenerationToolConfig ? rawConfig : new VideoGenerationToolConfig(rawConfig);
    const catalogSelectionRequired = typeof ctx?.modelSelectionResolver === "function";
    const modelSelection = ctx?.modelSelectionResolver?.({ capability: "video_generation" }) ?? null;
    const runtimeState = ctx?.runtimeState ?? null;
    const deliver: BackgroundDeliver | null =
      runtimeState && typeof runtimeState.deliverBackgroundMessage === "function"
        ? (message: BackgroundMessageDelivery) => runtimeState.deliverBackgroundMessage(message)
        : null;
    return new VideoGenerationTool({
      config,
      modelSelection,
      catalogSelectionRequired,
      jobs: ctx?.videoGenerationJobs ?? null,
      deliver,
    });
  }

  constructor({
    config = new VideoGenerationToolConfig(),
    modelSelection = null,
    catalogSelectionRequired = false,
    jobs = null,
    deliver = null,
  }: {
    config?: VideoGenerationToolConfig;
    modelSelection?: ResolvedModelSelection | null;
    catalogSelectionRequired?: boolean;
    jobs?: VideoGenerationJobManager | null;
    deliver?: BackgroundDeliver | null;
  } = {}) {
    super();
    this.config =
      config instanceof VideoGenerationToolConfig ? config : new VideoGenerationToolConfig(config);
    this.modelSelection = modelSelection;
    this.catalogSelectionRequired = catalogSelectionRequired;
    this.jobs = jobs;
    this.deliver = deliver;
  }

  setContext(ctx: RequestContext): void {
    this.requestContext.set(ctx);
  }

  get name(): string {
    return "generate_video";
  }

  get description(): string {
    return "Start generating a video from a text prompt with the configured video model. " +
      "In desktop chats this submits a background task and returns immediately with a job id; the video usually takes 2-3 minutes and is delivered to the chat automatically, so tell the user it is generating and do not call this tool again for the same request. " +
      "On other channels the call waits for the result and returns artifact ids and local paths, which should be delivered with the message tool's media parameter.";
  }

  get parameters() {
    return {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1 },
        duration: { type: "integer", minimum: 1, maximum: 600 },
        resolution: { type: "string" },
        aspect_ratio: { type: "string" },
        aspectRatio: { type: "string" },
      },
      required: ["prompt"],
    };
  }

  providerClient(): VideoGenerationProvider | null {
    const provider = this.modelSelection?.provider;
    if (!provider) return null;
    const providerConfig = this.modelSelection?.providerConfig;
    const cls = getVideoGenProvider(provider);
    if (!cls) return null;
    return new cls({
      apiKey: providerConfig?.apiKey ?? null,
      apiBase: providerConfig?.apiBase ?? null,
      extraHeaders: providerConfig ? { ...providerConfig.extraHeaders } : {},
      extraBody: providerConfig ? { ...providerConfig.extraBody } : {},
      timeout: this.config.timeoutSeconds,
      pollIntervalMs: this.config.pollIntervalSeconds * 1000,
    });
  }

  async execute(
    params: {
      prompt?: string;
      duration?: number | null;
      resolution?: string | null;
      aspect_ratio?: string | null;
      aspectRatio?: string | null;
    } = {},
    context?: ToolExecutionContext,
  ): Promise<string> {
    if (!params.prompt?.trim()) return "Error: missing prompt";
    if (this.catalogSelectionRequired && !this.modelSelection) {
      return "Error: model_selection_unavailable";
    }
    const model = this.modelSelection?.model ?? "";
    const provider = this.modelSelection?.provider ?? "";
    if (!model.trim()) return "Error: video generation model selection is required";
    const client = this.providerClient();
    if (!client) return `Error: unsupported video generation provider '${provider}'`;

    const max = this.config.maxVideosPerTurn;
    if (max !== null && this.generatedVideosThisTurn >= max) {
      return `Error: video generation quota is exhausted for this turn (${this.generatedVideosThisTurn}/${max} videos started).`;
    }

    const duration = normalizeDuration(params.duration ?? this.config.defaultDuration);
    if (duration === "invalid") return "Error: duration must be an integer between 1 and 600 seconds";
    const resolution = normalizeLabel(params.resolution ?? this.config.defaultResolution);
    const aspectRatio = normalizeLabel(
      params.aspect_ratio ?? params.aspectRatio ?? this.config.defaultAspectRatio,
    );
    const args: VideoGenerationArgs = {
      prompt: params.prompt,
      model,
      duration,
      resolution,
      aspectRatio,
    };

    const target = this.backgroundTarget();
    if (target && client && this.jobs && this.deliver) {
      return this.executeBackground(client, args, target);
    }
    return this.executeSync(client, { ...args, abortSignal: context?.abortSignal ?? null });
  }

  private backgroundTarget(): BackgroundDeliveryTarget | null {
    if (!this.jobs || !this.deliver) return null;
    const request = this.requestContext.get();
    const channel = typeof request?.channel === "string" ? request.channel.trim() : "";
    const chatId = typeof request?.chatId === "string" ? request.chatId.trim() : "";
    if (channel !== "websocket" || !chatId) return null;
    const rawLanguage = request?.metadata?.[WEBUI_LANGUAGE_METADATA_KEY] ?? request?.metadata?.language ?? null;
    const language = typeof rawLanguage === "string" ? rawLanguage : null;
    const rawSessionKey = typeof request?.sessionKey === "string" ? request.sessionKey.trim() : "";
    return {
      channel,
      chatId,
      sessionKey: rawSessionKey || `websocket:${chatId}`,
      language,
    };
  }

  private async executeSync(
    client: VideoGenerationProvider,
    args: VideoGenerationArgs,
  ): Promise<string> {
    try {
      const response = await client.generate(args);
      const artifacts = this.storeResponseVideos(response, args);
      if (!artifacts.length) return "Error: video generation returned no videos";
      return generatedVideoToolResult(artifacts);
    } catch (error) {
      return formatGenerationError(error, this.modelSelection);
    }
  }

  private async executeBackground(
    client: VideoGenerationProvider,
    args: VideoGenerationArgs,
    target: BackgroundDeliveryTarget,
  ): Promise<string> {
    const jobs = this.jobs;
    const deliver = this.deliver;
    if (!jobs || !deliver) return this.executeSync(client, args);
    let submitted: SubmittedVideoTask;
    try {
      submitted = await client.submit({ ...args, abortSignal: null });
    } catch (error) {
      return formatGenerationError(error, this.modelSelection);
    }
    this.generatedVideosThisTurn += 1;
    const job = jobs.start<GeneratedVideoResponse>({
      prompt: args.prompt,
      model: args.model,
      provider: this.modelSelection?.provider ?? "",
      taskId: submitted.taskId,
      sessionKey: target.sessionKey,
      channel: target.channel,
      chatId: target.chatId,
      language: target.language,
      run: (abortSignal) => client.waitForCompletion(submitted, { abortSignal }),
      onSettled: async (outcome) => {
        if ("error" in outcome) {
          await this.deliverFailure(deliver, target, outcome.job, outcome.error);
          return;
        }
        try {
          const response = outcome.result;
          const artifacts = this.storeResponseVideos(response, args, { countAgainstQuota: false });
          if (!artifacts.length) throw new Error("video generation returned no videos");
          outcome.job.artifactIds = artifacts.map((artifact) => String(artifact.id));
          await deliver({
            sessionKey: target.sessionKey,
            channel: target.channel,
            chatId: target.chatId,
            content: videoReadyMessage(target.language),
            media: artifacts.map((artifact) => String(artifact.path)),
            metadata: {
              proactiveDelivery: "video_generation",
              videoGeneration: {
                jobId: outcome.job.id,
                taskId: response.taskId || submitted.taskId,
                status: "succeeded",
                artifactIds: [...outcome.job.artifactIds],
                model: args.model,
              },
            },
          });
        } catch (error) {
          await this.deliverFailure(deliver, target, outcome.job, error);
        }
      },
    });
    return JSON.stringify({
      job_id: job.id,
      status: "running",
      task_id: submitted.taskId,
      estimated_duration: "2-3 minutes",
      next_step:
        "Video generation is running in the background and usually takes 2-3 minutes. " +
        "Reply to the user now, briefly and in their language, that the video is being generated in the background (about 2-3 minutes) and will appear in this chat automatically when it is ready. " +
        "Do not call generate_video again for this request, do not call the message tool for it, and do not poll or wait; the finished video is delivered automatically.",
    });
  }

  private storeResponseVideos(
    response: GeneratedVideoResponse,
    args: VideoGenerationArgs,
    { countAgainstQuota = true }: { countAgainstQuota?: boolean } = {},
  ): Record<string, any>[] {
    const artifacts: Record<string, any>[] = [];
    const max = this.config.maxVideosPerTurn;
    for (const video of response.videos) {
      if (countAgainstQuota && max !== null && this.generatedVideosThisTurn >= max) break;
      const artifact = storeGeneratedVideoArtifact(video.data, {
        prompt: args.prompt,
        model: args.model,
        mime: video.mime,
        duration: args.duration ?? null,
        resolution: args.resolution ?? null,
        aspectRatio: args.aspectRatio ?? null,
        saveDir: this.config.saveDir,
        provider: this.modelSelection?.provider ?? "",
      });
      artifacts.push(artifact);
      if (countAgainstQuota) this.generatedVideosThisTurn += 1;
    }
    return artifacts;
  }

  private async deliverFailure(
    deliver: BackgroundDeliver,
    target: BackgroundDeliveryTarget,
    job: VideoGenerationJobRecord,
    error: unknown,
  ): Promise<void> {
    const category = error instanceof VideoGenerationError ? error.errorCategory : null;
    await deliver({
      sessionKey: target.sessionKey,
      channel: target.channel,
      chatId: target.chatId,
      content: videoFailureMessage(error, target.language),
      metadata: {
        proactiveDelivery: "video_generation",
        videoGeneration: {
          jobId: job.id,
          taskId: job.taskId,
          status: "failed",
          model: job.model,
          ...(category ? { errorCategory: category } : {}),
          error: sanitizeErrorReason(error),
        },
      },
    });
  }
}

function normalizeDuration(value: number | null | undefined): number | null | "invalid" {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 600) {
    return "invalid";
  }
  return value;
}

function normalizeLabel(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function formatGenerationError(
  error: unknown,
  modelSelection: ResolvedModelSelection | null,
): string {
  if (error instanceof ArtifactError || error instanceof VideoGenerationError || error instanceof Error) {
    if (error instanceof VideoGenerationError && error.errorCategory && modelSelection) {
      return `Error: ${error.message}\nmodel_error: ${JSON.stringify({
        category: error.errorCategory,
        presetId: modelSelection.presetId,
        source: modelSelection.source,
        provider: modelSelection.provider,
        model: modelSelection.model,
        capability: modelSelection.capability,
      })}`;
    }
    return `Error: ${error.message}`;
  }
  return `Error: ${String(error)}`;
}

function isEnglishLanguage(language: string | null | undefined): boolean {
  return String(language ?? "").toLowerCase().startsWith("en");
}

function videoReadyMessage(language: string | null | undefined): string {
  return isEnglishLanguage(language) ? "Your video is ready." : "视频生成好了，请查收。";
}

function sanitizeErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim().slice(0, 240);
}

function videoFailureMessage(error: unknown, language: string | null | undefined): string {
  const english = isEnglishLanguage(language);
  const category = error instanceof VideoGenerationError ? error.errorCategory : null;
  if (category === "quota_exhausted") {
    return english
      ? "Video generation failed: the video model quota is exhausted or the request was rate limited."
      : "视频生成失败：当前视频模型额度不足或请求过于频繁。";
  }
  const reason = sanitizeErrorReason(error);
  if (!reason) return english ? "Video generation failed." : "视频生成失败。";
  return english ? `Video generation failed: ${reason}` : `视频生成失败：${reason}`;
}
