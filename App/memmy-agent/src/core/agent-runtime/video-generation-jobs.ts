import { randomBytes } from "node:crypto";

export type VideoGenerationJobStatus = "running" | "succeeded" | "failed";

export interface VideoGenerationJobRecord {
  id: string;
  prompt: string;
  model: string;
  provider: string;
  taskId: string | null;
  sessionKey: string | null;
  channel: string | null;
  chatId: string | null;
  language: string | null;
  status: VideoGenerationJobStatus;
  startedAt: number;
  finishedAt: number | null;
  artifactIds: string[];
  error: string | null;
}

export type VideoGenerationJobOutcome<T> =
  | { job: VideoGenerationJobRecord; result: T; error?: never }
  | { job: VideoGenerationJobRecord; error: unknown; result?: never };

export interface StartVideoGenerationJobSpec<T> {
  prompt: string;
  model: string;
  provider: string;
  taskId?: string | null;
  sessionKey?: string | null;
  channel?: string | null;
  chatId?: string | null;
  language?: string | null;
  run: (abortSignal: AbortSignal) => Promise<T>;
  onSettled: (outcome: VideoGenerationJobOutcome<T>) => Promise<void> | void;
}

const MAX_RETAINED_FINISHED_JOBS = 50;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Tracks video generation tasks that keep running after the originating agent turn has returned.
 * The manager only owns job bookkeeping and the abort controller; artifact storage and chat delivery
 * stay in the caller's `onSettled` callback.
 */
export class VideoGenerationJobManager {
  private readonly jobs = new Map<string, VideoGenerationJobRecord>();
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();

  start<T>(spec: StartVideoGenerationJobSpec<T>): VideoGenerationJobRecord {
    const id = `vidjob_${randomBytes(6).toString("hex")}`;
    const record: VideoGenerationJobRecord = {
      id,
      prompt: spec.prompt,
      model: spec.model,
      provider: spec.provider,
      taskId: spec.taskId ?? null,
      sessionKey: spec.sessionKey ?? null,
      channel: spec.channel ?? null,
      chatId: spec.chatId ?? null,
      language: spec.language ?? null,
      status: "running",
      startedAt: Date.now(),
      finishedAt: null,
      artifactIds: [],
      error: null,
    };
    const controller = new AbortController();
    this.jobs.set(id, record);
    this.controllers.set(id, controller);
    const task = (async () => {
      try {
        const result = await spec.run(controller.signal);
        record.status = "succeeded";
        record.finishedAt = Date.now();
        try {
          await spec.onSettled({ job: record, result });
        } catch (error) {
          console.warn(
            `[video] completion handler failed for ${id}: ${errorText(error)}`,
          );
        }
      } catch (error) {
        record.status = "failed";
        record.finishedAt = Date.now();
        record.error = errorText(error);
        try {
          await spec.onSettled({ job: record, error });
        } catch (settleError) {
          console.warn(
            `[video] failure handler failed for ${id}: ${errorText(settleError)}`,
          );
        }
      } finally {
        this.controllers.delete(id);
        this.pruneFinished();
      }
    })();
    this.tasks.set(id, task);
    return record;
  }

  get(id: string): VideoGenerationJobRecord | null {
    return this.jobs.get(id) ?? null;
  }

  list(): VideoGenerationJobRecord[] {
    return [...this.jobs.values()];
  }

  runningCount(): number {
    return [...this.jobs.values()].filter((job) => job.status === "running").length;
  }

  /** Waits until the job reaches a terminal state; resolves null for an unknown id. */
  async waitFor(id: string): Promise<VideoGenerationJobRecord | null> {
    const task = this.tasks.get(id);
    if (task) await task;
    return this.jobs.get(id) ?? null;
  }

  cancel(id: string, reason: string = "cancelled"): boolean {
    const controller = this.controllers.get(id);
    if (!controller || controller.signal.aborted) return false;
    controller.abort(new Error(reason));
    return true;
  }

  private pruneFinished(): void {
    const finished = [...this.jobs.values()]
      .filter((job) => job.status !== "running")
      .sort((left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0));
    while (finished.length > MAX_RETAINED_FINISHED_JOBS) {
      const oldest = finished.shift();
      if (!oldest) break;
      this.jobs.delete(oldest.id);
      this.tasks.delete(oldest.id);
    }
  }
}
