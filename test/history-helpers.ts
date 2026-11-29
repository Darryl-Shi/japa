import type { EntryRecord } from "@earendil-works/pi-durable";

export type Call = { name: string; args: Record<string, unknown>; result?: string };

const entry = (id: number, kind: string, message?: object, extra: object = {}) =>
  ({ id, conversationId: 1, kind, model: message && [message], ...extra }) as unknown as EntryRecord;

const input = (id: number, text: string, at?: number) =>
  entry(id, "pi.user", { role: "user", content: text, ...(at === undefined ? {} : { timestamp: at }) });

/** The tool call id of the result entry `id`. */
const callId = (id: number) => `call-${id}`;

/** A user input. */
export const you = (id: number, text: string, at?: number): EntryRecord => input(id, text, at);

/** An automated input, such as `[job 68 "Cleanup" done] …`. */
export const auto = (id: number, text: string, at?: number): EntryRecord => input(id, text, at);

/** A result entry for the call `call-<id>`. */
export const toolResult = (id: number, name: string, text: string): EntryRecord =>
  entry(id, "pi.tool-result", {
    role: "toolResult",
    toolCallId: callId(id),
    toolName: name,
    content: [{ type: "text", text }],
  });

/** A result entry for `message_user` at `call-<id>`. */
export const userMessageResult = (id: number, text: string, at?: number, urgent?: boolean): EntryRecord =>
  entry(id, "pi.tool-result", {
    role: "toolResult",
    toolCallId: callId(id),
    toolName: "message_user",
    isError: false,
    content: [{ type: "text", text: "Sent." }],
    details: { message: { text, ...(urgent ? { urgent: true } : {}) } },
    ...(at === undefined ? {} : { timestamp: at }),
  });

/** A plain assistant entry (internal thought + tool calls), silent unless `message_user` tool results are included. */
export function silentReply(id: number, text: string, at?: number, calls: Call[] = []): EntryRecord[] {
  const parts = [
    ...(text === "" ? [] : [{ type: "text", text }]),
    ...calls.map((c, i) => ({ type: "toolCall", id: callId(id + 1 + i), name: c.name, arguments: c.args })),
  ];
  const results = calls.flatMap((c, i) => (c.result === undefined ? [] : [toolResult(id + 1 + i, c.name, c.result)]));
  const message = { role: "assistant", content: parts, ...(at === undefined ? {} : { timestamp: at }) };
  return [entry(id, "pi.assistant", message), ...results];
}

/**
 * A user-visible `message_user` result when `calls` is empty and `text` is non-empty (using only `id`), or a
 * plain assistant turn otherwise.
 */
export function reply(id: number, text: string, at?: number, calls: Call[] = []): EntryRecord[] {
  if (calls.length === 0 && text !== "") return [userMessageResult(id, text, at)];
  return silentReply(id, text, at, calls);
}

/** An assistant turn that calls `message_user` with `text` alongside optional other `calls`. */
export function told(id: number, text: string, at?: number, calls: Call[] = [], urgent?: boolean): EntryRecord[] {
  const msgCall: Call = { name: "message_user", args: { text, ...(urgent ? { urgent: true } : {}) } };
  const allCalls = [msgCall, ...calls];
  const parts = allCalls.map((c, i) => ({ type: "toolCall", id: callId(id + 1 + i), name: c.name, arguments: c.args }));
  const results = [
    userMessageResult(id + 1, text, at, urgent),
    ...calls.flatMap((c, i) => (c.result === undefined ? [] : [toolResult(id + 2 + i, c.name, c.result)])),
  ];
  const message = { role: "assistant", content: parts, ...(at === undefined ? {} : { timestamp: at }) };
  return [entry(id, "pi.assistant", message), ...results];
}

/** A context reset carrying over an earlier exchange. */
export const reset = (id: number): EntryRecord =>
  entry(id, "pi.reset", { role: "user", content: "[Your last exchange]\nuser: older" }, { head: id });
