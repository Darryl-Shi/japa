import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { JobsDoc } from "../src/kernel/jobs/state.ts";
import { defineJapaExtension, type JapaExtension, type Reply, type TriggerContext } from "../src/sdk.ts";
import { bootTest, NO_BWRAP, probe, waitFor } from "./helpers.ts";
import { ask, call, held, idle, say, script, tell, texts } from "./jobs-helpers.ts";

/** Boots with a probe surface; `respond` (default: `message_user` of `re: <text>`) answers the CoS; collects `replies`. */
async function start(
  respond: Parameters<typeof script>[1] = (role, text) => (role === "user" ? tell(`re: ${text}`) : undefined),
  extra: JapaExtension[] = [],
) {
  const { extension, surface } = probe();
  const { daemon, faux } = await bootTest({}, [extension, ...extra]);
  script(faux, respond);
  const replies: Reply[] = [];
  const watch = await surface().root.replies((r) => void replies.push(r));
  const close = async () => {
    await watch.stop();
    await daemon.close();
  };
  return { daemon, faux, surface, replies, close };
}

test("only message_user calls become replies, in order; plain assistant text is silent", async () => {
  let step = 0;
  const { daemon, replies, close } = await start((role, text) => {
    if (role === "user" && text === "go") {
      step = 1;
      return fauxAssistantMessage(
        [fauxText("Internal reasoning."), fauxToolCall("message_user", { text: "Looking." }), fauxToolCall("settings_get", {})],
        { stopReason: "toolUse" },
      );
    }
    if (role === "toolResult" && step++ === 1) return tell("Done.");
  });
  await ask(daemon, "go");
  await vi.waitFor(() => expect(replies.map((r) => r.text)).toEqual(["Looking.", "Done."]));
  expect(Number(replies[0]!.cursor)).toBeLessThan(Number(replies[1]!.cursor));
  await close();
});

test("silent-by-default: plain assistant text emits no replies, and proactive model errors emit no replies", async () => {
  let emit!: TriggerContext["emit"];
  const tick = defineJapaExtension({
    name: "tick",
    summary: "Ticks",
    provides: {
      trigger: [
        {
          name: "tick",
          start: async (c: TriggerContext) => {
            emit = c.emit;
            return () => {};
          },
        },
      ],
    },
  });
  const { daemon, faux, surface, replies, close } = await start((role) => (role === "user" ? say("Quiet thought") : undefined), [
    tick,
  ]);
  await surface().root.submit("hi", undefined, { surface: "fake", chat: "9" });
  await daemon.root.waitForIdle(ctx);
  await emit({ key: "k", text: "quiet check" });
  await daemon.root.waitForIdle(ctx);
  expect(replies).toEqual([]);

  // Model error on proactive turn stays silent; model error on human turn is delivered.
  faux.setResponses([
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "Proactive hiccup" }),
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "Human error" }),
  ]);
  await emit({ key: "k2", text: "broken check" });
  await daemon.root.waitForIdle(ctx);
  await ask(daemon, "hi");
  await vi.waitFor(() => expect(replies.map((r) => r.text)).toEqual(["Human error"]));
  await close();
});

test("message_user rejects empty text without emitting a reply", async () => {
  const { daemon, replies, close } = await start((role) =>
    role === "user" ? tell("   ") : undefined,
  );
  await ask(daemon, "empty");
  expect((await texts(daemon.root, "toolResult")).at(-1)).toBe("Message text cannot be empty.");
  expect(replies).toEqual([]);
  await close();
});

test("a reply carries the origin of the input it answers", async () => {
  let emit!: TriggerContext["emit"];
  const tick = defineJapaExtension({
    name: "tick",
    summary: "Ticks",
    provides: {
      trigger: [
        {
          name: "tick",
          start: async (c: TriggerContext) => {
            emit = c.emit;
            return () => {};
          },
        },
      ],
    },
  });
  const { daemon, surface, replies, close } = await start(undefined, [tick]);
  await surface().root.submit("a", undefined, { surface: "fake", chat: "9" });
  await daemon.root.waitForIdle(ctx);
  await ask(daemon, "b");
  await emit({ key: "k", text: "c" });
  await vi.waitFor(() =>
    expect(replies.map((r) => [r.text, r.origin])).toEqual([
      ["re: a", { surface: "fake", chat: "9" }],
      ["re: b", { surface: "gateway" }],
      ["re: [tick] c", "proactive"],
    ]),
  );
  await close();
});

