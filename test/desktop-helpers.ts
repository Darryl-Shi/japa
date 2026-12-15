import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { JsonObject, ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import type { KernelContext } from "../src/kernel/contracts.ts";
import {
  type Desktop,
  type DesktopConfig,
  type Docker,
  type ExecResult,
  PROBE,
} from "../extensions/desktop/container.ts";
import { vi } from "vitest";
import { tempHome } from "./helpers.ts";

export const PNG = Buffer.from("fake png");

export function testConfig(docker: Docker): DesktopConfig {
  return { name: "japa-desktop", vncPort: 6080, cdpPort: 9222, docker };
}

/** A `KernelContext` with a temp home, the mutable `settings`, a secrets record, and the emitted trigger events. */
export function stubKernel(settings: JsonObject = {}) {
  const home = tempHome();
  const secrets: Record<string, string> = {};
  const emitted: { key: string; text: string }[] = [];
  const kernel = {
    home,
    settings: () => settings,
    secret: async (name: string) => secrets[name],
    setSecret: async (name: string, value: string) => void (secrets[name] = value),
    trigger: { home, emit: async (event: { key: string; text: string }) => void emitted.push(event) },
  } as unknown as KernelContext;
  return { kernel, home, settings, secrets, emitted };
}

/**
 * A stateful stand-in for the docker command: an image, one container, the desktop parts its watchdog probe finds
 * failing (`state.failing`; a stopped container runs no probe), and overridable replies.
 */
export function fakeDocker() {
  const calls: string[][] = [];
  const inputs: (string | undefined)[] = [];
  const state: { image: boolean; container?: { running: boolean; hash: string }; failing: string[] } = { image: true, failing: [] };
  const replies: { match: (args: string[]) => boolean; result: Partial<ExecResult> | Error }[] = [];
  let held: Promise<void> | undefined;

  const answer = async (args: string[]): Promise<Partial<ExecResult>> => {
    const [command, sub] = args;
    if (command === "container" && sub === "inspect") {
      if (!state.container) return { code: 1, stderr: `Error: No such container: ${args.at(-1)}\n` };
      if (args.includes("{{.State.Running}}")) return { stdout: Buffer.from(`${state.container.running}\n`) };
      return { stdout: Buffer.from(`${state.container.running} ${state.container.hash}\n`) };
    }
    if (command === "exec" && args.at(-1) === PROBE) {
      if (!state.container?.running) return { code: 1, stderr: "Error response from daemon: container is not running\n" };
      return { stdout: Buffer.from([...state.failing, "probed", ""].join("\n")) };
    }
    if (command === "restart") state.container!.running = true;
    if (command === "image" && sub === "rm") state.image = false;
    if (command === "image") return { code: state.image || sub === "rm" ? 0 : 1 };
    if (command === "build") {
      await held;
      state.image = true;
    }
    if (command === "run") {
      const label = args.find((a) => a.startsWith("japa.desktop.hash="))!;
      state.container = { running: true, hash: label.slice("japa.desktop.hash=".length) };
    }
    if (command === "start") state.container!.running = true;
    if (command === "stop") state.container!.running = false;
    if (command === "rm") state.container = undefined;
    if (command === "exec" && args.includes("import")) return { stdout: PNG };
    if (command === "exec" && args.includes("getmouselocation")) return { stdout: Buffer.from("X=1\nY=2\nSCREEN=0\nWINDOW=3\n") };
    return {};
  };

  const docker: Docker = async (args, options) => {
    calls.push(args);
    inputs.push(options?.input);
    const reply = replies.find((r) => r.match(args));
    const result = reply ? reply.result : await answer(args);
    if (result instanceof Error) throw result;
    return { code: 0, stdout: Buffer.alloc(0), stderr: "", ...result };
  };

  return {
    docker,
    calls,
    inputs,
    state,
    /** Holds `build` until the returned function is called. */
    holdBuild() {
      let release!: () => void;
      held = new Promise((resolve) => (release = resolve));
      return release;
    },
    reply(match: (args: string[]) => boolean, result: Partial<ExecResult> | Error) {
      replies.unshift({ match, result });
    },
    /** Like `reply`, for the first `times` matching calls only. */
    replyTimes(times: number, match: (args: string[]) => boolean, result: Partial<ExecResult> | Error) {
      replies.unshift({ match: (args) => match(args) && times-- > 0, result });
    },
  };
}

/** A `Desktop` that records `ready`'s `wait` and each exec, answering a screenshot, the cursor at 1,2 and "copied". */
export function fakeDesktop() {
  const calls: { argv: string[]; input?: string }[] = [];
  const waits: boolean[] = [];
  const replies: { match: (argv: string[]) => boolean; result: Partial<ExecResult> }[] = [];
  const answer = (argv: string[]): Partial<ExecResult> => {
    if (argv[0] === "import") return { stdout: PNG };
    if (argv[1] === "getmouselocation") return { stdout: Buffer.from("X=1\nY=2\nSCREEN=0\nWINDOW=3\n") };
    if (argv[0] === "xclip" && argv.at(-1) === "-o") return { stdout: Buffer.from("copied") };
    return {};
  };
  const desktop = {
    ready: async (wait: boolean) => void waits.push(wait),
    exec: async (argv: string[], input?: string) => {
      calls.push({ argv, input });
      const result = replies.find((r) => r.match(argv))?.result ?? answer(argv);
      return { code: 0, stdout: Buffer.alloc(0), stderr: "", ...result };
    },
  } as Desktop;
  return {
    desktop,
    calls,
    waits,
    reply(match: (argv: string[]) => boolean, result: Partial<ExecResult>) {
      replies.unshift({ match, result });
    },
  };
}

/** A tool api for job `job` in conversation `conversationId`, whose commits run on `docs`, keyed `<kind>:<conversation>`. */
export function fakeApi({ conversationId = 7, job = "1", docs = {} as Record<string, any> } = {}) {
  docs[`japa.job:${conversationId}`] = { jobId: job };
  docs["japa.jobs:1"] ??= { nextId: 2, jobs: { [job]: { id: job, status: "running" } } };
  const tx = {
    doc: async (token: { definition: { kind: string; initial(): unknown } }, id: number) =>
      (docs[`${token.definition.kind}:${id}`] ??= token.definition.initial()),
  };
  const api = { conversationId, commit: async (change: (t: typeof tx) => unknown) => change(tx) };
  return { api: api as unknown as ToolExecutionApi, docs };
}

export async function run(tool: ToolRegistration, args: object, api: ToolExecutionApi, signal?: AbortSignal) {
  const result = await tool.execute(args, api, signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT);
  if (result.kind !== undefined) throw new Error("Unexpected parked desktop call");
  return { ...result, content: result.output ?? [] };
}

export function resultText(result: ToolExecutionResult) {
  return result.output!.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
}

/** A duck-typed playwright `Locator` matching `count` elements; its actions are spies. */
export function fakeLocator({ count = 1, click = async (): Promise<unknown> => undefined } = {}) {
  return {
    count: async () => count,
    click: vi.fn(click),
    hover: vi.fn(async () => {}),
    fill: vi.fn(async () => {}),
    press: vi.fn(async () => {}),
    selectOption: vi.fn(async () => {}),
    innerText: async () => "Example",
    screenshot: async () => PNG,
    waitFor: vi.fn(async () => {}),
  };
}

/** A duck-typed playwright `Page` whose `ariaSnapshot` returns `snapshots` in turn, repeating the last; `emit` fires its listeners. */
export function fakePage({
  url = "https://example.com/",
  title = "Example",
  snapshots = ['- heading "Example" [ref=e1]'],
  refs = {} as Record<string, ReturnType<typeof fakeLocator>>,
} = {}) {
  const listeners: Record<string, ((value: unknown) => void)[]> = {};
  let shots = 0;
  return {
    url: () => url,
    title: async () => title,
    goto: async (to: string) => void (url = to),
    ariaSnapshot: async () => snapshots[Math.min(shots++, snapshots.length - 1)],
    getByRef: (ref: string) => refs[ref] ?? fakeLocator({ count: 0 }),
    on: (event: string, listener: (value: unknown) => void) => void (listeners[event] ??= []).push(listener),
    emit: (event: string, value: unknown) => listeners[event]?.forEach((listener) => listener(value)),
    keyboard: { press: vi.fn(async () => {}) },
    bringToFront: vi.fn(async () => {}),
    screenshot: async () => PNG,
    evaluate: async (js: string) => ({ ran: js }),
  };
}

/** A duck-typed playwright `Browser` with one context holding `pages`; `newPage` adds a fake page. */
export function fakeBrowser(pages: ReturnType<typeof fakePage>[]) {
  const newPage = async () => {
    const page = fakePage();
    pages.push(page);
    return page;
  };
  return { isConnected: () => true, contexts: () => [{ pages: () => pages, on() {}, newPage }], close: vi.fn(async () => {}) };
}
