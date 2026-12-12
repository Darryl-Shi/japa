import { defineJapaExtension, type KernelContext, type MessagingAdapter, type MessagingAdapterContext } from "../../src/sdk.ts";
import type { connect } from "./client.ts";

const TOKEN = "discord.botToken";
const MAX_TEXT = 2000;
let kernel: KernelContext;
let commands: Parameters<MessagingAdapter["commands"]>[0] = [];
let current: ReturnType<typeof connect> | undefined;
let status: string | undefined;

function client() {
  if (!current || kernel.settings().enabled === false) throw new Error("Discord is not connected");
  return current;
}

/** Only load the Discord libraries when configured. REST is usable while the gateway is connecting, including
 * for proactive messages and prompts replayed at startup. A replacement token starts a fresh session. */
async function start(ctx: MessagingAdapterContext) {
  let stopped = false;
  const { settings } = kernel;
  let replacement = kernel.secretProvided(TOKEN);
  const open = async (token: string) => {
    if (!token.trim()) return;
    const { connect } = await import("./client.ts");
    if (!stopped) current = connect(token.trim(), ctx, commands, settings, MAX_TEXT);
  };
  const initial = await kernel.secret(TOKEN);
  if (initial) await open(initial);

  async function run() {
    while (!stopped) {
      const session = current;
      const result = await (session ? Promise.race([session.rejected, replacement]) : replacement);
      if (stopped) return;
      if (result === undefined) {
        status = "Bot token rejected";
        const why = "Discord rejected the bot token. Provide a new one from the Developer Portal.";
        replacement = kernel.requestSecret(TOKEN, why);
      } else {
        replacement = kernel.secretProvided(TOKEN);
      }
      current = undefined;
      await session?.close();
      if (result && !stopped) await open(result);
    }
  }
  void run().catch(() => {
    if (!stopped) console.error("discord: couldn't start the bot");
  });
  return async () => {
    stopped = true;
    const session = current;
    current = undefined;
    status = undefined;
    await session?.close();
  };
}

const adapter: MessagingAdapter = {
  name: "discord",
  maxMessageChars: MAX_TEXT,
  maxFileBytes: 10 * 1024 * 1024,
  secretForms: true,
  commands: async (list) => { commands = list; },
  start,
  send: async (chat, m) => client().send(chat, m),
  sendFile: async (chat, f) => client().sendFile(chat, f),
  edit: async (chat, id, m) => client().edit(chat, id, m),
  delete: async (chat, id) => client().delete(chat, id),
  typing: async (chat) => client().typing(chat),
};

export default defineJapaExtension({
  name: "discord",
  summary: "Chat with japa in Discord DMs, with /jobs, /status, /settings and /update",
  secrets: [{ name: TOKEN, description: "Bot token from the Discord Developer Portal → your application → Bot" }],
  setup: (ctx) => { kernel = ctx; },
  status: () => kernel?.settings().enabled === false ? undefined : current?.status() ?? status,
  provides: { messaging: [adapter] },
});
