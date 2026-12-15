import type { EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type { AgentEvent } from "./events.ts";
import type { InputSource } from "./contracts.ts";
import { sentUserMessage } from "./message-user.ts";
import { sentFile } from "./send-file.ts";

/** File attached to a user message (`upload: true`) or sent by the CoS via `send_file` (`upload: false`). */
export type TranscriptFile = {
  id: string;
  path: string;
  name: string;
  mimeType: string;
  size?: number;
  upload: boolean;
};

/**
 * One projected line of the root conversation. Human-facing lines (`user`, `assistant` from `message_user`, `file`
 * from `send_file`, and `info` errors on human turns) appear in the default transcript; entries marked `internal: true`
 * (`thought`, `tool`, `report`, `note`, retries, and background errors) are Activity-only details.
 */
export type TranscriptLine =
  | { kind: "user"; text: string; files?: TranscriptFile[] }
  | { kind: "assistant"; text: string }
  | { kind: "file"; file: TranscriptFile; caption?: string }
  | { kind: "info"; text: string; internal?: true }
  | { kind: "thought"; text: string; internal: true }
  | { kind: "tool"; text: string; internal: true }
  | { kind: "report"; jobId: string; title: string; status: string; text: string; internal: true }
  | { kind: "note"; text: string; internal: true };

/** Projection state across batches of root `AgentEvent`s. */
export type TranscriptState = {
  lines: TranscriptLine[];
  streaming: string;
  busy: boolean;
  humanTurn: boolean;
};

/** Initial empty transcript projection state. */
export const emptyTranscriptState = (): TranscriptState => ({
  lines: [],
  streaming: "",
  busy: false,
  humanTurn: true,
});

function textOf(blocks: readonly { type: string; text?: string }[]): string {
  return blocks.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
}

function linesOfEntry(
  entry: EntryRecord,
  source: InputSource | undefined,
  humanTurn: boolean,
): { lines: TranscriptLine[]; humanTurn: boolean } {
  // Reset handoffs and compaction summaries are for the model, not the transcript.
  if (entry.kind === "pi.reset" || entry.kind === "pi.compaction") return { lines: [], humanTurn };
  let index = 0;
  let currentHuman = humanTurn;
  const lines: TranscriptLine[] = [];

  for (const m of entry.model ?? []) {
    if (m.role === "user") {
      if (source?.type === "job_report") {
        currentHuman = false;
        const { jobId, title, status, text } = source;
        lines.push({ kind: "report", jobId, title, status, text, internal: true });
        continue;
      }
      const content = typeof m.content === "string" ? m.content : textOf(m.content);
      if (source?.type === "note") {
        currentHuman = false;
        lines.push({ kind: "note", text: content, internal: true });
        continue;
      }
      currentHuman = true;
      if (source?.type !== "person" || typeof source.text !== "string") {
        lines.push({ kind: "user", text: content });
        continue;
      }
      const attached = Array.isArray(source.files) ? source.files : [];
      const files: TranscriptFile[] = attached
        .filter((f) => typeof f?.path === "string" && typeof f.name === "string")
        .map((f) => ({
          id: `${entry.id}-${index++}`,
          path: f.path,
          name: f.name,
          mimeType: f.mimeType || "application/octet-stream",
          ...(typeof f.size === "number" ? { size: f.size } : {}),
          upload: true,
        }));
      lines.push({ kind: "user", text: source.text, ...(files.length > 0 && { files }) });
      continue;
    }

    if (m.role === "toolResult") {
      const userMsg = sentUserMessage(m);
      if (userMsg !== undefined) lines.push({ kind: "assistant", text: userMsg.text });
      const sent = sentFile(m);
      if (sent !== undefined) {
        const file: TranscriptFile = {
          id: `${entry.id}-${index++}`,
          path: sent.path,
          name: sent.name,
          mimeType: sent.mimeType,
          ...(sent.size !== undefined ? { size: sent.size } : {}),
          upload: false,
        };
        lines.push({ kind: "file", file, ...(sent.caption !== undefined && { caption: sent.caption }) });
      }
      continue;
    }

    if (m.role !== "assistant") continue;
    const text = textOf(m.content);
    if (text !== "") lines.push({ kind: "thought", text, internal: true });
    for (const b of m.content) if (b.type === "toolCall") lines.push({ kind: "tool", text: `⚙ ${b.name}`, internal: true });
    if (m.errorMessage) lines.push({ kind: "info", text: m.errorMessage, ...(currentHuman ? {} : { internal: true }) });
  }

  return { lines, humanTurn: currentHuman };
}

/**
 * Returns the transcript state after applying `events`; a `snapshot` resets it. `sources` classifies each root user
 * entry (`person`, `job_report`, `note`); an entry without a source defaults to `person`.
 */
export function applyTranscriptEvents(
  state: TranscriptState,
  events: readonly AgentEvent[],
  sources: ReadonlyMap<EntryId, InputSource> = new Map(),
): TranscriptState {
  for (const e of events) {
    switch (e.type) {
      case "snapshot": {
        const lines: TranscriptLine[] = [];
        let humanTurn = true;
        for (const entry of e.entries) {
          const next = linesOfEntry(entry, sources.get(entry.id), humanTurn);
          lines.push(...next.lines);
          humanTurn = next.humanTurn;
        }
        state = { lines, streaming: e.generation?.message ? textOf(e.generation.message.content) : "", busy: e.run !== undefined, humanTurn };
        break;
      }
      case "message_start":
        // A streamed reply's first text may come with its start rather than as a delta.
        if (e.message.role === "assistant") state = { ...state, streaming: textOf(e.message.content) };
        break;
      case "message_update": {
        const deltas = e.changes.map((c) => (c.type === "text_delta" ? c.delta : ""));
        state = { ...state, streaming: state.streaming + deltas.join("") };
        break;
      }
      case "message_end": {
        const next = linesOfEntry(e.entry, sources.get(e.entry.id), state.humanTurn);
        state = {
          ...state,
          lines: [...state.lines, ...next.lines],
          streaming: "",
          humanTurn: next.humanTurn,
        };
        break;
      }
      case "run_start":
      case "run_end":
        state = { ...state, busy: e.type === "run_start" };
        break;
      case "auto_retry_start":
        state = {
          ...state,
          lines: [...state.lines, { kind: "info", text: `retrying: ${e.errorMessage}`, internal: true }],
        };
        break;
    }
  }
  return state;
}
