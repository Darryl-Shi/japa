import { type EntryId, type EntryRecord, type Harness, type Storage, UserEntry } from "@earendil-works/pi-durable";
import { type AgentEvent } from "./events.ts";
import type { InputSource } from "./contracts.ts";
import { sourceOf } from "./origin.ts";
import { createSubmissionIndex, type SubmissionIndex } from "./submissions.ts";

/** A user entry's text: its message's string content, or its text blocks joined. */
function textOf(entry: EntryRecord): string {
  const message = entry.model?.[0];
  if (message === undefined || message.role !== "user") return "";
  const { content } = message;
  return typeof content === "string" ? content : content.map((b) => (b.type === "text" ? b.text : "")).join("");
}

/** The root user entries in a batch of events: a snapshot's and each `message_end`'s. */
function userEntries(events: readonly AgentEvent[]): EntryRecord[] {
  const entries = events.flatMap((e) =>
    e.type === "snapshot" ? e.entries : e.type === "message_end" ? [e.entry] : [],
  );
  return entries.filter((e) => e.kind === UserEntry.kind);
}

export type Sources = {
  /** The source of every root user entry in `events`; an entry with no submission record found is a person's. */
  of(events: readonly AgentEvent[]): Promise<Map<EntryId, InputSource>>;
  stop(): void;
};

/**
 * Tracks the root's input submissions (via `submissions`, or a local `SubmissionIndex` when omitted) to tell each root
 * user entry's source. A person's input's typed text and files are parsed from its notes under `home` (see `sourceOf`).
 */
export async function watchSources(
  harness: Harness,
  storage: Storage,
  home?: string,
  submissions?: SubmissionIndex,
): Promise<Sources> {
  const owned = submissions === undefined;
  const index = submissions ?? (await createSubmissionIndex(harness, storage));
  return {
    async of(events) {
      const entries = userEntries(events);
      await index.ensure(entries.map((e) => e.id));
      // No record found: `sourceOf(undefined)`, a person's.
      return new Map(entries.map((e) => [e.id, sourceOf(index.requestId(e.id), textOf(e), home)]));
    },
    stop: () => {
      if (owned) index.stop();
    },
  };
}
