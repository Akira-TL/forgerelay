import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  ExternalProviderSessionHolderUnknownError,
  ExternalProviderSessionNotHeldError,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionDeliverInput,
  type ExternalProviderSessionDeliveryResult,
  type ExternalProviderSessionDiscoverInput,
  type ExternalProviderSessionDiscovery,
  type ExternalProviderSessionHolderInput,
  type ExternalProviderSessionHolderState,
  type ExternalProviderSessionObservation,
} from "../../external/external-sessions.js";
import {
  runExternalCommand,
  type ExternalCommandRunner,
} from "../../runtime/external-command.js";
import { asRecord, directString, errorMessage } from "../../shared.js";
import {
  withCodexAppServer,
  type CodexAppServerClient,
  type CodexAppServerOptions,
} from "./codex-app-server.js";
import { codexCommandEnvironment } from "./codex.js";
import {
  codexWriterLockVersionGap,
  inspectCodexWriterLocks,
  systemCodexWriterLockInspector,
  type CodexWriterLockInspector,
  type CodexWriterLockObservation,
} from "./codex-writer-lock.js";

export interface CodexThreadSummary {
  id: string;
  cwd: string;
  status: CodexThreadStatus;
  name?: string;
  createdAt?: string;
}

export interface CodexThreadStatus {
  type: string;
  activeFlags: string[];
}

export type CodexAppServerConnector = <T>(
  options: CodexAppServerOptions,
  use: (client: CodexAppServerClient) => Promise<T>,
) => Promise<T>;

export const CODEX_DISCOVERED_SOURCE_KINDS = ["cli", "vscode", "exec", "appServer"] as const;
export const CODEX_THREAD_LIST_PAGE_SIZE = 100;
export const CODEX_THREAD_LIST_MAX_PAGES = 100;

export class CodexExternalProviderSessions implements ExternalProviderSessionCapability {
  constructor(
    private readonly runner: ExternalCommandRunner = runExternalCommand,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly connect: CodexAppServerConnector = withCodexAppServer,
    private readonly writerLocks: CodexWriterLockInspector = systemCodexWriterLockInspector,
  ) {}

  async discover(input: ExternalProviderSessionDiscoverInput): Promise<ExternalProviderSessionDiscovery> {
    const roots = await workspaceRoots(input.workspaceRoot);
    const { threads, loaded } = await this.appServer(input.signal, async (client) => ({
      loaded: await loadedThreadIds(client),
      threads: await listThreads(client),
    }));
    const inside = threads.filter((thread) => roots.some((root) => pathInside(resolve(thread.cwd), root)));
    const unloaded = inside.filter((thread) => thread.status.type === "notLoaded" && !loaded.has(thread.id));
    const locks = await this.inspectWriterLocks(unloaded.map((thread) => thread.id), input.signal);
    const sessions = inside.map((thread): ExternalProviderSessionObservation => {
      const lock = locks.get(thread.id);
      return {
        providerSessionId: thread.id,
        cwd: thread.cwd,
        ...(lock ? writerLockHolderState(lock) : holderState(thread.status, loaded.has(thread.id))),
        ...(thread.name ? { name: thread.name } : {}),
        ...(thread.createdAt ? { startedAt: thread.createdAt } : {}),
      };
    });
    return { sessions };
  }

  async holderStatus(input: ExternalProviderSessionHolderInput): Promise<ExternalProviderSessionHolderState> {
    const state = await this.daemonHolderStatus(input);
    if (state.held) return state;
    const locks = await this.inspectWriterLocks([input.providerSessionId], input.signal);
    const lock = locks.get(input.providerSessionId)!;
    if (lock.state !== "unknown") return writerLockHolderState(lock);
    throw new ExternalProviderSessionHolderUnknownError(
      `Codex thread ${input.providerSessionId} is not loaded by the local Codex app-server daemon, and whether `
        + `another Codex process holds its thread writer lock cannot be determined: ${lock.reason}`,
    );
  }

