import {
  type APIActionRowComponent,
  type APIAttachment,
  type APIButtonComponentWithCustomId,
  type APIInteraction,
  type APIInteractionResponse,
  type APIStringSelectComponent,
  ApplicationCommandType,
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  TextInputStyle,
} from "discord-api-types/v10";
import type { Incoming, IncomingFile, OutgoingMessage } from "../../src/sdk.ts";

const FORM = "secret:";
const SELECT = "menu";
const MAX_DOWNLOAD = 20 * 1024 * 1024;

function cut(text: string, max: number) {
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** Discord takes five rows. Collapse long lists into a selector, keeping pagination and navigation buttons. */
export function payload(m: OutgoingMessage) {
  const rows = (m.buttons ?? []).filter((row) => row.length);
  if (m.secretForm) rows.unshift([{ label: "Enter secret", action: FORM + m.secretForm }]);
  const components: APIActionRowComponent<APIButtonComponentWithCustomId | APIStringSelectComponent>[] = [];
  if (rows.length > 5 || rows.some((row) => row.length > 5)) {
    // Keep up to two trailing multi-button rows (page controls, Back/Home) if there's room.
    const lastItem = rows.findLastIndex((row) => row.length === 1 || row.length > 5);
    const items = rows.splice(0, Math.max(lastItem + 1, rows.length - 2)).flat();
    if (items.length > (5 - rows.length) * 25) items.push(...rows.splice(0).flat());
    if (items.length > 125) throw new Error("Discord menus can show at most 125 options");
    for (let i = 0; i < items.length; i += 25) {
      const options = items.slice(i, i + 25).map((b) => ({ label: cut(b.label, 100), value: b.action }));
      components.push({
        type: ComponentType.ActionRow,
        components: [{ type: ComponentType.StringSelect, custom_id: `${SELECT}:${i}`, placeholder: "Choose an option", options }],
      });
    }
  }
  for (const row of rows) {
    components.push({
      type: ComponentType.ActionRow,
      components: row.map((b) => ({
        type: ComponentType.Button,
        style: b.action.startsWith(FORM) ? ButtonStyle.Primary : ButtonStyle.Secondary,
        label: cut(b.label, 80),
        custom_id: b.action,
      })),
    });
  }
  return { content: m.markdown, allowed_mentions: { parse: [] }, components };
}

/** The immediate Discord response and, except when just opening a modal, the input for the messaging surface. */
export function interaction(i: APIInteraction, user: string): {
  response: APIInteractionResponse;
  incoming?: Incoming;
} | undefined {
  const from = { user, chat: user, id: i.id, messageId: i.message?.id ?? i.id };
  const response = { type: InteractionResponseType.DeferredMessageUpdate } as const;
  if (i.type === InteractionType.ApplicationCommand && i.data.type === ApplicationCommandType.ChatInput) {
    return {
      response: { type: InteractionResponseType.DeferredChannelMessageWithSource },
      incoming: { ...from, command: i.data.name },
    };
  }
  if (i.type === InteractionType.MessageComponent) {
    const { custom_id } = i.data;
    if (i.data.component_type === ComponentType.StringSelect && custom_id.startsWith(`${SELECT}:`)) {
      return { response, incoming: { ...from, action: i.data.values[0] } };
    }
    if (i.data.component_type !== ComponentType.Button) return;
    if (!custom_id.startsWith(FORM)) return { response, incoming: { ...from, action: custom_id } };
    return {
      response: {
        type: InteractionResponseType.Modal,
        data: {
          custom_id,
          title: "Enter secret",
          components: [{
            type: ComponentType.Label,
            label: "Secret (won't be posted to chat)",
            component: { type: ComponentType.TextInput, custom_id: "value", style: TextInputStyle.Paragraph, required: true },
          }],
        },
      },
    };
  }
  if (i.type === InteractionType.ModalSubmit && i.data.custom_id.startsWith(FORM)) {
    const first = i.data.components[0];
    if (first?.type !== ComponentType.Label || first.component.type !== ComponentType.TextInput) return;
    const secretForm = i.data.custom_id.slice(FORM.length);
    return { response, incoming: { ...from, secretForm, text: first.component.value } };
  }
}

/** Discord's signed attachment URLs need no bot authorization. Bound both advertised and actual bytes. */
export async function download(attachments: APIAttachment[], signal: AbortSignal): Promise<IncomingFile[] | string> {
  const large = "Those files are too large. Send up to 20 MB per message.";
  if (attachments.reduce((sum, a) => sum + a.size, 0) > MAX_DOWNLOAD) return large;
  const files: IncomingFile[] = [];
  let remaining = MAX_DOWNLOAD;
  for (const a of attachments) {
    const url = new URL(a.url);
    if (url.origin !== "https://cdn.discordapp.com" && url.origin !== "https://media.discordapp.net") {
      throw new Error("Unexpected attachment host");
    }
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
    if (!response.ok || !response.body) throw new Error("Attachment unavailable");
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) {
      remaining -= chunk.length;
      if (remaining < 0) return large;
      chunks.push(chunk);
    }
    files.push({ name: a.filename, mimeType: a.content_type ?? "application/octet-stream", data: Buffer.concat(chunks) });
  }
  return files;
}
