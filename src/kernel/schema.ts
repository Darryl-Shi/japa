import { Type, type TUnsafe } from "typebox";

/** Keep TypeBox inference for japa's existing SDK schemas; Pi now accepts plain JSON Schema. */
export function StringEnum<const T extends readonly string[]>(values: T, options: Record<string, unknown> = {}): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}