  private async daemonHolderStatus(
    input: ExternalProviderSessionHolderInput,
  ): Promise<ExternalProviderSessionHolderState> {
    return this.appServer(input.signal, async (client) => {
      const loaded = await loadedThreadIds(client);
      if (!loaded.has(input.providerSessionId)) return { held: false, status: "unknown", providerStatus: "notLoaded" };
      const status = await client.request("thread/read", { threadId: input.providerSessionId, includeTurns: false })
        .then((result) => parseThreadStatus(asRecord(asRecord(result)?.thread)?.status))
        .catch(() => undefined);
      return status ? holderState(status, true) : { held: true, status: "unknown" };
    });
  }

  async deliver(input: ExternalProviderSessionDeliverInput): Promise<ExternalProviderSessionDeliveryResult> {
    const before = await this.daemonHolderStatus({ providerSessionId: input.providerSessionId, signal: input.signal });
    if (!before.held) {
      throw new ExternalProviderSessionNotHeldError(
        `Codex thread ${input.providerSessionId} is not loaded by the local Codex app-server daemon.`,
      );
    }
    const oversized = codexQueueMessageLimitReason(input.message);
    if (oversized) return { outcome: "unsupported", reason: oversized };
    const result = await this.queue(input);
    const observed = await this.daemonHolderStatus({ providerSessionId: input.providerSessionId, signal: input.signal })
      .catch(() => undefined);
    return { ...result, ...(observed ? { observed } : {}) };
  }

