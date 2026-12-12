import { readFile } from "node:fs/promises";
import { DefaultRestOptions, REST } from "@discordjs/rest";
import {
  type APIInteraction,
  type GatewayMessageCreateDispatchData,
  ChannelType,
  GatewayDispatchEvents,
  InteractionContextType,
  InteractionType,
  MessageType,
  Routes,
} from "discord-api-types/v10";
import {
  type KernelContext,
  type MessagingAdapterContext,
  type OutgoingFile,
  type OutgoingMessage,
  splitMessage,
} from "../../src/sdk.ts";
import { download, interaction, payload } from "./messages.ts";
import { gateway } from "./gateway.ts";

/** One bot session. The kernel's chat key is the user's snowflake, including for proactive sends after a restart.
 * Only verified one-to-one DM channel ids are used on the wire. */
export function connect(
  token: string,
  ctx: MessagingAdapterContext,
  commands: { name: string; description: string }[],
  settings: KernelContext["settings"],
  max: number,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const { promise: rejected, resolve: rejectToken } = Promise.withResolvers<void>();
  // Include the gateway's own REST calls in shutdown. Interaction callbacks use their own credentials.
  const rest = new REST({
    async makeRequest(url, options) {
      const abort = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
      const res = await DefaultRestOptions.makeRequest(url, { ...options, signal: abort });
      if (res.status === 401 && options.headers && "Authorization" in options.headers) rejectToken();
      return res;
    },
  }).setToken(token);
  let status = "Connecting…";
  let dm: { user: string; id: string } | undefined;
  let queue = Promise.resolve();
  const active = () => !signal.aborted && settings().enabled !== false;

  async function channel(user: string) {
    if (dm?.user === user) return dm.id;
    const body = { recipient_id: user };
    const result = await rest.post(Routes.userChannels(), { body }) as { id: string; type: ChannelType };
    if (result.type !== ChannelType.DM) throw new Error("Expected a Discord DM");
    if (user === settings().owner) dm = { user, id: result.id };
    return result.id;
  }

  async function send(user: string, m: OutgoingMessage) {
    const route = Routes.channelMessages(await channel(user));
    let id = "";
    const parts = splitMessage(m.markdown, max).filter((part) => part.trim());
    for (const [index, markdown] of parts.entries()) {
      const body = payload(index === parts.length - 1 ? { ...m, markdown } : { markdown });
      id = (await rest.post(route, { body }) as { id: string }).id;
    }
    return id;
  }

  async function message(m: GatewayMessageCreateDispatchData) {
    if (m.guild_id || m.author.bot || m.webhook_id || m.author.system) return;
    if (m.type !== MessageType.Default && m.type !== MessageType.Reply) return;
    const user = m.author.id;
    // Older gateway payloads omit channel_type. Confirm the id against the bot's DM with this user.
    if (m.channel_type === undefined) {
      if (await channel(user) !== m.channel_id || !active()) return;
    } else if (m.channel_type !== ChannelType.DM) return;
    const from = { chat: user, user, messageId: m.id, id: m.id };
    if (user !== settings().owner) return ctx.receive(from); // id lookup only, never fetch a stranger's files
    dm = { user, id: m.channel_id };
    const replyTo = m.message_reference?.message_id;
    const text = m.content || undefined;
    if (!m.attachments.length) {
      const command = !replyTo && commands.find((c) => `/${c.name}` === text?.trim());
      if (command) return ctx.receive({ ...from, command: command.name });
      if (!text) {
        await send(user, { markdown: "I can read text and files here." });
        return;
      }
      return ctx.receive({ ...from, text, replyTo });
    }
    const files = await download(m.attachments, signal).catch(() => "I couldn't download those files. Please send them again.");
    if (!active()) return;
    if (typeof files === "string") await send(user, { markdown: files });
    else await ctx.receive({ ...from, text, replyTo, files });
  }

  /** Keep attachments in arrival order, but don't delay acknowledgement of interactions behind them. */
  function enqueue(work: () => Promise<void>) {
    queue = queue.then(() => active() ? work() : undefined).catch(() => {
      if (active()) console.error("discord: couldn't handle a DM");
    });
  }

  function interact(i: APIInteraction) {
    if (i.type === InteractionType.Ping || i.guild_id || i.channel?.type !== ChannelType.DM || !i.user || i.user.bot) return;
    if (i.context !== undefined && i.context !== InteractionContextType.BotDM) return;
    const user = i.user.id;
    if (user !== settings().owner && i.type !== InteractionType.ApplicationCommand) return;
    const parsed = interaction(i, user);
    if (!parsed) return;
    if (user === settings().owner && i.context === InteractionContextType.BotDM) dm = { user, id: i.channel.id };
    const ack = rest.post(Routes.interactionCallback(i.id, i.token), { auth: false, body: parsed.response })
      .then(() => true, () => false);
    enqueue(async () => {
      if (!(await ack)) throw new Error("Interaction expired");
      if (!parsed.incoming || !active()) return;
      if (i.context === undefined && await channel(user) !== i.channel!.id) return;
      try {
        await ctx.receive(parsed.incoming);
      } finally {
        // Menus are ordinary bot DMs so they stay editable after the interaction token expires.
        if (parsed.incoming.command) await rest.delete(Routes.webhookMessage(i.application_id, i.token), { auth: false });
      }
    });
  }

  const setStatus = (line: string) => { status = line; };
  const running = gateway(rest, token, signal, active, setStatus, (event) => {
    if (event.t === GatewayDispatchEvents.MessageCreate) enqueue(() => message(event.d));
    if (event.t === GatewayDispatchEvents.InteractionCreate) interact(event.d);
    if (event.t !== GatewayDispatchEvents.Ready) return;
    const body = commands.map((c) => ({ ...c, contexts: [InteractionContextType.BotDM] }));
    void rest.put(Routes.applicationCommands(event.d.application.id), { body }).catch(() => {
      if (active()) console.error("discord: couldn't register slash commands");
    });
  }).then((reason) => {
    if (reason === "unauthorized") rejectToken();
  }).catch(() => {
    if (!signal.aborted) console.error("discord: gateway stopped");
  });

  return {
    rejected,
    status: () => status,
    send,
    async sendFile(user: string, f: OutgoingFile) {
      const route = Routes.channelMessages(await channel(user));
      const caption = f.caption?.trim() ? f.caption : "";
      const separate = caption.length > max;
      const body = payload({ markdown: separate ? "" : caption });
      const files = [{ data: await readFile(f.path), name: f.name, contentType: f.mimeType }];
      const sent = await rest.post(route, { body, files }) as { id: string };
      if (separate) await send(user, { markdown: caption });
      return sent.id;
    },
    async edit(user: string, id: string, m: OutgoingMessage) {
      await rest.patch(Routes.channelMessage(await channel(user), id), { body: payload(m) });
    },
    async delete(user: string, id: string) {
      await rest.delete(Routes.channelMessage(await channel(user), id));
    },
    async typing(user: string) {
      await rest.post(Routes.channelTyping(await channel(user)));
    },
    async close() {
      controller.abort();
      rejectToken();
      rest.clearHashSweeper();
      rest.clearHandlerSweeper();
      await running;
    },
  };
}
