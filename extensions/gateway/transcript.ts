import type { EntryId } from "@earendil-works/pi-durable";
import type { AgentEvent } from "../../src/kernel/events.ts";
import {
  applyTranscriptEvents,
  emptyTranscriptState,
  type InputSource,
  type TranscriptLine,
  type TranscriptState,
} from "../../src/sdk.ts";

/** `user` is only a person's input; `assistant` is `message_user`; `internal: true` entries appear only when Activity is shown. */
export type Line = TranscriptLine;
export type Transcript = { lines: Line[]; streaming: string; busy: boolean };

const humanTurnByLines = new WeakMap<readonly Line[], boolean>();

/**
 * Returns the transcript after `events`; a `snapshot` event resets it. `sources` (the batch's, from
 * `SurfaceContext.root.events`) tells a person's input from a job report or a kernel note; a user entry without one is
 * a person's.
 */
export function applyEvents(
  t: Transcript,
  events: readonly AgentEvent[],
  sources: ReadonlyMap<EntryId, InputSource> = new Map(),
): Transcript {
  let state: TranscriptState = {
    lines: t.lines,
    streaming: t.streaming,
    busy: t.busy,
    humanTurn: humanTurnByLines.get(t.lines) ?? emptyTranscriptState().humanTurn,
  };
  state = applyTranscriptEvents(state, events, sources);
  humanTurnByLines.set(state.lines, state.humanTurn);
  return { lines: state.lines, streaming: state.streaming, busy: state.busy };
}

const PREFIX = { user: "› ", assistant: "", tool: "", info: "! " } as const;
const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;

/** How `japa chat` prints a line: a person's input after `› `, a report under `◆ job "<title>" <status>`, notes/thoughts muted. */
export function lineText(line: Line): string {
  if (line.kind === "report") return `◆ job "${line.title}" ${line.status}${line.text === "" ? "" : `\n${line.text}`}`;
  if (line.kind === "note") return dim(`· ${line.text}`);
  if (line.kind === "thought") return dim(`⋯ ${line.text}`);
  if (line.kind === "file") {
    return line.caption ? `📎 ${line.file.path}\n${line.caption}` : `📎 ${line.file.path}`;
  }
  return PREFIX[line.kind] + line.text;
}