test("job reports route back to Job.originSurface unless urgent: true overrides to proactive", async () => {
  const { daemon, surface, replies, close } = await start((role, text) => {
    if (role === "user" && text.includes("URGENT")) return tell("Alert!", true);
    if (role === "user") return tell(`report: ${text}`);
  });
  await daemon.root.commit(async (tx) => {
    const doc = await tx.doc(JobsDoc, daemon.root.id);
    doc.jobs["7"] = {
      id: "7",
      title: "Report job",
      brief: "Work",
      status: "done",
      conversationId: 7 as ConversationId,
      createdAt: 1000,
      updatedAt: 2000,
      seq: 1,
      reported: [],
      originSurface: { surface: "fake", chat: "77" },
    };
  }, ctx);
  await (
    await daemon.root.submit(
      { type: "input", content: '[job 7 "Report job" done] Finished.', requestId: "report:7:1" },
      ctx,
    )
  ).wait(ctx);
  await (
    await daemon.root.submit(
      { type: "input", content: '[job 7 "Report job" failed] URGENT', requestId: "report:7:2" },
      ctx,
    )
  ).wait(ctx);
  await vi.waitFor(() =>
    expect(replies.map((r) => [r.text, r.origin])).toEqual([
      ['report: [job 7 "Report job" done] Finished.', { surface: "fake", chat: "77" }],
      ["Alert!", "proactive"],
    ]),
  );
  // Unknown or unset originSurface falls back to "proactive".
  await (
    await daemon.root.submit({ type: "input", content: '[job 99 "Other" done] Done.', requestId: "report:99:1" }, ctx)
  ).wait(ctx);
  await vi.waitFor(() =>
    expect(replies.at(-1)).toMatchObject({ text: 'report: [job 99 "Other" done] Done.', origin: "proactive" }),
  );
  void surface;
  await close();
});

test("internal CoS coordination on a job report sends zero messages to the human", async () => {
  const { daemon, replies, close } = await start((role, text) => {
    if (role === "user" && text.startsWith("[job 1")) {
      return call("page_write", { title: "Job 1 state", text: "Handled internally." });
    }
    if (role === "toolResult") return say("Handled job 1 internally.");
  });
  await (
    await daemon.root.submit(
      { type: "input", content: '[job 1 "Export" needs_input] Question: JSON or CSV?', requestId: "report:1:1" },
      ctx,
    )
  ).wait(ctx);
  expect(replies).toEqual([]);
  await close();
});

test.skipIf(NO_BWRAP)("end-to-end job_ask -> job_message stays internal and final message_user routes to originSurface", async () => {
  const { daemon, surface, replies, close } = await start((role, text) => {
    if (role === "user" && text === "export data") return call("job_start", { title: "Export", brief: "worker-brief" });
    if (role === "user" && text === "worker-brief") return call("job_ask", { question: "JSON or CSV?" });
    if (role === "user" && text.includes("needs_input")) return call("job_message", { id: "1", text: "Use JSON.", mode: "followup" });
    if (role === "user" && text === "Use JSON.") return call("job_complete", { summary: "Exported 5 rows." });
    if (role === "user" && text.includes("[job 1 \"Export\" done]")) return tell("Export finished.");
  });
  await surface().root.submit("export data", undefined, { surface: "fake", chat: "77" });
  await waitFor(() => idle(daemon));
  await vi.waitFor(() => expect(replies).toHaveLength(1));
  expect(replies.map((r) => [r.text, r.origin])).toEqual([["Export finished.", { surface: "fake", chat: "77" }]]);
  await close();
});

