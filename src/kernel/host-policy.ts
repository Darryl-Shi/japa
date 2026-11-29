import { resolve } from "node:path";
import { realPath, within } from "./paths.ts";

export type HostPathPolicy = {
  /** Whether `path` (resolved against `cwd`, when given) is or resolves through symlinks inside any denied path. */
  isDenied(path: string, cwd?: string): boolean;
};

/**
 * Enforces the kernel's protected-path deny list (`secrets/`, DB files, etc.) against both lexical paths and their
 * resolved symlink targets, failing closed if a path hits a symlink loop.
 */
export function createHostPathPolicy(deny: readonly string[]): HostPathPolicy {
  const targets = deny.flatMap((dir) => {
    const lexical = resolve(dir);
    const real = realPath(lexical);
    return real !== undefined && real !== lexical ? [lexical, real] : [lexical];
  });
  return {
    isDenied(path: string, cwd?: string) {
      const lexical = cwd === undefined ? resolve(path) : resolve(cwd, path);
      if (targets.some((d) => within(lexical, d))) return true;
      const real = realPath(lexical);
      if (real === undefined) return true; // symlink loop: fail closed
      return targets.some((d) => within(real, d));
    },
  };
}
