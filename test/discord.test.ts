import { DefaultRestOptions, type ResponseLike } from "@discordjs/rest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import discord from "../extensions/discord/index.ts";
import type { MessagingAdapter } from "../src/sdk.ts";
import { addSecretRequest, SecretRequestsDoc } from "../src/kernel/secret-requests.ts";
import { bootTest, probe, waitFor } from "./helpers.ts";
import { script, tell, texts } from "./jobs-helpers.ts";

const owner = "123456789012345678";
const channel = "234567890123456789";
const messages = `/channels/${channel}/messages`;
const token = "discord.botToken";
const adapter = discord.provides!.messaging![0] as MessagingAdapter;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

/** Run the real gateway client against a local WebSocket and intercept its REST traffic at the HTTP boundary. */
async function fakeDiscord() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  cleanups.push(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  let socket: WebSocket;
  let sequence = 0;
  const dispatch = (t: string, d: object) => socket.send(JSON.stringify({ op: 0, t, d, s: ++sequence }));
  const identifies: { token: string; intents: number }[] = [];
  const resumes: { session_id: string; seq: number }[] = [];
  const beats: (number | null)[] = [];
  server.on("connection", (ws) => {
    socket = ws;
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 40000 } }));
    ws.on("message", (data) => {
      const packet = JSON.parse(data.toString());
      if (packet.op === 1) {
        beats.push(packet.d);
        ws.send(JSON.stringify({ op: 11, d: null }));
      }
      if (packet.op === 6) {
        resumes.push(packet.d);
        dispatch("RESUMED", {});
      }
      if (packet.op !== 2) return;
      identifies.push(packet.d);
      dispatch("READY", { user: { username: "japa" }, application: { id: "42" }, session_id: "s", resume_gateway_url: url });
    });
  });
  const calls: { path: string; method: string; body: any; auth?: string }[] = [];
  const json = (data: object, status = 200) => Response.json(data, { status }) as unknown as ResponseLike;
  vi.spyOn(DefaultRestOptions, "makeRequest").mockImplementation(async (target, init) => {
    const path = new URL(target).pathname.slice("/api/v10".length);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const auth = (init.headers as Record<string, string>).Authorization;
    calls.push({ path, body, method: init.method!, auth });
    if (auth === "Bot bad") return json({ message: "Unauthorized", code: 0 }, 401);
    if (path === "/gateway/bot") {
      return json({ url, shards: 1, session_start_limit: { remaining: 100, max_concurrency: 1, reset_after: 60000 } });
    }
    if (path === "/users/@me/channels") return json({ type: 1, id: body.recipient_id === owner ? channel : "other" });
    return json({ id: String(calls.length) });
  });
  let next = 1000;
  const message = (fields: object) => dispatch("MESSAGE_CREATE", {
    id: String(++next), author: { id: owner }, type: 0, channel_type: 1, channel_id: channel,
    content: "hi", attachments: [], ...fields,
  });
  const interact = (type: number, data: object, fields = {}) => dispatch("INTERACTION_CREATE", {
    id: String(++next), application_id: "42", user: { id: owner }, channel: { type: 1, id: channel },
    context: 1, token: "interaction", type, data, ...fields,
  });
  const button = (custom_id: string) => interact(3, { component_type: 2, custom_id }, { message: { id: "77" } });
  const submit = (custom_id: string, value: string) => interact(5, {
    custom_id, components: [{ type: 18, component: { type: 4, custom_id: "value", value } }],
  }, { message: { id: "77" } });
  const sent = () => calls.filter((c) => c.path === messages).map((c) => c.body);
  const edits = () => calls.filter((c) => c.method === "PATCH").map((c) => c.body);
  const opcode = (op: number) => socket.send(JSON.stringify({ op, d: null }));
  return { calls, identifies, resumes, beats, opcode, message, interact, button, submit, sent, edits, server };
}

async function start(secret?: string) {
  const fake = await fakeDiscord();
  const p = probe();
  const settings = { extensions: { discord: { owner: secret ? owner : undefined } } };
  const { daemon, home, faux } = await bootTest(settings, [p.extension], undefined, secret ? { [token]: secret } : {});
  cleanups.push(() => daemon.close());
  const admin = p.surface().admin!;
  if (secret === "good") await waitFor(() => fake.calls.some((c) => c.method === "PUT"));
  return { ...fake, daemon, home, faux, admin };
}

