import { defineDoc, type ConversationId, type EntryId } from "@earendil-works/pi-durable";
import type { ThinkingLevel } from "../settings.ts";

export const JOB_STATUSES = ["queued", "running", "needs_input", "done", "failed", "cancelled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const isActiveJob = (status: JobStatus): boolean =>
  status === "queued" || status === "running" || status === "needs_input";

export const isTerminalJob = (status: JobStatus): boolean =>
  status === "done" || status === "failed" || status === "cancelled";

/**
 * A job. `model` (`<provider>/<modelId>`) and `thinking` are what it runs on; one stored before jobs had them has
 * neither, and its worker profile's name in `worker`, which is ignored.
 */
export type Job = {
  id: string;
  title: string;
  brief: string;
  model?: string;
  thinking?: ThinkingLevel;
  status: JobStatus;
  conversationId: ConversationId;
  progress?: string;
  result?: string; // done: summary, needs_input: question, failed: reason
  createdAt: number;
  updatedAt: number;
  seq: number; // reports posted
  reported: EntryId[]; // answer entries already reported
  completed?: boolean; // job_complete called in the run not yet reported
  asked?: boolean; // job_ask called in the run not yet reported
  publishing?: number; // going live (see run.ts): the seq of the report its outcome line goes on
  origin?: EntryId; // the root input whose run started it; none on jobs started before origins were kept
  originSurface?: { surface: string; chat?: string }; // human surface/chat whose turn started it, if any
};

/** Why job `n` can't be messaged, nor its sandbox start, while it's `publishing`. */
export const goingLive = (n: string) => `Job ${n} is going live; message it after its report.`;

// On the root conversation.
export const JobsDoc = defineDoc<{ nextId: number; jobs: Record<string, Job> }>({
  kind: "japa.jobs",
  version: 1,
  scope: "conversation",
  checkpointWhen: () => false,
  history: "latest",
  fork: "initial",
  initial: () => ({ nextId: 1, jobs: {} }),
});

// On each job's conversation. One stored with its profile's `skills` or `environment`, from before jobs had no
// profiles, still loads; both are ignored.
export const JobDoc = defineDoc<{ jobId: string }>({
  kind: "japa.job",
  version: 1,
  scope: "conversation",
  checkpointWhen: () => false,
  history: "latest",
  fork: "initial",
  initial: () => ({ jobId: "" }),
});

export function byId(jobs: Record<string, Job>): Job[] {
  return Object.values(jobs).sort((a, b) => Number(a.id) - Number(b.id));
}

export function promote(jobs: Record<string, Job>, max: number): Job[] {
  const all = byId(jobs);
  const running = all.filter((j) => j.status === "running").length;
  return all.filter((j) => j.status === "queued").slice(0, Math.max(0, max - running));
}

export function reportText(job: Job, text: string): string {
  return `[job ${job.id} "${job.title}" ${job.status}] ${text}`;
}

function cut(text: string): string {
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

export const DAY = 86_400_000;

const active = (j: Job) => isActiveJob(j.status);

/** Active jobs, and finished ones updated in the last 24 hours. */
export function recent(jobs: Job[], now = Date.now()): Job[] {
  return jobs.filter((j) => active(j) || j.updatedAt > now - DAY);
}

/**
 * Deletes the done, failed and cancelled jobs updated before `before`, except one whose completion is not yet reported,
 * or that's going live; returns how many.
 */
export function prune(jobs: Record<string, Job>, before: number): number {
  const old = Object.values(jobs).filter(
    (j) => !active(j) && !j.completed && j.publishing === undefined && j.updatedAt < before,
  );
  for (const job of old) delete jobs[job.id];
  return old.length;
}

/** The `recent` jobs, a line each. */
export function board(jobs: Record<string, Job>, now = Date.now()): string | undefined {
  const lines = recent(byId(jobs), now).map((j) => {
    const detail = j.status === "running" ? j.progress : j.status === "queued" ? undefined : j.result;
    const first = detail?.split("\n")[0];
    return `- ${j.id} "${j.title}" ${j.status}${first ? `: ${cut(first)}` : ""}`;
  });
  return lines.length ? lines.join("\n") : undefined;
}
