import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Conversation,
  type EntryId,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Storage,
  ToolResultEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import type { Origin, Reply } from "./contracts.ts";
import { JobsDoc } from "./jobs/state.ts";
import { sentUserMessage } from "./message-user.ts";
import { originOf } from "./origin.ts";
import { sentFile } from "./send-file.ts";
import { createSubmissionIndex, scanAll, type SubmissionIndex } from "./submissions.ts";

/**
 * Delivers, in entry order and one at a time, each successful `message_user` call, each successful `send_file` result,
 * and (on human-initiated turns only) assistant error messages. Plain assistant text is internal reasoning and never
 * delivered. Job reports route back to the job's originating surface when known (`Job.originSurface`), unless
 * `urgent: true` overrides to `"proactive"`. Starts after the entry `after`, or from the newest entry when absent.
 */
export async function watchReplies(
  harness: Harness,
  storage: Storage,
  root: Conversation,
  listener: (r: Reply) => void | Promise<void>,
  after?: string,
  submissions?: SubmissionIndex,
): Promise<{ stop(): Promise<void> }> {
  const owned = submissions === undefined;
  const index = submissions ?? (await createSubmissionIndex(harness, storage));
  let last = 0; // the newest entry seen
  let humanTurn = true;
  let replyOrigin: Origin = { surface: "gateway" };

  async function resolveTurnOrigin(requestId: string | undefined): Promise<{ human: boolean; origin: Origin }> {
    const origin = originOf(requestId);
    if (origin !== "proactive") return { human: true, origin };
    if (requestId?.startsWith("report:")) {
      const jobId = requestId.split(":")[1];
      if (jobId) {
        const job = (await harness.snapshot(JobsDoc, ROOT_CONVERSATION_ID, ctx))?.jobs[jobId];
        if (job?.originSurface !== undefined) return { human: false, origin: job.originSurface };
      }
    }
    return { human: false, origin: "proactive" };
  }

  async function deliver(r: Reply) {
    try {
      await listener(r);
    } catch (error) {
      console.error(error);
    }
  }

  async function pump() {
    const minEntryId = (last + 1) as EntryId;
    const entries = await scanAll((cursor) => root.entries({ minEntryId }, 200, cursor, ctx));
    const userIds = entries.filter((e) => e.kind === UserEntry.kind).map((e) => e.id);
    if (userIds.length > 0) await index.ensure(userIds);
    for (const e of entries.toReversed()) {
      if (e.kind === UserEntry.kind && index.has(e.id)) {
        const resolved = await resolveTurnOrigin(index.requestId(e.id));
        humanTurn = resolved.human;
        replyOrigin = resolved.origin;
      }
      if (e.kind === AssistantEntry.kind) {
        const message = e.model![0] as AssistantMessage;
        if (humanTurn && message.errorMessage) {
          await deliver({ cursor: String(e.id), origin: replyOrigin, text: message.errorMessage });
        }
      }
      if (e.kind === ToolResultEntry.kind) {
        const msg = e.model![0] as ToolResultMessage;
        const userMsg = sentUserMessage(msg);
        if (userMsg !== undefined) {
          const origin = userMsg.urgent ? "proactive" : replyOrigin;
          await deliver({ cursor: String(e.id), origin, text: userMsg.text });
        }
        const file = sentFile(msg);
        if (file !== undefined && file.size !== undefined) {
          await deliver({
            cursor: String(e.id),
            origin: replyOrigin,
            text: file.caption ?? "",
            file: {
              path: file.path,
              name: file.name,
              mimeType: file.mimeType,
              size: file.size,
              ...(file.caption !== undefined ? { caption: file.caption } : {}),
            },
          });
        }
      }
      last = e.id;
    }
  }
  // One pump at a time, after the setup below; wakes while one is queued fold into it.
  let running: Promise<void> = Promise.resolve();
  let queued = false;
  function wake() {
    if (queued) return;
    queued = true;
    running = running.then(() => {
      queued = false;
      return pump();
    });
  }

  const unsubscribe = harness.observeCommits({ advance: ({ changes }) => {
    for (const change of changes) {
      if (change.type === "entry" && change.value.conversationId === root.id) wake();
    }
  }, end: () => {} }).detach;
  running = (async () => {
    last = after !== undefined ? Number(after) : ((await root.entries({}, 1, undefined, ctx)).items[0]?.id ?? 0);
    const req = index.latestRequestIdAtOrBefore(last as EntryId);
    if (req !== undefined) {
      const resolved = await resolveTurnOrigin(req);
      humanTurn = resolved.human;
      replyOrigin = resolved.origin;
    }
  })();
  await running;
  wake(); // catch up
  return {
    stop: async () => {
      unsubscribe();
      await running;
      if (owned) index.stop();
    },
  };
}
