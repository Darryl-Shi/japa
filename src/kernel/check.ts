import type { ToolRegistration } from "@earendil-works/pi-durable";
import { execFile } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { boot } from "./boot.ts";
import type { JapaExtension } from "./extension.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { fauxKit } from "./kit.ts";
import { discoverExtensions, linkSdk, loadExtensions, message } from "./loader.ts";
import { isKernelError } from "./runtime.ts";
import { cachedCopy } from "./workspace.ts";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const packaged = join(packageRoot, "extensions");

export const CHECK_KINDS = ["skill", "extension"] as const;

/** The problems with the skill or extension `name` in `dir` (the workspace or a job's clone of it); `[]` passes. */
export async function check(
  kind: (typeof CHECK_KINDS)[number],
  name: string,
  dir: string,
  home: string,
): Promise<string[]> {
  linkSdk(home, packageRoot); // so `dir`'s extensions resolve "japa/sdk"
  if (kind === "skill") return checkSkill(name, dir);
  return checkExtension(name, dir, home);
}

function checkSkill(name: string, dir: string): string[] {
  const file = join(dir, "skills", name, "SKILL.md");
  if (!existsSync(file)) return [`${file} does not exist`];
  try {
    const { data } = parseFrontmatter(readFileSync(file, "utf8"));
    return [
      ...(data.name === name ? [] : [`name must be "${name}"`]),
      ...(typeof data.description === "string" && data.description ? [] : ["description is required"]),
    ];
  } catch (error) {
    return [message(error)];
  }
}

/** Manifest, typecheck, the extension's own tests and a smoke load, stopping at the first that fails. */
async function checkExtension(name: string, dir: string, home: string): Promise<string[]> {
  const source = join(dir, "extensions", name);
  // A packaged extension (checked in japa's checkout) loads in place: its relative imports of japa's own `src/` and
  // `node_modules` resolve only there. Any other is loaded from a fresh copy, so an edited one isn't the cached module.
  const inPlace = resolve(source) === join(packaged, name);
  const file = inPlace ? join(source, "index.ts") : join(cachedCopy(home, source), "index.ts");
  const fresh = existsSync(source) ? [{ name, file }] : [];
  const found = discoverExtensions([packaged, join(dir, "extensions")]).filter((f) => f.name !== name);
  const { extensions, errors } = await loadExtensions([...found, ...fresh]);
  const failed = errors.filter((e) => e.name === name).map((e) => e.error);
  if (failed.length > 0) return failed;
  const extension = extensions.find((e) => e.name === name);
  if (extension === undefined) return [`${join(source, "index.ts")} does not exist`];
  const long = ((extension.provides?.tool ?? []) as ToolRegistration[]).filter((t) => t.description.length > 1024);
  if (long.length > 0) return long.map((t) => `tool "${t.name}": description is longer than 1024 characters`);

  const tmp = mkdtempSync(join(tmpdir(), "japa-check-"));
  const config = join(tmp, "tsconfig.json");
  // What japa's own tsc leaves out (e.g. webui's SvelteKit app, which svelte-check covers) stays out here too.
  const rootExclude = (JSON.parse(readFileSync(join(packageRoot, "tsconfig.json"), "utf8")).exclude ?? []) as string[];
  writeFileSync(
    config,
    JSON.stringify({
      extends: join(packageRoot, "tsconfig.json"),
      compilerOptions: { typeRoots: [join(packageRoot, "node_modules", "@types")] },
      include: [source],
      // `vitest` resolves only when they run, below
      exclude: [join(source, "**/*.test.ts"), ...rootExclude.map((p) => join(packageRoot, p))],
    }),
  );
  const compiled = await run("@typescript/native/bin/tsc", ["-p", config], source); // TypeScript 7 (`typescript` is 6, for svelte-check)
  rmSync(tmp, { recursive: true, force: true });
  if (compiled !== undefined) return [compiled];
  if (globSync("**/*.test.ts", { cwd: source }).length > 0) {
    const tested = await run(".bin/vitest", ["run", "--root", source, "--no-cache"], source);
    if (tested !== undefined) return [tested];
  }
  return smokeLoad(name, dir, extension);
}

/**
 * Runs japa's own `bin` (a path under its node_modules) with `args`; its output when it fails. The bins' `#!/usr/bin/env node` must find the Node
 * japa runs on, which a private-Node install doesn't put on PATH (or puts behind an older one).
 */
async function run(bin: string, args: string[], cwd: string): Promise<string | undefined> {
  const env = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}` };
  try {
    await promisify(execFile)(join(packageRoot, "node_modules", bin), args, { cwd, env });
    return undefined;
  } catch (error) {
    const { stdout, stderr } = error as { stdout: string; stderr: string };
    return `${stdout}${stderr}`.trim();
  }
}

/** Boots a throwaway daemon with `dir`'s extensions and the freshly loaded `extension`, checks that it loads, is described and has unique tool names. */
async function smokeLoad(name: string, dir: string, extension: JapaExtension): Promise<string[]> {
  const kit = fauxKit();
  const home = mkdtempSync(join(tmpdir(), "japa-check-"));
  // A throwaway daemon mustn't bring up the real desktop: it shares the container's name, and would recreate it
  // against this temp home. Nor take the web UI's port.
  const settings = { storage: { adapter: "memory" }, models: { cos: kit.model }, extensions: { desktop: { autostart: false }, webui: { port: 0 } } };
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings));
  const problems: string[] = [];
  try {
    const daemon = await boot({ home, extensionDirs: [packaged, join(dir, "extensions")], extensions: [kit.extension, extension] });
    const status = daemon.status();
    const loaded = status.extensions.find((e) => e.name === name);
    if (!loaded) problems.push("did not load");
    // Its own errors, not the kernel's (`sandbox`, where jobs can't run), whatever it's called.
    problems.push(...status.errors.filter((e) => e.name === name && !isKernelError(e)).map((e) => e.error));
    // The smoke home has no credentials. Only configured extensions should reach the CoS.
    const listed = daemon.capabilities().includes(`- ${name}: `);
    if (loaded?.state === "on" && !listed) problems.push("missing from the capabilities");
    if (loaded?.state === "not set up" && listed) problems.push("unconfigured extension listed in the capabilities");
    const tools = daemon.registry.snapshot().tools();
    for (const { tool } of tools.filter((t) => t.extension.name === name)) {
      for (const other of tools.filter((t) => t.tool.name === tool.name && t.extension.name !== name)) {
        problems.push(`tool "${tool.name}" is also provided by ${other.extension.name}`);
      }
    }
    await daemon.close().catch((error) => problems.push(`close: ${message(error)}`));
  } catch (error) {
    problems.push(`boot: ${message(error)}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return problems;
}
