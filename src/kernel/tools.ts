// Keep japa's SDK tool contract usable by existing workspace extensions while Pi uses `output`.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import type { Static, TSchema } from "typebox";

type Result<D extends JsonValue> = ToolExecutionResult<D> & {
  readonly content?: NonNullable<ToolExecutionResult["output"]>;
};
type Definition<P extends TSchema, D extends JsonValue> = Omit<ToolRegistration<P, D>, "execute"> & {
  execute(args: Static<P>, api: ToolExecutionApi<D>, context: Context): Promise<Result<D>>;
};

/** Accept japa's original `content` result and Pi's `output`; expose both to direct SDK callers. */
export function defineTool<P extends TSchema, D extends JsonValue = JsonValue>(tool: Definition<P, D>) {
  return {
    ...tool,
    async execute(args: Static<P>, api: ToolExecutionApi<D>, context: Context) {
      const result = await tool.execute(args, api, context);
      const output = result.output ?? result.content ?? [];
      return { ...result, output, content: output };
    },
  };
}
