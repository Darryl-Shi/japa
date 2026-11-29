import type { EntryRecord } from "@earendil-works/pi-durable";
import { expect, test } from "vitest";
import { slim, transcriptMessages } from "../src/kernel/memory/transcript.ts";
import { auto, reset, silentReply, told, toolResult, userMessageResult, you } from "./history-helpers.ts";

/** Every entry of `entries` slimmed, the dropped ones left out. */
const slimAll = (entries: readonly EntryRecord[]) => entries.flatMap((e) => slim(e) ?? []);

/** The messages of `entries`, checked to be the same from their slim copies. */
function derive(entries: readonly EntryRecord[]) {
  const messages = transcriptMessages(entries);
  expect(transcriptMessages(slimAll(entries))).toEqual(messages);
  return messages;
}

test("user, message_user and tool traffic become one you and one japa message", () => {
  const messages = derive([
    you(1, "clean up the server", 1000),
    ...told(2, "Starting it.", 2000, [{ name: "job_start", args: { title: "Cleanup" }, result: "Started job 68." }]),
    ...told(5, "Job 68 is running.", 3000),
  ]);
  expect(messages).toEqual([
    { id: 1, kind: "you", text: "clean up the server", at: 1000 },
    { id: 2, kind: "japa", text: "Starting it.\nJob 68 is running.", at: 2000, did: "did: job_start Cleanup (job 68)" },
  ]);
});

test("read-only calls and message_user itself are left out of did", () => {
  const [, japa] = derive([
    you(1, "what's running?", 1000),
    ...silentReply(2, "checking silently", 2000, [
      { name: "read", args: { path: "/x" }, result: "FILE" },
      { name: "job_list", args: {}, result: "job 68: running" },
    ]),
    ...told(5, "Job 68 is running.", 3000),
  ]);
  expect(japa).toEqual({ id: 2, kind: "japa", text: "Job 68 is running.", at: 2000 });
  expect(japa!.did).toBeUndefined();
});

test("did lists every changing call, and is cut to 160 characters", () => {
  const [, japa] = derive([
    you(1, "go", 1000),
    ...told(2, "Done.", 2000, [
      { name: "job_message", args: { id: 68, text: "and maria" } },
      { name: "schedule_add", args: { cron: "0 9 * * *" }, result: "Added Schedule 10." },
      { name: "page_write", args: { title: "Server", text: "…" } },
    ]),
  ]);
  expect(japa!.did).toBe("did: job_message 68, schedule_add (schedule 10), page_write Server");

  const [, long] = derive([
    you(1, "go", 1000),
    ...told(2, "Done.", 2000, [{ name: "page_write", args: { title: "x".repeat(300) } }]),
  ]);
  expect(long!.did!.length).toBe(160);
  expect(long!.did!.startsWith("did: page_write xxx")).toBe(true);
});

test("a silent run with no actions gives no message; with changing actions it records (silent) and did", () => {
  expect(
    derive([
      you(1, "go", 1000),
      ...silentReply(2, "internal thought only", 2000, [{ name: "job_list", args: {}, result: "none" }]),
    ]),
  ).toEqual([{ id: 1, kind: "you", text: "go", at: 1000 }]);

  expect(
    derive([
      you(1, "go", 1000),
      ...silentReply(2, "starting quietly", 2000, [{ name: "job_start", args: { title: "Cleanup" }, result: "Started job 68." }]),
    ]),
  ).toEqual([
    { id: 1, kind: "you", text: "go", at: 1000 },
    { id: 2, kind: "japa", text: "(silent)", at: 2000, did: "did: job_start Cleanup (job 68)" },
  ]);
});

test("automated inputs are auto with their job", () => {
  expect(
    derive([
      auto(1, '[job 68 "Cleanup" done] Server 1 cleanup is done.', 1000),
      auto(2, "[whatsapp] unlinked", 2000),
      auto(3, "[google: couldn't connect: token expired]", 3000),
    ]),
  ).toEqual([
    { id: 1, kind: "auto", text: '[job 68 "Cleanup" done] Server 1 cleanup is done.', at: 1000, job: "68" },
    { id: 2, kind: "auto", text: "[whatsapp] unlinked", at: 2000 },
    { id: 3, kind: "auto", text: "[google: couldn't connect: token expired]", at: 3000 },
  ]);
});

test("an image-only input is you, not auto", () => {
  const image = {
    id: 1,
    conversationId: 1,
    kind: "pi.user",
    model: [
      {
        role: "user",
        content: [
          { type: "text", text: "\n[image saved to /x.png]" },
          { type: "image", data: "...", mimeType: "image/png" },
        ],
        timestamp: 1000,
      },
    ],
  } as unknown as EntryRecord;
  const [message] = derive([image]);
  expect(message!.kind).toBe("you");
  expect(message!.text).toContain("[image saved to /x.png]");
  expect(message!.text).toContain("[image]");
});

