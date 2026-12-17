import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  ExternalProviderSessionHolderUnknownError,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionDiscoverInput,
  type ExternalProviderSessionDiscovery,
  type ExternalProviderSessionHolderInput,
  type ExternalProviderSessionHolderState,
} from "../../external/external-sessions.js";
import {
  runExternalCommand,
  type ExternalCommandRunner,
} from "../../runtime/external-command.js";
import { asRecord, directString, errorMessage } from "../../shared.js";
import { opencodeCommandEnvironment } from "./opencode.js";

export const OPENCODE_SESSION_LIST_MAX_COUNT = 1000;

export interface OpenCodeStoredSession {
  id: string;
  directory: string;
}

export class OpenCodeExternalProviderSessions implements ExternalProviderSessionCapability {
  constructor(
    private readonly runner: ExternalCommandRunner = runExternalCommand,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async discover(input: ExternalProviderSessionDiscoverInput): Promise<ExternalProviderSessionDiscovery> {
    const roots = await workspaceRoots(input.workspaceRoot);
    const sessions: OpenCodeStoredSession[] = [];
    for (const session of await this.storedSessions(input.workspaceRoot, input.signal)) {
      const directory = await canonicalPath(session.directory);
      if (roots.some((root) => pathInside(directory, root))) sessions.push(session);
    }
    if (sessions.length === 0) return { sessions: [] };
    throw holderUnknown(
      `${sessions.length} OpenCode session${sessions.length === 1 ? "" : "s"} in this Workspace`,
    );
  }

  async holderStatus(input: ExternalProviderSessionHolderInput): Promise<ExternalProviderSessionHolderState> {
    throw holderUnknown(`OpenCode session ${input.providerSessionId}`);
  }

  private async storedSessions(workspaceRoot: string, signal?: AbortSignal): Promise<OpenCodeStoredSession[]> {
    let stdout: string;
    try {
      const result = await this.runner({
        command: this.env.OPENCODE_COMMAND?.trim() || "opencode",
        args: opencodeSessionListArgs(),
        cwd: workspaceRoot,
        env: opencodeCommandEnvironment(this.env),
        signal,
        label: "OpenCode session list",
      });
      stdout = result.stdout;
    } catch (error) {
      throw new Error(`OpenCode sessions could not be listed: ${errorMessage(error)}`, { cause: error });
    }
    return parseOpenCodeSessionList(stdout);
  }
}

export function opencodeSessionListArgs(): string[] {
  return ["session", "list", "--format", "json", "--max-count", String(OPENCODE_SESSION_LIST_MAX_COUNT), "--pure"];
}

export function parseOpenCodeSessionList(output: string): OpenCodeStoredSession[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`OpenCode session list output is not JSON: ${errorMessage(error)}`, { cause: error });
  }
  if (!Array.isArray(parsed)) throw new Error("OpenCode session list output is not a JSON array.");
  return parsed.flatMap((value): OpenCodeStoredSession[] => {
    const record = asRecord(value);
    const id = directString(record?.id);
    const directory = directString(record?.directory);
    return id && directory ? [{ id, directory }] : [];
  });
}

function holderUnknown(subject: string): ExternalProviderSessionHolderUnknownError {
  return new ExternalProviderSessionHolderUnknownError(
    `${subject}: OpenCode keeps session activity only in the memory of the opencode process that opened it and `
      + "does not publish which process holds a session, so ForgeRelay cannot tell whether it is held.",
  );
}

async function workspaceRoots(workspaceRoot: string): Promise<string[]> {
  const resolved = resolve(workspaceRoot);
  const canonical = await canonicalPath(resolved);
  return canonical === resolved ? [resolved] : [resolved, canonical];
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function pathInside(path: string, root: string): boolean {
  const relation = relative(root, path);
  return relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}