test("ships dormant, handles rejected and replaced credentials live, registers commands only for bot DMs", async () => {
  const { calls, daemon, admin, identifies, server, faux, message, sent } = await start();
  script(faux, () => undefined);
  expect(daemon.status().extensions.find((e) => e.name === "discord")?.state).toBe("not set up");
  const pending = async () => (await daemon.harness.snapshot(SecretRequestsDoc, ROOT_CONVERSATION_ID, ctx))!.pending;
  expect(await pending()).toEqual([]);
  expect(calls).toEqual([]);
  await admin.setSecret("discord", token, "bad");
  await waitFor(async () => (await pending()).some((r) => r.name === token), 3000);
  await admin.setSecret("discord", token, "good");
  await waitFor(() => calls.some((c) => c.method === "PUT"), 3000);
  const registration = calls.find((c) => c.method === "PUT")!;
  expect(registration.path).toBe("/applications/42/commands");
  expect(registration.body.map((c: any) => [c.name, c.contexts])).toEqual([
    ["jobs", [1]], ["status", [1]], ["settings", [1]], ["update", [1]],
  ]);
  expect(identifies).toMatchObject([{ token: "good", intents: 4096 }]);
  message({ content: "hello" });
  await waitFor(() => sent().length === 1);
  expect(sent()[0].content).toBe(`Not authorized. Your discord user id is ${owner}.`);
  await admin.setSetting("extensions.discord.owner", owner);
  message({ content: "/status" });
  await waitFor(() => sent().length === 2);
  expect(sent()[1].content).toContain("@japa · DMs only");
  await admin.setSecret("discord", token, "new");
  await waitFor(() => identifies.length === 2, 3000);
  expect(identifies[1]!.token).toBe("new");
  await cleanups.pop()!();
  await waitFor(() => server.clients.size === 0, 3000);
});

test("heartbeats and resumes use the last sequence; disabled DMs are ignored, then the bot handles /jobs again", async () => {
  const { admin, message, sent, resumes, beats, opcode, identifies } = await start("good");
  message({ content: "/status" });
  await waitFor(() => sent().length === 1);
  opcode(1);
  await waitFor(() => beats.includes(2));
  opcode(7);
  await waitFor(() => resumes.length === 1);
  expect(resumes[0]).toMatchObject({ session_id: "s", seq: 2 });
  expect(identifies).toHaveLength(1);
  await admin.setSetting("extensions.discord.enabled", false);
  message({ content: "/settings" });
  opcode(1);
  await waitFor(() => beats.includes(4));
  await admin.setSetting("extensions.discord.enabled", true);
  message({ content: "/jobs" });
  await waitFor(() => sent().length >= 2);
  expect(sent()[1].content).toContain("**Jobs**");
});

test("ignores guilds, threads, group DMs, bots and webhooks; strangers get only their id; owner files reach the CoS in order", async () => {
  const { daemon, faux, calls, message, interact, sent } = await start("good");
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("hello"));
  script(faux, (role) => role === "user" ? tell("**ok** @everyone") : undefined);
  const file = { url: "https://cdn.discordapp.com/attachments/1/2/list.txt", filename: "list.txt", size: 5 };
  for (const fields of [
    { guild_id: "g" }, { channel_type: 11 }, { channel_type: 3 }, { channel_type: undefined, channel_id: "other" },
    { author: { id: owner, bot: true } }, { webhook_id: "wh" }, { author: { id: "7" }, channel_id: "other" },
  ]) message({ content: "ignore", attachments: [file], ...fields });
  for (const fields of [{ guild_id: "g" }, { context: 2 }, { channel: { type: 3 } }]) {
    interact(2, { type: 1, name: "status" }, fields);
  }
  message({ content: "read these", attachments: [file, { ...file, filename: "notes.txt" }] });
  message({ content: "and summarize", channel_type: undefined });
  await waitFor(() => sent().some((s) => s.content === "**ok** @everyone"));
  expect(await texts(daemon.root, "user")).toEqual([expect.stringMatching(/^read these\n\nand summarize[\s\S]*list.txt[\s\S]*notes.txt/)]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(calls.filter((c) => c.path.startsWith("/interactions/"))).toEqual([]);
  expect(calls.find((c) => c.path === "/channels/other/messages")?.body.content).toBe("Not authorized. Your discord user id is 7.");
  expect(sent()).toMatchObject([{ allowed_mentions: { parse: [] } }]);
  expect(calls.some((c) => c.path === `/channels/${channel}/typing`)).toBe(true);
});

