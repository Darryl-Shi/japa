import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { type ToolResultMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defineTool } from "./tools.ts";
import type { OutgoingFile } from "./contracts.ts";
import { humanSize, mimeFromName } from "./files.ts";

/** File metadata recorded by a successful `send_file` tool result (`size` may be omitted in synthetic test fixtures). */
export type SentFile = { path: string; name: string; mimeType: string; size?: number; caption?: string };

/** The file a successful `send_file` result recorded in its details; undefined for anything else. */
export function sentFile(message: ToolResultMessage): SentFile | undefined {
  if (message.toolName !== "send_file" || message.isError) return undefined;
  const file = (message.details as { file?: unknown } | undefined)?.file as Partial<OutgoingFile> | undefined;
  if (typeof file !== "object" || file === null || typeof file.path !== "string") return undefined;
  if (file.caption !== undefined && typeof file.caption !== "string") return undefined;
  const name = typeof file.name === "string" && file.name !== "" ? file.name : "file";
  const mimeType =
    typeof file.mimeType === "string" && file.mimeType !== "" ? file.mimeType : "application/octet-stream";
  const size = typeof file.size === "number" ? file.size : undefined;
  const caption = file.caption !== undefined && file.caption !== "" ? file.caption : undefined;
  return {
    path: file.path,
    name,
    mimeType,
    ...(size !== undefined ? { size } : {}),
    ...(caption !== undefined ? { caption } : {}),
  };
}

/** The kernel's cap on a file `send_file` accepts, in bytes. */
export const MAX_SEND_BYTES = 50 * 1024 * 1024;

const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

/** `path` resolved on japa's host: absolute, or `~/`-relative; undefined otherwise. */
function resolvePath(path: string): string | undefined {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? resolve(path) : undefined;
}

/**
 * The CoS's tool to send the user a file on japa's host. It validates the path (including `isDenied` when provided) and
 * records the file in its details; the reply stream delivers it (see `watchReplies`).
 */
export function createSendFile(isDenied?: (path: string) => boolean) {
  return defineTool({
    name: "send_file",
    description:
      "Send the user a file on japa's host, such as a job's deliverable in ~/.japa/outbox/. " +
      "`path` is absolute or starts with ~/; `caption` (markdown) is optional. " +
      "Use caption or call message_user if you want accompanying text shown to the user.",
    parameters: Type.Object({ path: Type.String(), caption: Type.Optional(Type.String()) }),
    execute: async ({ path, caption }) => {
      const resolved = resolvePath(path);
      if (resolved === undefined) return reply(`The path must be absolute or start with ~/: ${path}.`);
      if (isDenied?.(resolved)) return reply("Secrets are not readable here.");
      let size: number;
      try {
        const info = await stat(resolved);
        if (!info.isFile()) return reply(`Not a file: ${path}.`);
        size = info.size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return reply(`No file at ${path}.`);
        return reply((error as Error).message);
      }
      try {
        await access(resolved, constants.R_OK);
      } catch (error) {
        return reply((error as Error).message);
      }
      if (size > MAX_SEND_BYTES) {
        const shown = humanSize(size) === humanSize(MAX_SEND_BYTES) ? `${size} bytes` : humanSize(size);
        return reply(`Too large: ${shown} (max ${humanSize(MAX_SEND_BYTES)}).`);
      }
      const name = basename(resolved);
      const file: OutgoingFile = { path: resolved, name, mimeType: mimeFromName(name), size };
      if (caption !== undefined && caption !== "") file.caption = caption;
      return { ...reply(`Sending ${name} (${humanSize(size)}).`), details: { file } };
    },
  });
}

export const sendFile = createSendFile();