test.each(["steer", "followUp"] as const)("a %s takes over the run's origin", async (mode) => {
  const hold = held();
  const { daemon, surface, replies, close } = await start((role, text, signal) => {
    if (role === "user" && text === "first") return hold.wait(tell("a1"), signal);
    if (role === "user" && text === "second") return tell("a2");
  });
  await daemon.root.submit({ type: "input", content: "first" }, ctx);
  await waitFor(() => hold.started());
  await surface().root.submit("second", mode, { surface: "fake", chat: "9" });
  hold.release();
  await vi.waitFor(() =>
    expect(replies.map((r) => [r.text, r.origin])).toEqual([
      ["a1", { surface: "gateway" }],
      ["a2", { surface: "fake", chat: "9" }],
    ]),
  );
  await close();
});

test("replies resume after a cursor", async () => {
  const { daemon, surface, replies, close } = await start();
  for (const text of ["one", "two", "three"]) await ask(daemon, text);
  await vi.waitFor(() => expect(replies).toHaveLength(3));
  const again: Reply[] = [];
  const watch = await surface().root.replies((r) => void again.push(r), replies[0]!.cursor);
  await vi.waitFor(() => expect(again.map((r) => r.text)).toEqual([replies[1]!.text, replies[2]!.text]));
  await watch.stop();
  await close();
});

test("without a cursor, replies start from now", async () => {
  const { daemon, surface, close } = await start();
  await ask(daemon, "old");
  const later: Reply[] = [];
  const watch = await surface().root.replies((r) => void later.push(r));
  await ask(daemon, "new");
  await vi.waitFor(() => expect(later.map((r) => r.text)).toEqual(["re: new"]));
  await watch.stop();
  await close();
});

test("a model error reaches replies as its message", async () => {
  const { daemon, faux, replies, close } = await start();
  faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "No API key for faux" })]);
  await ask(daemon, "hi");
  await vi.waitFor(() => expect(replies.at(-1)!.text).toBe("No API key for faux"));
  await close();
});

test("a sent file is a reply after message_user before it, with the caption as text; a failed send isn't", async () => {
  const dir = mkdtempSync(join(tmpdir(), "japa-replies-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "chart.png");
  writeFileSync(path, "png");
  const { daemon, surface, replies, close } = await start((role, text) => {
    if (role === "user" && text === "go") {
      const msg = fauxToolCall("message_user", { text: "Here it is." });
      const send = fauxToolCall("send_file", { path, caption: "The chart" });
      return fauxAssistantMessage([fauxText("internal"), msg, send], { stopReason: "toolUse" });
    }
    if (role === "user" && text === "plain") return call("send_file", { path });
    if (role === "user" && text === "missing") return call("send_file", { path: join(dir, "gone.png") });
  });
  await ask(daemon, "go");
  const file = { path, name: "chart.png", mimeType: "image/png", size: 3 };
  await vi.waitFor(() => expect(replies).toHaveLength(2));
  expect(replies.map(({ text, file }) => ({ text, file }))).toEqual([
    { text: "Here it is.", file: undefined },
    { text: "The chart", file: { ...file, caption: "The chart" } },
  ]);
  const cursors = replies.map((r) => Number(r.cursor));
  expect(cursors).toEqual(cursors.toSorted((a, b) => a - b));
  expect(new Set(cursors).size).toBe(2);

  // Without a caption the text is empty; a failed send_file isn't a reply.
  await ask(daemon, "plain");
  await ask(daemon, "missing");
  await vi.waitFor(() => expect(replies).toHaveLength(3));
  expect(replies.slice(2).map(({ text, file }) => ({ text, file }))).toEqual([{ text: "", file }]);

  // Resuming after the message before the file delivers the file again; after the file, not.
  const again: Reply[] = [];
  const watch = await surface().root.replies((r) => void again.push(r), replies[0]!.cursor);
  await vi.waitFor(() => expect(again).toHaveLength(2));
  expect(again[0]!.file).toEqual({ ...file, caption: "The chart" });
  const after: Reply[] = [];
  const watch2 = await surface().root.replies((r) => void after.push(r), replies[1]!.cursor);
  await vi.waitFor(() => expect(after).toHaveLength(1));
  expect(after.filter((r) => r.file !== undefined)).toEqual([replies[2]]);
  await watch.stop();
  await watch2.stop();
  await close();
});