test("slash command → button → selector → private settings form; superseded submissions never become messages", async () => {
  const { daemon, calls, home, interact, button, submit, sent, edits } = await start("good");
  interact(2, { type: 1, name: "settings" });
  await waitFor(() => sent().length === 1);
  const callbacks = () => calls.filter((c) => c.path.startsWith("/interactions/"));
  expect(callbacks()[0]!.body).toEqual({ type: 5 });
  expect(callbacks()[0]!.auth).toBeUndefined();
  const buttons = (m: any) => m.components.flatMap((row: any) => row.components);
  const press = (m: any, label: string) => button(buttons(m).find((b: any) => b.label === label).custom_id);
  press(sent()[0], "Extensions");
  await waitFor(() => edits().length === 1);
  const selector = buttons(edits()[0])[0];
  expect(selector.type).toBe(3);
  const value = selector.options.find((o: any) => o.label.startsWith("brave ·")).value;
  interact(3, { component_type: 3, custom_id: selector.custom_id, values: [value] }, { message: { id: "77" } });
  await waitFor(() => edits().length === 2);
  press(edits()[1], "Set brave.apiKey");
  await waitFor(() => edits().length === 3);
  press(edits()[2], "Enter secret");
  await waitFor(() => callbacks().length === 5);
  const modal = callbacks().at(-1)!.body;
  expect(modal.type).toBe(9);
  press(edits()[2], "Cancel");
  await waitFor(() => edits().length === 4);
  press(edits()[3], "Set brave.apiKey");
  await waitFor(() => edits().length === 5);
  submit(modal.data.custom_id, "expired-value");
  await waitFor(() => sent().some((m) => m.content.includes("expired")));
  const path = join(home, "secrets/brave.apiKey");
  expect(existsSync(path)).toBe(false);
  submit(buttons(edits()[4])[0].custom_id, "fresh-value");
  await waitFor(() => edits().length === 6);
  expect(readFileSync(path, "utf8")).toBe("fresh-value");
  expect(calls.filter((c) => c.method === "PATCH").every((c) => c.path === `${messages}/77`)).toBe(true);
  expect(JSON.stringify(calls)).not.toContain("fresh-value");
  expect(await texts(daemon.root, "user")).toEqual([]);
});

test("proactive prompts open the owner's DM; a form fulfils only its request without deleting a user message", async () => {
  const { daemon, home, calls, sent, submit, message } = await start("good");
  await daemon.root.commit((tx) => addSecretRequest(tx, "demo.token", "to sync"), ctx);
  await waitFor(() => sent().length === 2);
  expect(calls.find((c) => c.path === "/users/@me/channels")?.body).toEqual({ recipient_id: owner });
  const prompt = sent()[0];
  expect(prompt.content).toContain("Enter secret");
  const id = String(calls.findIndex((c) => c.body === prompt) + 1);
  message({ content: "accidental paste", message_reference: { message_id: id }, type: 19 });
  await waitFor(() => sent().length === 3);
  expect(sent()[2].content).toContain("delete your message");
  submit(prompt.components[0].components[0].custom_id, "private");
  await waitFor(() => calls.filter((c) => c.method === "DELETE").length === 2);
  expect(readFileSync(join(home, "secrets/demo.token"), "utf8")).toBe("private");
  await waitFor(async () => (await texts(daemon.root, "user")).length > 0);
  expect(await texts(daemon.root, "user")).toEqual(["[secret demo.token provided]"]);
});

test("rejects oversized downloads before fetching; uploads a file with a long caption in parts", async () => {
  const { message, sent, home } = await start("good");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
  message({ attachments: [{ size: 21 * 1024 * 1024 }] });
  await waitFor(() => sent().length === 1);
  expect(sent()[0].content).toContain("20 MB");
  expect(fetch).not.toHaveBeenCalled();
  const path = join(home, "report.txt");
  writeFileSync(path, "done");
  await adapter.sendFile!(owner, { path, name: "report.txt", size: 4, mimeType: "text/plain", caption: "x".repeat(2100) });
  const file = sent()[1].get("files[0]");
  expect(file.name).toBe("report.txt");
  expect(await file.text()).toBe("done");
  expect(sent().slice(2).map((s) => s.content.length)).toEqual([2000, 100]);
});
