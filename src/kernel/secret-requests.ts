import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { type Conversation, defineDoc, type Harness, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import { defineTool } from "./tools.ts";
import type { SecretsStore } from "./contracts.ts";

export type SecretRequest = { id: string; name: string; why: string; at: number };

/** The chat sign-in's secret request is named `<extension>.authorize`: only `connect` makes one. */
export const AUTHORIZE_SUFFIX = ".authorize";

// On the root conversation. `fulfilledBy`: the chat message that carried the latest secret fulfilled from a chat.
export const SecretRequestsDoc = defineDoc<{ nextId: number; pending: SecretRequest[]; fulfilledBy?: string }>({
  kind: "japa.secretRequests",
  version: 1,
  scope: "conversation",
  checkpointWhen: () => false,
  history: "latest",
  fork: "initial",
  initial: () => ({ nextId: 1, pending: [] }),
});

export function renderPending(pending: SecretRequest[]): string | undefined {
  return pending.length ? pending.map((r) => `- ${r.name}: ${r.why}`).join("\n") : undefined;
}

/** Adds a pending request for `name`; false when one is already pending. */
export async function addSecretRequest(tx: Tx, name: string, why: string): Promise<boolean> {
  const doc = await tx.doc(SecretRequestsDoc, ROOT_CONVERSATION_ID);
  if (doc.pending.some((r) => r.name === name)) return false;
  doc.pending.push({ id: String(doc.nextId++), name, why, at: Date.now() });
  return true;
}

/** Withdraws the pending request for `name`; false when none is pending. */
export async function removeSecretRequest(tx: Tx, name: string): Promise<boolean> {
  const doc = await tx.doc(SecretRequestsDoc, ROOT_CONVERSATION_ID);
  const kept = doc.pending.filter((r) => r.name !== name);
  if (kept.length === doc.pending.length) return false;
  doc.pending = kept;
  return true;
}

const SECRET_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

/** The CoS's tool to ask the user for a secret; the value goes straight to the secrets store. */
export const secretRequest = defineTool({
  name: "secret_request",
  description:
    "Ask the user for a secret, such as an API key, by name (e.g. svc.token) and why it's needed. " +
    "A model provider's API key is `<provider>.apiKey`, e.g. `openai.apiKey`. " +
    "Returns at once; you'll be told when it's provided. You never see the value.",
  parameters: Type.Object({ name: Type.String(), why: Type.String() }),
  execute: async ({ name, why }, api, context) => {
    // A sign-in's request belongs to `connect`, which consumes the answer.
    if (!SECRET_NAME.test(name) || name.endsWith(AUTHORIZE_SUFFIX)) return reply("Invalid secret name.");
    const added = await api.commit((tx) => addSecretRequest(tx, name, why), context);
    return reply(added ? `Asked the user for ${name}. You'll be told when it's provided.` : `Already asked for ${name}.`);
  },
});

/**
 * Stores `value` as the secret pending request `requestId` asked for, removes the request (recording `by`, if given: the
 * chat message that carried it) and tells the CoS, except for a sign-in's request, whose outcome `connect` reports;
 * returns the secret's name.
 */
export async function fulfilSecret(
  harness: Harness,
  root: Conversation,
  secrets: SecretsStore,
  requestId: string,
  value: string,
  context: Context,
  by?: string,
): Promise<string> {
  const { pending } = (await harness.snapshot(SecretRequestsDoc, root.id, context))!;
  const request = pending.find((r) => r.id === requestId);
  if (request === undefined) throw new Error(`No pending request ${requestId}`);
  await secrets.set(request.name, value);
  await root.commit(async (tx) => {
    const doc = await tx.doc(SecretRequestsDoc, root.id);
    doc.pending = doc.pending.filter((r) => r.id !== requestId);
    if (by !== undefined) doc.fulfilledBy = by;
  }, context);
  if (!request.name.endsWith(AUTHORIZE_SUFFIX)) {
    const content = `[secret ${request.name} provided]`;
    await root.submit({ type: "input", content, requestId: `secret:${requestId}` }, context);
  }
  return request.name;
}

// The requestId of a decline's CoS note, before the request's id: a repeat is a no-op.
const DECLINED_PREFIX = "secret-declined:";

/**
 * Removes pending request `requestId` and tells the CoS it was declined, except for a sign-in's request, whose outcome
 * `connect` reports; returns the request.
 */
export async function declineSecret(
  harness: Harness,
  root: Conversation,
  requestId: string,
  context: Context,
): Promise<SecretRequest> {
  const { pending } = (await harness.snapshot(SecretRequestsDoc, root.id, context))!;
  const request = pending.find((r) => r.id === requestId);
  if (request === undefined) throw new Error(`No pending request ${requestId}`);
  await root.commit(async (tx) => {
    const doc = await tx.doc(SecretRequestsDoc, root.id);
    doc.pending = doc.pending.filter((r) => r.id !== requestId);
  }, context);
  if (!request.name.endsWith(AUTHORIZE_SUFFIX)) {
    const content = `[secret ${request.name} declined]`;
    await root.submit({ type: "input", content, requestId: `${DECLINED_PREFIX}${requestId}` }, context);
  }
  return request;
}
