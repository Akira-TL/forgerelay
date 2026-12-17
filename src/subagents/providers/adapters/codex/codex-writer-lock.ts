import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { errorMessage } from "../../shared.js";

export type CodexWriterLockObservation =
  | { state: "held" }
  | { state: "free" }
  | { state: "unknown"; reason: string };

export interface CodexWriterLockInspector {
  platform: NodeJS.Platform;
  readLockTable(): Promise<string>;
  inode(path: string): Promise<bigint | undefined>;
}

export const LINUX_LOCK_TABLE = "/proc/locks";

export const systemCodexWriterLockInspector: CodexWriterLockInspector = {
  platform: process.platform,
  readLockTable: () => readFile(LINUX_LOCK_TABLE, "utf8"),
  inode: async (path) => {
    try {
      return (await stat(path, { bigint: true })).ino;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
};

const THREAD_ID = /^[0-9A-Za-z][0-9A-Za-z-]*$/;
const LOCK_RECORD = /^\d+:\s+(?:->\s+)?\S+\s+\S+\s+\S+\s+-?\d+\s+[0-9a-fA-F]+:[0-9a-fA-F]+:(\d+)\s/;

export function codexHomeDirectory(env: NodeJS.ProcessEnv): string | undefined {
  const configured = env.CODEX_HOME;
  if (configured) return isAbsolute(configured) ? configured : undefined;
  const home = env.HOME || homedir();
  return home && isAbsolute(home) ? join(home, ".codex") : undefined;
}

export function codexWriterLockPath(codexHome: string, threadId: string): string | undefined {
  return THREAD_ID.test(threadId) ? join(codexHome, "thread-writer-locks", `${threadId}.lock`) : undefined;
}

export async function inspectCodexWriterLocks(
  env: NodeJS.ProcessEnv,
  threadIds: readonly string[],
  inspector: CodexWriterLockInspector,
): Promise<Map<string, CodexWriterLockObservation>> {
  const observations = new Map<string, CodexWriterLockObservation>();
  const unknown = (reason: string) => {
    for (const id of threadIds) observations.set(id, { state: "unknown", reason });
    return observations;
  };
  if (!threadIds.length) return observations;
  if (inspector.platform !== "linux") {
    return unknown(`thread writer locks can only be inspected through ${LINUX_LOCK_TABLE} on Linux.`);
  }
  const codexHome = codexHomeDirectory(env);
  if (!codexHome) return unknown("CODEX_HOME does not resolve to an absolute directory.");

  const paths = new Map<string, string>();
  for (const id of threadIds) {
    const path = codexWriterLockPath(codexHome, id);
    if (path) paths.set(id, path);
    else observations.set(id, { state: "unknown", reason: `thread id ${id} does not name a lock file.` });
  }
  try {
    const before = new Map<string, bigint | undefined>();
    for (const [id, path] of paths) before.set(id, await inspector.inode(path));
    const pending = [...before].filter(([, inode]) => inode !== undefined);
    if (!pending.length) {
      for (const id of paths.keys()) observations.set(id, { state: "free" });
      return observations;
    }
    const locked = lockedInodes(await inspector.readLockTable());
    for (const [id, path] of paths) {
      const inode = before.get(id);
      if (inode === undefined) {
        observations.set(id, { state: "free" });
      } else if ((await inspector.inode(path)) !== inode) {
        const reason = `the writer lock file for thread ${id} changed while it was inspected.`;
        observations.set(id, { state: "unknown", reason });
      } else {
        observations.set(id, locked.has(inode) ? { state: "held" } : { state: "free" });
      }
    }
    return observations;
  } catch (error) {
    return unknown(`thread writer locks could not be inspected: ${errorMessage(error)}`);
  }
}

export function lockedInodes(table: string): Set<bigint> {
  const inodes = new Set<bigint>();
  for (const line of table.split("\n")) {
    const match = LOCK_RECORD.exec(line.trim() + " ");
    if (match) inodes.add(BigInt(match[1]!));
  }
  return inodes;
}

export const CODEX_WRITER_LOCK_MIN_VERSION = "0.147.0";

export function codexWriterLockVersionGap(versionOutput: string): string | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput);
  if (!match) return `the Codex CLI version could not be read from "${versionOutput.trim().slice(0, 200)}".`;
  const found = match.slice(1, 4).map(Number);
  const minimum = CODEX_WRITER_LOCK_MIN_VERSION.split(".").map(Number);
  const order = found.map((part, index) => part - minimum[index]!).find((difference) => difference !== 0) ?? 0;
  return order < 0
    ? `Codex ${match[0]} predates ${CODEX_WRITER_LOCK_MIN_VERSION}, `
      + "the first version that takes a writer lock for every thread."
    : undefined;
}