test("resets and compactions are skipped, and missing timestamps inherit", () => {
  const compaction = {
    id: 4,
    conversationId: 1,
    kind: "pi.compaction",
    model: [{ role: "user", content: "summary", timestamp: 9000 }],
    head: 4,
  } as unknown as EntryRecord;
  const system = {
    id: 5,
    conversationId: 1,
    kind: "pi.system",
    model: [{ role: "system", content: "be nice" }],
  } as unknown as EntryRecord;
  expect(
    derive([
      you(1, "first"),
      ...told(2, "One."),
      reset(4),
      compaction,
      system,
      you(6, "second", 5000),
      ...told(7, "Two."),
    ]),
  ).toEqual([
    { id: 1, kind: "you", text: "first", at: 0 },
    { id: 2, kind: "japa", text: "One.", at: 0 },
    { id: 6, kind: "you", text: "second", at: 5000 },
    { id: 7, kind: "japa", text: "Two.", at: 5000 },
  ]);
});

test("aborted or errored plain assistant text is ignored; successful message_user is kept", () => {
  const [partial] = silentReply(2, "The summary is: half", 2000);
  const aborted = {
    ...partial!,
    model: [{ ...partial!.model![0]!, stopReason: "error" }],
  } as unknown as EntryRecord;
  expect(
    derive([
      you(1, "summarise it", 1000),
      aborted,
      ...told(3, "The summary is: whole.", 3000),
    ]),
  ).toEqual([
    { id: 1, kind: "you", text: "summarise it", at: 1000 },
    { id: 2, kind: "japa", text: "The summary is: whole.", at: 2000 },
  ]);
});

test("isProactive classifies [foo] human inputs as you while automated inputs remain auto", () => {
  const entries = [
    you(1, "[foo] my bracketed question", 1000),
    auto(2, '[job 68 "Cleanup" done] done', 2000),
  ];
  expect(transcriptMessages(entries, (id) => id === 2)).toEqual([
    { id: 1, kind: "you", text: "[foo] my bracketed question", at: 1000 },
    { id: 2, kind: "auto", text: '[job 68 "Cleanup" done] done', at: 2000, job: "68" },
  ]);
});

test("slim copies keep what the messages need and little else", () => {
  const image = {
    id: 1,
    conversationId: 1,
    kind: "pi.user",
    model: [
      {
        role: "user",
        content: [
          { type: "text", text: "what's this?\n[image saved to /x.png]" },
          { type: "image", data: "A".repeat(1_000_000), mimeType: "image/png" },
        ],
        timestamp: 1000,
      },
    ],
  } as unknown as EntryRecord;
  const system = {
    id: 2,
    conversationId: 1,
    kind: "pi.system",
    model: [{ role: "system", content: "s".repeat(50_000), timestamp: 1000 }],
  } as unknown as EntryRecord;
  const [call] = silentReply(3, "Looking.", 2000, [{ name: "bulky_tool", args: { path: "/x", text: "t".repeat(20_000) } }]);
  const thought = {
    ...call!,
    model: [{ ...call!.model![0]!, content: [{ type: "thinking", thinking: "h".repeat(20_000) }, ...(call!.model![0]!.content as object[])] }],
  } as unknown as EntryRecord;
  const bulky = toolResult(4, "bulky_tool", `${"r".repeat(50_000)} job 68 ${"r".repeat(50_000)}`);
  const plain = toolResult(4, "bulky_tool", "p".repeat(100_000));
  const compaction = {
    id: 7,
    conversationId: 1,
    kind: "pi.compaction",
    model: [{ role: "user", content: "c".repeat(20_000), timestamp: 3000 }],
    head: 7,
  } as unknown as EntryRecord;
  const entries = [image, system, thought, bulky, ...told(5, "It's a diagram.", 3000), compaction, reset(8)];
  const messages = derive(entries);
  expect(messages).toEqual([
    { id: 1, kind: "you", text: "what's this?\n[image saved to /x.png][image]", at: 1000 },
    { id: 3, kind: "japa", text: "It's a diagram.", at: 2000, did: "did: bulky_tool /x (job 68)" },
  ]);

  const kept = slimAll(entries);
  expect(JSON.stringify(kept).length).toBeLessThan(5000);
  expect(kept.map((e) => e.kind)).toEqual([
    "pi.user",
    "pi.assistant",
    "pi.tool-result",
    "pi.assistant",
    "pi.tool-result",
    "pi.reset",
  ]);
  expect(kept.at(-1)).toEqual({ id: 8, kind: "pi.reset" });
  expect(slim(userMessageResult(9, "hi", undefined, true))?.model?.[0]).toMatchObject({
    toolName: "message_user",
    details: { message: { text: "hi", urgent: true } },
  });
  // A result naming nothing keeps its first 300 characters.
  expect(JSON.stringify(slim(plain)).length).toBeLessThan(500);
  derive([image, thought, plain]);
});
