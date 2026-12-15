import { defineDoc as piDefineDoc } from "@earendil-works/pi-durable";
import type {
  CommonDocDefinition, ConversationDocToken, JsonObject, LatestConversationSemantics,
  RewindableConversationDocToken, RewindableConversationSemantics, SessionDocToken, TaskDocToken,
} from "@earendil-works/pi-durable";

type Definition<T extends JsonObject> = Omit<CommonDocDefinition<T>, "checkpointWhen"> &
  Partial<Pick<CommonDocDefinition<T>, "checkpointWhen">>;

// Existing workspace extensions may omit the policy, as Pi 1.0 allowed.
export function defineDoc<T extends JsonObject>(definition: Definition<T> & { scope: "session" }): SessionDocToken<T>;
export function defineDoc<T extends JsonObject>(definition: Definition<T> & LatestConversationSemantics): ConversationDocToken<T>;
export function defineDoc<T extends JsonObject>(definition: Definition<T> & RewindableConversationSemantics): RewindableConversationDocToken<T>;
export function defineDoc<T extends JsonObject>(definition: Definition<T> & { scope: "task" }): TaskDocToken<T>;
export function defineDoc<T extends JsonObject>(definition: Definition<T> & { scope: "session" | "conversation" | "task" }): SessionDocToken<T> | ConversationDocToken<T> | TaskDocToken<T> | RewindableConversationDocToken<T> {
  return piDefineDoc({ checkpointWhen: () => false, ...definition } as CommonDocDefinition<T> & { scope: "session" });
}
