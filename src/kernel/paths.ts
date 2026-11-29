import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** The `japa` launcher the installer writes for the user whose home is `userHome`. */
export function launcherPath(userHome = homedir()): string {
  return join(userHome, ".local", "bin", "japa");
}

/** Whether `path` is `dir` or under it. */
export function within(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep));
}

/**
 * `path` with every symlink resolved, dangling ones included, and its missing tail kept as it is; undefined for a
 * symlink loop.
 */
export function realPath(path: string, depth = 0): string | undefined {
  if (depth > 40) return undefined;
  try {
    return realpathSync(path);
  } catch {}
  const parent = dirname(path);
  if (parent === path) return path;
  const realParent = realPath(parent, depth + 1);
  if (realParent === undefined) return undefined;
  const real = join(realParent, basename(path));
  let link: string;
  try {
    link = readlinkSync(real);
  } catch {
    return real; // missing, or not a symlink
  }
  return realPath(resolve(realParent, link), depth + 1);
}

/** Whether `path` itself is a symlink. */
export function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
