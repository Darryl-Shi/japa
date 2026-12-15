// The root conversation as the web UI shows it, projecting kernel transcript events into UI lines with opaque file refs.
import { statSync } from "node:fs";
import type { EntryId } from "@earendil-works/pi-durable";
import type { AgentEvent } from "../../src/kernel/events.ts";
import {
  applyTranscriptEvents,
  emptyTranscriptState,
  type InputSource,
  type TranscriptFile,
  type TranscriptLine,
  type TranscriptState,
} from "japa/sdk";
import type { FileView, Line } from "./app/src/lib/protocol.ts";

/** A transcript file as the download endpoint serves it; `upload`: from a person's input (under `<home>/attachments/`). */
export type FileRef = { path: string; name: string; mimeType: string; upload: boolean };

/**
 * The projection. `files` maps each `FileView.id` in `lines` to its file on the host (the host path never goes into a
 * line); a snapshot rebuilds it, appended entries add to it.
 */
export type Transcript = { lines: Line[]; streaming: string; busy: boolean; files: Map<string, FileRef> };

export const emptyTranscript = (): Transcript => ({ lines: [], streaming: "", busy: false, files: new Map() });

const humanTurnByLines = new WeakMap<readonly Line[], boolean>();

/**
 * The file's size in bytes: `known`, else read from the host now; with `exact` (an upload, whose note's size is
 * rounded) read from the host first. Undefined when neither works.
 */
function sizeOf(path: string, known: number | undefined, exact: boolean): number | undefined {
  const valid = typeof known === "number" && Number.isFinite(known) && known >= 0;
  if (valid && !exact) return known;
  try {
    const info = statSync(path);
    if (info.isFile()) return info.size;
  } catch {}
  return valid ? known : undefined;
}

function toFileView(f: TranscriptFile, files: Map<string, FileRef>): FileView {
  files.set(f.id, { path: f.path, name: f.name, mimeType: f.mimeType, upload: f.upload });
  const known = sizeOf(f.path, f.size, f.upload);
  return { id: f.id, name: f.name, mimeType: f.mimeType, ...(known !== undefined && { size: known }) };
}

function toWebLine(line: TranscriptLine, files: Map<string, FileRef>): Line {
  if (line.kind === "user") {
    const views = line.files?.map((f) => toFileView(f, files));
    return { kind: "user", text: line.text, ...(views !== undefined && views.length > 0 && { files: views }) };
  }
  if (line.kind === "file") {
    return {
      kind: "file",
      file: toFileView(line.file, files),
      ...(line.caption !== undefined && { caption: line.caption }),
    };
  }
  return line;
}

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
    lines: [],
    streaming: t.streaming,
    busy: t.busy,
    humanTurn: humanTurnByLines.get(t.lines) ?? emptyTranscriptState().humanTurn,
  };
  let lines = t.lines;
  let files = t.files;

  for (const e of events) {
    if (e.type === "snapshot") {
      state = applyTranscriptEvents(emptyTranscriptState(), [e], sources);
      const nextFiles = new Map<string, FileRef>();
      lines = state.lines.map((l) => toWebLine(l, nextFiles));
      files = nextFiles;
      continue;
    }
    const beforeLen = state.lines.length;
    state = applyTranscriptEvents(state, [e], sources);
    if (state.lines.length > beforeLen) {
      const addedFiles = new Map<string, FileRef>();
      const addedLines = state.lines.slice(beforeLen).map((l) => toWebLine(l, addedFiles));
      lines = [...lines, ...addedLines];
      if (addedFiles.size > 0) files = new Map([...files, ...addedFiles]);
    }
  }

  humanTurnByLines.set(lines, state.humanTurn);
  return { lines, streaming: state.streaming, busy: state.busy, files };
}
