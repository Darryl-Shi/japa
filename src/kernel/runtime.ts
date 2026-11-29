import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  type Conversation,
  defineExtension,
  type Extension,
  type Registry,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ExtensionState, extensionState, type SecretReader } from "./availability.ts";
import { capabilities } from "./capabilities.ts";
import {
  ACTIVATION_ORDER,
  CONTRACTS,
  type Dispose,
  type KernelContext,
  type MessagingContext,
} from "./contracts.ts";
import type { JapaExtension } from "./extension.ts";
import { jobsExtension, type JobsOptions, reconfigureJobs } from "./jobs/cos.ts";
import { discoverExtensions, type LoadError, loadExtensions, message } from "./loader.ts";
import type { Settings } from "./settings.ts";
import { loadSkills, type Skill, skillsExtension } from "./skills.ts";
import type { SubmissionIndex } from "./submissions.ts";
import { cachedCopy, dirHash } from "./workspace.ts";

export type Runtime = ReturnType<typeof createRuntime>;

const KERNEL_ERROR = Symbol("japa.kernelError");

/**
 * An error the kernel shows in status under `name`: its own (`workspace`, `models`, `sandbox`, ...), or a secrets read
 * that failed for an extension. Not one of loading or starting a component, though a component may have that name:
 * it neither counts against one (`isKernelError`), nor goes when one is reloaded.
 */
export function kernelError(name: string, error: string): LoadError {
  const made = { name, error };
  Object.defineProperty(made, KERNEL_ERROR, { value: true });
  return made;
}

/** Whether `error` was made by `kernelError`. */
export const isKernelError = (error: LoadError) => Boolean((error as Record<symbol, unknown>)[KERNEL_ERROR]);

/** Shown while `<home>/workers`, from when jobs had worker profiles, is still there. */
const WORKERS_NOTICE = kernelError("workers", "~/.japa/workers/ is no longer used: jobs have no profiles");

/**
 * The daemon's live extension state: the loaded extensions, their activations and built Pi Durable extensions, the
 * skills, root selection and capabilities text; `start` activates extensions, `reconcile` reloads the workspace
 * extensions in `<home>/extensions` that changed on disk, and the skills.
 * Only the available extensions (see `availability.ts`), and their skills, reach the root selection, the jobs' agents
 * and the capabilities; `refreshAvailability` recomputes which those are.
 */
