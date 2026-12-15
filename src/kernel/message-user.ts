import { type ToolResultMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defineTool } from "./tools.ts";

export type OutgoingUserMessage = { text: string; urgent?: boolean };

/** The message a successful `message_user` result recorded in its details; undefined for anything else. */
export function sentUserMessage(message: ToolResultMessage): OutgoingUserMessage | undefined {
  if (message.toolName !== "message_user" || message.isError) return undefined;
  const msg = (message.details as { message?: unknown } | undefined)?.message as
    | Partial<OutgoingUserMessage>
    | undefined;
  if (typeof msg !== "object" || msg === null) return undefined;
  const { text, urgent } = msg;
  if (typeof text !== "string" || text.trim() === "") return undefined;
  if (urgent !== undefined && typeof urgent !== "boolean") return undefined;
  return { text, ...(urgent ? { urgent: true } : {}) };
}

/**
 * The CoS's explicit human-facing message tool. All turns are silent by default: plain assistant text is internal
 * reasoning and never delivered to the user unless this tool (or `send_file`) is called.
 */
export const messageUser = defineTool({
  name: "message_user",
  description:
    "Send a markdown message to the user. Your normal text output is internal reasoning and is NEVER shown to the " +
    "user — call this tool whenever you actually want the user to see a message. Set `urgent: true` only when you " +
    "need to alert the user's notification channel (e.g. Telegram) even if the work started on another surface.",
  parameters: Type.Object({
    text: Type.String({ description: "Markdown message to deliver to the user." }),
    urgent: Type.Optional(
      Type.Boolean({ description: "Alert the user's proactive notification channel even if started elsewhere." }),
    ),
  }),
  execute: async ({ text, urgent }) => {
    if (text.trim() === "") {
      return { content: [{ type: "text" as const, text: "Message text cannot be empty." }], isError: true };
    }
    const message: OutgoingUserMessage = { text, ...(urgent ? { urgent: true } : {}) };
    return { content: [{ type: "text" as const, text: "Sent." }], details: { message } };
  },
});
