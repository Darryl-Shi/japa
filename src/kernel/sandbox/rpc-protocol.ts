import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

export type EnvMethod = Exclude<keyof ExecutionEnv, "id" | "cwd">;

/** Compile-time exhaustive map ensuring every `ExecutionEnv` method is listed in `EXECUTION_ENV_METHODS`. */
const METHOD_TABLE: Record<EnvMethod, true> = {
  absolutePath: true,
  joinPath: true,
  readTextFile: true,
  openTextLineReader: true,
  readTextLines: true,
  readBinaryFile: true,
  openBinaryReader: true,
  writeFile: true,
  appendFile: true,
  truncateFile: true,
  flushFile: true,
  flushDir: true,
  renameFile: true,
  fileInfo: true,
  listDir: true,
  listFiles: true,
  openFileSearch: true,
  openDirReader: true,
  watch: true,
  canonicalPath: true,
  exists: true,
  createDir: true,
  remove: true,
  createTempDir: true,
  createTempFile: true,
  cleanup: true,
  exec: true,
};

export const EXECUTION_ENV_METHODS = Object.keys(METHOD_TABLE) as readonly EnvMethod[];

export type RpcRequest = {
  id: number;
  cwd?: string;
  handle?: number;
  method: string;
  args: unknown[];
  aborted?: boolean;
};

export type RpcCancel = { cancel: number };

export type RpcInbound = RpcRequest | RpcCancel;

export type RpcOutbound = {
  id: number;
  call?: unknown[];
  result?: unknown;
  thrown?: string;
};

export type RpcBytes = { $bytes: string };
export type RpcContext = { $context: true };
export type RpcCallback = { $callback: true };
export type RpcError = { $error: string; code?: unknown; message: string; path?: string; spillPath?: unknown };
export type RpcHandle = { $handle: number; methods: string[]; mode?: unknown };