export function createRuntime(input: {
  home: string;
  packageRoot: string;
  packaged: string[]; // the packaged extension dirs, whose extensions a workspace one can override
  settings: Settings;
  secrets: SecretReader; // to tell which extensions are set up
  extensions: JapaExtension[];
  errors: LoadError[];
  sources: Map<string, string>; // the directory of each extension loaded from disk, by name
  hashes: Map<string, string>; // the `dirHash` of each workspace extension when it was loaded, by name
  models: Models;
  registry: Registry;
  selection: Extension[]; // the root's, filled by `start`
  cos: Extension;
  safety: Extension; // selected by the root and every job
  sandboxProblem: () => string | undefined; // why jobs can't run here, if they can't
  publish: JobsOptions["publish"]; // a completed job's changes going live
  closeSandbox: JobsOptions["closeSandbox"];
  jobEnded: JobsOptions["ended"]; // a job ended: its kept clone is kept from then
  submissions?: () => SubmissionIndex | undefined;
  kernel: (extension: string) => KernelContext;
  messaging: MessagingContext; // kernel-internal, given to contract activations only
}) {
  const { home, packageRoot, packaged, settings, sources, hashes, models, registry, selection } = input;
  const activations: { extension: string; contract: string; dispose: Dispose }[] = []; // in activation order
  const built = new Map<string, Extension>();
  let jobsOptions: JobsOptions | undefined;
  let content: { jobs: Extension; skills: Extension } | undefined; // installed by `reloadContent`
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };
  const buckets = new Map<string, LoadError[]>();
  const syncErrors = () => {
    runtime.errors.splice(0, runtime.errors.length, ...[...buckets.values()].flat());
  };
  buckets.set("initial", [...input.errors]);

  const runtime = {
    extensions: input.extensions,
    errors: [...input.errors] as LoadError[],
    /** The extension-built Pi Durable extensions, by japa extension name. */
    built: built as ReadonlyMap<string, Extension>,
    /** The names of the extensions agents may use now, and each loaded extension's state, by name. */
    available: new Set<string>() as ReadonlySet<string>,
    states: new Map<string, ExtensionState>() as ReadonlyMap<string, ExtensionState>,
    capabilities: "",
    /** The skills agents see: the available extensions', with the package's and the user's. */
    skills: new Map<string, Skill>() as ReadonlyMap<string, Skill>,
    setDiagnostics: (bucket: string, items: LoadError[]) => {
      if (items.length === 0) buckets.delete(bucket);
      else buckets.set(bucket, [...items]);
      syncErrors();
    },
    refreshCapabilities: () => {
      runtime.capabilities = capabilities({
        extensions: runtime.extensions.filter((e) => runtime.available.has(e.name)),
        models: settings.models,
      });
    },
    start,
    /**
     * Recomputes the extensions' states, serialized with `reconcile`; when the available ones changed, reloads the
     * content (the skills follow them), resets the root selection and capabilities and, given `root`, reconfigures
     * the unfinished jobs.
     */
    refreshAvailability: (root?: Conversation) => serialize(() => refreshAvailability(root)),
    /** Re-applies each unfinished job's agent, so it picks up the current extensions and skills. */
    reconfigure: (root: Conversation) => root.commit((tx) => reconfigureJobs(tx, jobsOptions!), ctx),
    /** `reconcile`, serialized with `refreshAvailability`. */
    reconcile: (root: Conversation) => serialize(() => reconcile(root)),
    /** Disposes the activations of every contract `which` names, newest first. */
    dispose: (which: (contract: string) => boolean) => dispose((a) => which(a.contract)),
  };

  /**
   * Activates `extensions`' contributions to each of `names` in turn, reloading the content after tools; returns the
   * activation errors, which are also recorded, and the content errors.
   */
  async function start(extensions: JapaExtension[], names: string[]): Promise<LoadError[]> {
    const errors: LoadError[] = [];
    let contentErrors: LoadError[] = [];
    for (const name of names) {
      for (const e of extensions) {
        if (name === "tool") {
          try {
            const dispose = await e.setup?.(input.kernel(e.name));
            if (dispose) activations.push({ extension: e.name, contract: "setup", dispose });
          } catch (err) {
            errors.push({ name: e.name, error: `setup: ${message(err)}` });
            continue;
          }
          if (e.provides?.tool || e.durable) {
            try {
              const extension = defineExtension({
                name: e.name,
                tools: e.provides?.tool as ToolRegistration[] | undefined,
                ...e.durable,
              });
              registry.install(extension);
              built.set(e.name, extension);
            } catch (err) {
              errors.push({ name: e.name, error: `tool: ${message(err)}` });
            }
          }
          continue;
        }
        for (const c of e.provides?.[name] ?? []) {
          try {
            const dispose = await CONTRACTS.get(name)!.activate?.(c, input.kernel(e.name), input.messaging);
            if (dispose) activations.push({ extension: e.name, contract: name, dispose });
          } catch (err) {
            errors.push({ name: e.name, error: `${name}: ${message(err)}` });
          }
        }
      }
      if (name === "tool") {
        await computeStates();
        contentErrors = reloadContent();
      }
    }
    for (const e of errors) {
      const key = `ext:${e.name}`;
      runtime.setDiagnostics(key, [...(buckets.get(key) ?? []), e]);
    }
    return [...errors, ...contentErrors];
  }

  /**
   * Recomputes `runtime.states` and `runtime.available` from the stored secrets and `settings.extensions`. A secrets
   * read that throws counts as not set: each extension's goes to `errors` as `secrets: <message>`, replacing the
   * previous computation's, and each distinct one is logged once, naming the extensions it hit.
   */
  async function computeStates() {
    const states = new Map<string, ExtensionState>();
    const failed: LoadError[] = [];
    for (const e of runtime.extensions) {
      const secrets: SecretReader = {
        get: (name) =>
          input.secrets.get(name).catch((error: unknown) => {
            failed.push(kernelError(e.name, `secrets: ${message(error)}`));
            throw error;
          }),
      };
      states.set(e.name, await extensionState(e, secrets, settings.extensions));
    }
    runtime.states = states;
    runtime.available = new Set([...states].flatMap(([name, state]) => (state === "on" ? [name] : [])));
    runtime.setDiagnostics("secrets", failed);
    for (const [error, hit] of Map.groupBy(failed, (f) => f.error)) {
      console.error(`${hit.map((f) => f.name).join(", ")}: ${error}`);
    }
  }

  async function refreshAvailability(root?: Conversation) {
    const before = runtime.available;
    await computeStates();
    const after = runtime.available;
    if (content === undefined) return; // before the tool phase, whose `reloadContent` uses the new states
    if (before.size === after.size && [...before].every((name) => after.has(name))) return;
    reloadContent();
    if (root) await runtime.reconfigure(root);
  }

  /** Resets the root selection: the CoS, safety, jobs and skills extensions, then the available built ones. */
  function select() {
    const available = [...built].flatMap(([name, extension]) => (runtime.available.has(name) ? [extension] : []));
    selection.splice(0, selection.length, input.cos, input.safety, content!.jobs, content!.skills, ...available);
  }

  /**
   * Reloads skills (the package's, the available extensions', the user's), installs `japa-skills` and `japa-jobs`,
   * and resets the root selection; returns the skill errors, and a notice of a leftover `<home>/workers`.
   */
  function reloadContent(): LoadError[] {
    const skillsOf = (use: (extension: string) => boolean) =>
      loadSkills([
        join(packageRoot, "skills"),
        ...[...sources].flatMap(([name, dir]) => (use(name) ? [join(dir, "skills")] : [])),
        join(home, "skills"),
      ]);
    // Every extension's skills are checked, so an unavailable extension's bad skill is reported too.
    const all = skillsOf(() => true);
    const skills = skillsOf((name) => runtime.available.has(name)).skills;
    const errors = [...all.errors, ...(existsSync(join(home, "workers")) ? [WORKERS_NOTICE] : [])];
    runtime.setDiagnostics("content", errors);
    runtime.skills = skills;
    const skillsExt = skillsExtension(skills);
    jobsOptions = {
      settings,
      models,
      extensions: built,
      available: () => runtime.available,
      skills: skillsExt,
      safety: input.safety,
      sandboxProblem: input.sandboxProblem,
      publish: input.publish,
      closeSandbox: input.closeSandbox,
      ended: input.jobEnded,
      ...(input.submissions?.() !== undefined && { submissions: input.submissions() }),
    };
    const jobs = jobsExtension(jobsOptions);
    registry.install(skillsExt);
    registry.install(jobs);
    content = { jobs, skills: skillsExt };
    select();
    runtime.refreshCapabilities();
    return errors;
  }

  async function dispose(which: (a: (typeof activations)[number]) => boolean) {
    const picked = activations.filter(which);
    activations.splice(0, activations.length, ...activations.filter((a) => !which(a)));
    for (const a of picked.reverse()) await a.dispose();
  }

  /**
   * Reloads the workspace extensions that were added, changed or removed, then the content; packaged ones never, except
   * that removing a workspace override loads the packaged extension again. A changed extension is imported from a copy
   * at `<home>/.cache/extensions/<name>-<hash>`, so its own modules are imported afresh.
   */
  async function reconcile(root: Conversation): Promise<{ errors: LoadError[]; notices: string[] }> {
    const workspace = join(home, "extensions");
    const all = discoverExtensions([...packaged, workspace]);
    const found = all
      .filter((f) => dirname(dirname(f.file)) === workspace)
      .map((f) => ({ ...f, hash: dirHash(dirname(f.file)) }));
    const changed = found.filter((f) => hashes.get(f.name) !== f.hash);
    const removed = [...hashes.keys()].filter((name) => !found.some((f) => f.name === name));
    const restored = all.filter((f) => removed.includes(f.name));
    const names = new Set([...changed.map((f) => f.name), ...removed]);

    for (const name of names) {
      await dispose((a) => a.extension === name);
      const extension = built.get(name);
      if (extension) registry.uninstall(extension);
      built.delete(name);
      sources.delete(name);
      hashes.delete(name);
    }
    runtime.extensions = runtime.extensions.filter((e) => !names.has(e.name));

    const copies = changed.map((f) => {
      const copy = cachedCopy(home, dirname(f.file));
      hashes.set(f.name, f.hash);
      return { name: f.name, file: join(copy, "index.ts") };
    });
    const { extensions: loaded, errors: loadErrors } = await loadExtensions([...copies, ...restored]);
    for (const e of loaded) sources.set(e.name, dirname([...changed, ...restored].find((f) => f.name === e.name)!.file));
    runtime.extensions = [...runtime.extensions, ...loaded];
    const notices = loaded
      .filter((e) => Object.keys(e.provides ?? {}).some((name) => CONTRACTS.get(name)?.phase === "boot"))
      .map((e) => `${e.name}: storage/secrets changes apply after a restart`);

    const initial = buckets.get("initial");
    if (initial !== undefined) {
      buckets.set("initial", initial.filter((e) => !names.has(e.name) || isKernelError(e)));
    }
    for (const name of names) {
      runtime.setDiagnostics(`ext:${name}`, loadErrors.filter((e) => e.name === name));
    }
    const extra = loadErrors.filter((e) => !names.has(e.name));
    runtime.setDiagnostics("reconcile", extra);
    const errors = [...loadErrors, ...(await start(loaded, ACTIVATION_ORDER))];
    await root.commit((tx) => reconfigureJobs(tx, jobsOptions!), ctx);
    return { errors, notices };
  }

  return runtime;
}
