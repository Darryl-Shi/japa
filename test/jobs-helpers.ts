import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  type AssistantMessage,
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getSystemMessageText,
  type Message,
} from "@earendil-works/pi-ai";
import { type Conversation, type JsonObject, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { Daemon } from "../src/kernel/boot.ts";
import { NUDGE } from "../src/kernel/jobs/run.ts";
import { JobsDoc } from "../src/kernel/jobs/state.ts";

export const call = (name: string, args: JsonObject) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
export const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
export const tell = (text: string, urgent?: boolean) =>
  call("message_user", { text, ...(urgent === undefined ? {} : { urgent }) });

export function textOf(m: Message): string {
  return typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

type Respond = (
  role: string,
  text: string,
  signal?: AbortSignal,
) => AssistantMessage | Promise<AssistantMessage> | undefined;

/** Answers every request with `respond(role, text, signal)` of its last non-system message, or "ok". */
export function script(faux: FauxProviderHandle, respond: Respond) {
  const step: FauxResponseFactory = ({ messages }, options) => {
    const last = messages.findLast((m) => m.role !== "system")!;
    return respond(last.role, textOf(last), options?.signal) ?? say("ok");
  };
  faux.setResponses(Array.from({ length: 50 }, () => step));
}

/** The texts of `conversation`'s messages with `role`, oldest first. */
export async function texts(conversation: Conversation, role: string): Promise<string[]> {
  const page = await conversation.entries({}, 200, undefined, ctx);
  return page.items.toReversed().flatMap((e) => (e.model ?? []).filter((m) => m.role === role).map(textOf));
}

export async function jobs(daemon: Daemon) {
  return (await daemon.harness.snapshot(JobsDoc, ROOT_CONVERSATION_ID, ctx))!.jobs;
}

/** How many times job 1 was nudged. */
export async function nudges(daemon: Daemon): Promise<number> {
  const job = (await daemon.harness.conversation((await jobs(daemon))["1"]!.conversationId, ctx))!;
  return (await texts(job, "user")).filter((t) => t === NUDGE).length;
}

/** Whether a message to job 1 is queued behind its run. */
export async function queued(daemon: Daemon): Promise<boolean> {
  const job = (await jobs(daemon))["1"]!.conversationId;
  return (await daemon.harness.inspect(ctx)).submissions.some((s) => s.conversationId === job && s.status === "queued");
}

export async function ask(daemon: Daemon, text: string) {
  await (await daemon.root.submit({ type: "input", content: text }, ctx)).wait(ctx);
}

/** Has the CoS call `name` with `args`; returns the tool's reply. */
export async function tool(daemon: Daemon, faux: FauxProviderHandle, name: string, args: JsonObject = {}) {
  faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }), say("ok")]);
  await ask(daemon, name);
  return (await texts(daemon.root, "toolResult")).at(-1);
}

/** No live tasks, background ones included: every job has settled and reported. */
export const idle = async (daemon: Daemon) => (await daemon.harness.inspect(ctx)).tasks.length === 0;

export const reported = async (daemon: Daemon) =>
  (await texts(daemon.root, "user")).filter((t) => t.startsWith("[job"));

/** A faux response held until `release()`; an abort of its request releases it too. */
export function held() {
  let release = () => {};
  let started = false;
  const wait = (message: AssistantMessage, signal?: AbortSignal) => {
    started = true;
    return new Promise<AssistantMessage>((resolve) => {
      release = () => resolve(message);
      signal?.addEventListener("abort", release);
    });
  };
  return { wait, release: () => release(), started: () => started };
}

/** The CoS's system prompt on its next request; a background reflection that joins in is answered too. */
export async function system(daemon: Daemon, faux: FauxProviderHandle) {
  let text = "";
  const step: FauxResponseFactory = ({ messages }) => {
    const prompt = getSystemMessageText(messages.findLast((m) => m.role === "system")!);
    if (prompt.startsWith("You reflect")) {
      return fauxAssistantMessage([fauxToolCall("save", { profile: [], pages: [] })], { stopReason: "toolUse" });
    }
    text = prompt;
    return say("ok");
  };
  faux.setResponses(Array.from({ length: 5 }, () => step));
  await ask(daemon, "hi");
  return text;
}