  private async queue(input: ExternalProviderSessionDeliverInput): Promise<ExternalProviderSessionDeliveryResult> {
    try {
      await this.runner({
        command: this.command(),
        args: codexQueueArgs(input.providerSessionId, input.message),
        env: codexCommandEnvironment(this.env),
        signal: input.signal,
        label: "Codex",
      });
      return { outcome: "delivered" };
    } catch (error) {
      if (input.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      return codexQueueFailure(error);
    }
  }

  private async inspectWriterLocks(
    threadIds: string[],
    signal: AbortSignal | undefined,
  ): Promise<Map<string, CodexWriterLockObservation>> {
    if (!threadIds.length) return new Map();
    const gap = await this.writerLockVersionGap(signal);
    if (gap) return new Map(threadIds.map((id) => [id, { state: "unknown", reason: gap }]));
    return inspectCodexWriterLocks(this.env, threadIds, this.writerLocks);
  }

  private async writerLockVersionGap(signal: AbortSignal | undefined): Promise<string | undefined> {
    try {
      const { stdout } = await this.runner({
        command: this.command(),
        args: ["--version"],
        env: codexCommandEnvironment(this.env),
        signal,
        label: "Codex",
      });
      return codexWriterLockVersionGap(stdout);
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      return `the Codex CLI version could not be read: ${errorMessage(error)}`;
    }
  }

  private async appServer<T>(signal: AbortSignal | undefined, use: (client: CodexAppServerClient) => Promise<T>) {
    try {
      return await this.connect({ command: this.command(), env: codexCommandEnvironment(this.env), signal }, use);
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      throw new ExternalProviderSessionHolderUnknownError(
        `Codex thread state could not be read from the local Codex app-server daemon: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  private command(): string {
    return this.env.CODEX_COMMAND?.trim() || "codex";
  }
}

export function codexQueueArgs(threadId: string, message: string): string[] {
  return ["queue", `--thread=${threadId}`, `--message=${message}`];
}

export function codexQueueMessageLimitReason(
  message: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const argument = `--message=${message}`;
  if (platform === "win32") {
    return argument.length > CODEX_QUEUE_WINDOWS_ARGUMENT_MAX_CHARS
      ? `The message exceeds the ${CODEX_QUEUE_WINDOWS_ARGUMENT_MAX_CHARS}-character command-line limit ` +
          "for codex queue on Windows."
      : undefined;
  }
  return Buffer.byteLength(argument, "utf8") > CODEX_QUEUE_ARGUMENT_MAX_BYTES
    ? `The message exceeds the ${CODEX_QUEUE_ARGUMENT_MAX_BYTES}-byte command-line argument limit for codex queue.`
    : undefined;
}

export const CODEX_QUEUE_ARGUMENT_MAX_BYTES = 131_000;
export const CODEX_QUEUE_WINDOWS_ARGUMENT_MAX_CHARS = 30_000;

export function codexQueueFailure(error: unknown): ExternalProviderSessionDeliveryResult {
  const message = errorMessage(error);
  const exited = /^Codex command exited with code (\d+)\n?([\s\S]*)$/.exec(message);
  if (!exited) return { outcome: "unsupported", reason: `codex queue could not run: ${message}` };
  const exitCode = Number(exited[1]);
  const output = providerReason(exited[2] ?? "");
  if (exitCode === 2 && /^error:/m.test(exited[2] ?? "")) {
    return { outcome: "unsupported", reason: output || "The installed Codex CLI does not accept codex queue." };
  }
  return { outcome: "refused", reason: output || `codex queue exited with code ${exitCode}.` };
}

function providerReason(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^WARNING:/.test(line))
    .join("\n")
    .replace(/^Error:\s*/, "")
    .slice(0, 2000);
}

async function loadedThreadIds(client: CodexAppServerClient): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < CODEX_THREAD_LIST_MAX_PAGES; page++) {
    const result = asRecord(await client.request("thread/loaded/list", cursor ? { cursor } : {}));
    if (!result || !Array.isArray(result.data)) {
      throw new Error("thread/loaded/list returned no thread id list.");
    }
    for (const id of result.data) if (typeof id === "string") ids.add(id);
    cursor = directString(result.nextCursor);
    if (!cursor) return ids;
  }
  throw new Error("thread/loaded/list did not finish within the page limit.");
}

async function listThreads(client: CodexAppServerClient): Promise<CodexThreadSummary[]> {
  const threads: CodexThreadSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < CODEX_THREAD_LIST_MAX_PAGES; page++) {
    const result = asRecord(await client.request("thread/list", {
      limit: CODEX_THREAD_LIST_PAGE_SIZE,
      useStateDbOnly: true,
      sourceKinds: [...CODEX_DISCOVERED_SOURCE_KINDS],
      ...(cursor ? { cursor } : {}),
    }));
    if (!result || !Array.isArray(result.data)) throw new Error("thread/list returned no thread list.");
    threads.push(...result.data.flatMap(parseThreadSummary));
    cursor = directString(result.nextCursor);
    if (!cursor) break;
  }
  return threads;
}

export function parseThreadSummary(value: unknown): CodexThreadSummary[] {
  const record = asRecord(value);
  const id = directString(record?.id);
  const cwd = directString(record?.cwd);
  const status = parseThreadStatus(record?.status);
  if (!record || !id || !cwd || !status || record.ephemeral === true) return [];
  const name = directString(record.name);
  const createdAt = typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
    ? new Date(record.createdAt * 1000).toISOString()
    : undefined;
  return [{ id, cwd, status, ...(name ? { name } : {}), ...(createdAt ? { createdAt } : {}) }];
}

function parseThreadStatus(value: unknown): CodexThreadStatus | undefined {
  const record = asRecord(value);
  const type = directString(record?.type);
  if (!record || !type) return undefined;
  const activeFlags = Array.isArray(record.activeFlags)
    ? record.activeFlags.filter((flag): flag is string => typeof flag === "string")
    : [];
  return { type, activeFlags };
}

export function writerLockHolderState(lock: CodexWriterLockObservation): ExternalProviderSessionHolderState {
  if (lock.state === "held") return { held: true, status: "unknown", providerStatus: "writerLocked" };
  if (lock.state === "free") return { held: false, status: "idle", providerStatus: "notLoaded" };
  return { held: false, status: "unknown", providerStatus: "notLoaded" };
}

export function holderState(status: CodexThreadStatus, loaded: boolean): ExternalProviderSessionHolderState {
  if (status.type === "notLoaded" && !loaded) return { held: false, status: "unknown", providerStatus: "notLoaded" };
  if (status.type === "idle") return { held: true, status: "idle" };
  if (status.type === "active") {
    return {
      held: true,
      status: "busy",
      ...(status.activeFlags.length ? { providerStatus: `active:${status.activeFlags.join(",")}` } : {}),
    };
  }
  return { held: true, status: "unknown", providerStatus: status.type };
}

async function workspaceRoots(workspaceRoot: string): Promise<string[]> {
  const resolved = resolve(workspaceRoot);
  try {
    const canonical = await realpath(resolved);
    return canonical === resolved ? [resolved] : [resolved, canonical];
  } catch {
    return [resolved];
  }
}

function pathInside(path: string, root: string): boolean {
  const relation = relative(root, path);
  return relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}
