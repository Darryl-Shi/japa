import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type Conversation,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type InboxState,
  type LiveState,
  UsageDoc,
} from "@earendil-works/pi-durable";
import type { AgentEvent, SnapshotEvent } from "./event-types.ts";
export type { AgentEvent } from "./event-types.ts";

const EMPTY_AGENT = AgentDoc.definition.initial();
const EMPTY_USAGE = UsageDoc.definition.initial();
const liveOf = (view: ConversationView): LiveState => (view.docs["pi.live"] ?? {}) as LiveState;

function snapshotOf(view: ConversationView): SnapshotEvent {
  const live = liveOf(view);
  return {
    type: "snapshot",
    entries: view.entries,
    ...(live.run === undefined ? {} : { run: { inputs: live.run.inputs } }),
    ...(live.generation === undefined ? {} : { generation: live.generation }),
    tools: live.tools ?? [],
    compactions: live.compactions ?? [],
    inbox: ((view.docs["pi.inbox"] as InboxState | undefined)?.items ?? []).map(({ id, mode }) => ({ id, mode })),
    agent: (view.docs["pi.agent"] ?? EMPTY_AGENT) as SnapshotEvent["agent"],
    usage: (view.docs["pi.usage"] ?? EMPTY_USAGE) as SnapshotEvent["usage"],
  };
}

/**
 * Keep japa's surface protocol over Pi's public conversation watch. Watches fold commits and bound their transcript
 * window; page any missing entries before emitting them, so a slow surface never silently loses completed messages.
 * Streaming progress is a full replacement, allowing a folded watch to resume without reconstructing lost deltas.
 */
export async function watchEvents(root: Conversation, context: Context) {
  const watch = await root.watch(context, { min: 200, max: 400 });
  const snapshot = snapshotOf(watch.value);
  let last = snapshot.entries.at(-1)?.id ?? watch.value.before ?? (0 as EntryId);
  let previousView = watch.value;
  let previous = snapshot;

  return {
    snapshot,
    start(listener: (events: readonly AgentEvent[]) => Promise<void>) {
      watch.start(async (call) => {
        if (call.kind === "failed") throw call.error;
        const current = snapshotOf(call.value);
        const live = liveOf(call.value);
        const before = liveOf(previousView);
        const events: AgentEvent[] = [];
        const newest = current.entries.at(-1)?.id ?? last;
        let entries: readonly EntryRecord[] = current.entries.filter((entry) => entry.id > last);
        if (call.value.before !== undefined && call.value.before > last) {
          const missing: EntryRecord[] = [];
          let cursor;
          do {
            const page = await root.entries(
              { minEntryId: (last + 1) as EntryId, maxEntryId: newest, order: "ascending" },
              200, cursor, context,
            );
            missing.push(...page.items);
            cursor = page.next;
          } while (cursor !== undefined);
          entries = missing;
        }

        for (const entry of entries) {
          events.push({ type: entry.model?.[0] === undefined ? "entry_appended" : "message_end", entry });
          last = entry.id;
        }
        const partial = current.generation?.message;
        if (partial !== previous.generation?.message) {
          const message: AssistantMessage | undefined = partial ?? (previous.generation?.message && {
            ...previous.generation.message, content: [],
          });
          if (message !== undefined) events.push({ type: "message_start", message });
        }

        const oldSlots = new Map((before.tools ?? []).map((slot) => [slot.callId, slot]));
        const slots = new Map((live.tools ?? []).map((slot) => [slot.callId, slot]));
        for (const slot of slots.values()) {
          const old = oldSlots.get(slot.callId);
          if (slot.status === "running" && old?.status !== "running") {
            const messages = [...previous.entries, ...entries].flatMap((entry) => entry.model ?? []);
            const args = messages.flatMap((message) => message.role === "assistant" ? message.content : [])
              .findLast((block) => block.type === "toolCall" && block.id === slot.callId);
            events.push({
              type: "tool_execution_start", toolCallId: slot.callId, toolName: slot.name,
              args: args?.type === "toolCall" ? JSON.parse(JSON.stringify(args.arguments)) : {},
            });
          }
          if (slot.status === "running" && slot !== old) {
            events.push({
              type: "tool_execution_update", toolCallId: slot.callId, toolName: slot.name,
              ...(slot.output === undefined ? {} : { output: { set: slot.output } }),
              ...(slot.details === undefined ? {} : { details: slot.details }),
              ...(slot.diagnostics === undefined ? {} : { diagnostics: slot.diagnostics }),
            });
          }
          if (slot.status === "done" && old?.status !== "done") {
            events.push({
              type: "tool_execution_end", toolCallId: slot.callId, toolName: slot.name,
              entry: entries.find((entry) => entry.id === slot.entry),
            });
          }
        }
        for (const old of oldSlots.values()) {
          if (old.status !== "done" && !slots.has(old.callId)) {
            events.push({ type: "tool_execution_end", toolCallId: old.callId, toolName: old.name });
          }
        }
        if (current.generation?.retry !== undefined && current.generation.retry.at !== previous.generation?.retry?.at) {
          const { at, error } = current.generation.retry;
          events.push({ type: "auto_retry_start", attempt: current.generation.attempt, at, errorMessage: error });
        } else if (previous.generation?.retry !== undefined && current.generation?.retry === undefined) {
          events.push({ type: "auto_retry_end", attempt: previous.generation.attempt });
        }
        if (current.generation?.deferred !== undefined &&
            current.generation.deferred.pollAt !== previous.generation?.deferred?.pollAt) {
          events.push({ type: "deferred_poll", pollAt: current.generation.deferred.pollAt });
        }
        for (const status of current.compactions) {
          if (!previous.compactions.some((old) => old.taskId === status.taskId)) {
            events.push({ type: "compaction_start", taskId: status.taskId, reason: status.trigger, blocking: status.blocking });
          }
        }
        for (const status of previous.compactions) {
          if (!current.compactions.some((next) => next.taskId === status.taskId)) {
            events.push({ type: "compaction_end", taskId: status.taskId, reason: status.trigger });
          }
        }
        const changedRun = before.run?.first !== live.run?.first ||
          (before.run?.inputs[0] !== undefined && live.run?.inputs[0] !== undefined &&
            before.run.inputs[0] !== live.run.inputs[0]);
        if (before.run !== undefined && (live.run === undefined || changedRun)) {
          events.push({ type: "run_end", inputs: before.run.inputs });
        }
        if (live.run !== undefined && (before.run === undefined || changedRun)) {
          events.push({ type: "run_start", inputs: live.run.inputs });
        }
        if (before.run?.taskId !== live.run?.taskId) {
          if (before.run !== undefined) events.push({ type: "turn_end" });
          if (live.run !== undefined) events.push({ type: "turn_start" });
        }
        if (call.value.docs["pi.inbox"] !== previousView.docs["pi.inbox"]) {
          events.push({ type: "inbox_update", items: current.inbox });
        }
        if (current.agent !== previous.agent) events.push({ type: "agent_changed", agent: current.agent });
        if (current.usage !== previous.usage) events.push({ type: "usage_changed", usage: current.usage });
        previous = current;
        previousView = call.value;
        if (events.length > 0) await listener(events);
      });
    },
    stop: () => watch.stop(),
  };
}
