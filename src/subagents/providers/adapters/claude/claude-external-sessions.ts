import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ExternalProviderSessionHolderUnknownError,
  ExternalProviderSessionNotHeldError,
  ExternalProviderSessionUnsupportedError,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionDeliverInput,
  type ExternalProviderSessionDeliveryResult,
  type ExternalProviderSessionDiscoverInput,
  type ExternalProviderSessionDiscovery,
  type ExternalProviderSessionHolderInput,
  type ExternalProviderSessionHolderState,
  type ExternalProviderSessionObservation,
  type ExternalProviderSessionRecord,
  type ExternalProviderSessionRecordEntry,
  type ExternalProviderSessionRecordInput,
  type ExternalProviderSessionStatus,
  type ExternalProviderSessionStopInput,
  type ExternalProviderSessionStopResult,
} from "../../external/external-sessions.js";
import {
  runExternalCommand,
  type ExternalCommandRunner,
} from "../../runtime/external-command.js";
import { asRecord, directString, errorMessage } from "../../shared.js";
import { deliverToClaudeInbox, type ClaudeInboxDeliveryOptions } from "./claude-inbox-delivery.js";
import { claudeCommandEnvironment, normalizeClaudeStreamRecord } from "./claude.js";

export interface ClaudeActiveSession {
  sessionId: string;
  cwd: string;
  pid?: number;
  kind?: string;
  backgroundId?: string;
  name?: string;
  status?: string;
  startedAt?: string;
}

export type ClaudeAgentSdk = Pick<
  typeof import("@anthropic-ai/claude-agent-sdk"),
  "listSessions" | "getSessionInfo" | "getSessionMessages"
>;

export type ClaudeAgentSdkLoader = () => Promise<ClaudeAgentSdk | undefined>;

export const CLAUDE_AGENT_SDK_MISSING_REASON =
  "the optional package @anthropic-ai/claude-agent-sdk is not installed. ForgeRelay reads Claude session "
  + "records and lists Claude sessions that no running Claude Code process holds through that package; install "
  + "@anthropic-ai/claude-agent-sdk where ForgeRelay can resolve it and restart ForgeRelay.";

export class ClaudeExternalProviderSessions implements ExternalProviderSessionCapability {
  constructor(
    private readonly runner: ExternalCommandRunner = runExternalCommand,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly delivery: ClaudeInboxDeliveryOptions = {},
    private readonly loadSdk: ClaudeAgentSdkLoader = loadClaudeAgentSdk,
  ) {}

  async discover(input: ExternalProviderSessionDiscoverInput): Promise<ExternalProviderSessionDiscovery> {
    const active = await this.activeSessions(input.signal);
    const held = new Set(active.map((session) => session.sessionId));
    const observations: ExternalProviderSessionObservation[] = active.map((session) => ({
      providerSessionId: session.sessionId,
      cwd: session.cwd,
      ...holderState(session),
      ...(session.name ? { name: session.name } : {}),
      ...(session.startedAt ? { startedAt: session.startedAt } : {}),
    }));
    const sdk = await this.loadSdk();
    if (!sdk) {
      return {
        sessions: observations,
        incomplete: {
          reason: "Claude sessions not held by a running Claude Code process cannot be listed: "
            + CLAUDE_AGENT_SDK_MISSING_REASON,
        },
      };
    }
    const roots = await workspaceRoots(input.workspaceRoot);
    for (const session of await sdk.listSessions()) {
      if (held.has(session.sessionId) || !CLAUDE_SESSION_ID_PATTERN.test(session.sessionId)) continue;
      if (!session.cwd || !roots.some((root) => pathInside(resolve(session.cwd!), root))) continue;
      const startedAt = timestamp(session.createdAt);
      observations.push({
        providerSessionId: session.sessionId,
        cwd: session.cwd,
        held: false,
        status: "idle",
        ...(session.customTitle ? { name: session.customTitle } : {}),
        ...(startedAt ? { startedAt } : {}),
      });
    }
    return { sessions: observations };
  }

  async holderStatus(input: ExternalProviderSessionHolderInput): Promise<ExternalProviderSessionHolderState> {
    const active = await this.activeSessions(input.signal);
    const session = active.find((entry) => entry.sessionId === input.providerSessionId);
    return session ? holderState(session) : { held: false, status: "idle" };
  }

  async deliver(input: ExternalProviderSessionDeliverInput): Promise<ExternalProviderSessionDeliveryResult> {
    const active = await this.activeSessions(input.signal);
    const session = active.find((entry) => entry.sessionId === input.providerSessionId);
    if (!session) {
      throw new ExternalProviderSessionNotHeldError(
        `Claude session ${input.providerSessionId} is not held by a running Claude Code process.`,
      );
    }
    const result = await deliverToClaudeInbox({
      configDir: claudeConfigDir(this.env),
      pid: session.pid,
      sessionId: session.sessionId,
      message: input.message,
      options: this.delivery,
    });
    const observed = await this.holderStatus({ providerSessionId: input.providerSessionId, signal: input.signal })
      .catch(() => undefined);
    return { ...result, ...(observed ? { observed } : {}) };
  }

  async readRecord(input: ExternalProviderSessionRecordInput): Promise<ExternalProviderSessionRecord | undefined> {
    const sdk = await this.loadSdk();
    if (!sdk) {
      throw new ExternalProviderSessionUnsupportedError(
        `Claude session records cannot be read: ${CLAUDE_AGENT_SDK_MISSING_REASON}`,
      );
    }
    if (!CLAUDE_SESSION_ID_PATTERN.test(input.providerSessionId)) return undefined;
    const { getSessionInfo, getSessionMessages } = sdk;
    const info = await getSessionInfo(input.providerSessionId);
    if (!info?.cwd) return undefined;
    const messages = await getSessionMessages(input.providerSessionId);
    const entries = messages.flatMap((message): ExternalProviderSessionRecordEntry[] => {
      const record = asRecord(message);
      if (!record) return [];
      const at = directString(record.timestamp);
      return normalizeClaudeStreamRecord(record).map((event) => (at ? { ...event, at } : event));
    });
    const createdAt = timestamp(info.createdAt);
    const updatedAt = timestamp(info.lastModified);
    const title = info.customTitle || info.summary;
    return {
      providerSessionId: info.sessionId,
      cwd: info.cwd,
      ...(title ? { title } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      totalEntries: entries.length,
      entries: entries.slice(Math.max(0, entries.length - Math.max(0, Math.trunc(input.maxEntries)))),
    };
  }

  async stop(input: ExternalProviderSessionStopInput): Promise<ExternalProviderSessionStopResult> {
    const active = await this.activeSessions(input.signal);
    const session = active.find((entry) => entry.sessionId === input.providerSessionId);
    if (!session) {
      throw new ExternalProviderSessionNotHeldError(
        `Claude session ${input.providerSessionId} is not held by a running Claude Code process.`,
      );
    }
    if (session.kind !== CLAUDE_BACKGROUND_KIND) {
      return {
        outcome: "unsupported",
        reason: `Claude Code exposes a public stop only for background sessions; this session's kind is `
          + `${session.kind ? `"${session.kind}"` : "not reported"}.`,
      };
    }
    if (!session.backgroundId || !CLAUDE_BACKGROUND_ID_PATTERN.test(session.backgroundId)) {
      return {
        outcome: "unsupported",
        reason: "Claude Code did not report a usable background session ID for claude stop.",
      };
    }
    await this.runner({
      command: this.env.CLAUDE_COMMAND?.trim() || "claude",
      args: ["stop", session.backgroundId],
      env: claudeCommandEnvironment(this.env),
      signal: input.signal,
      label: "Claude",
    });
    const observed = await this.holderStatus({ providerSessionId: input.providerSessionId, signal: input.signal })
      .catch(() => undefined);
    return { outcome: "stopped", ...(observed ? { observed } : {}) };
  }

  private async activeSessions(signal?: AbortSignal): Promise<ClaudeActiveSession[]> {
    let stdout: string;
    try {
      const result = await this.runner({
        command: this.env.CLAUDE_COMMAND?.trim() || "claude",
        args: ["agents", "--json"],
        env: claudeCommandEnvironment(this.env),
        signal,
        label: "Claude",
      });
      stdout = result.stdout;
    } catch (error) {
      throw new ExternalProviderSessionHolderUnknownError(
        `Claude active sessions could not be listed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    return parseClaudeAgentsJson(stdout);
  }

}

const CLAUDE_BACKGROUND_KIND = "background";

const CLAUDE_BACKGROUND_ID_PATTERN = /^[0-9A-Za-z][0-9A-Za-z_-]{0,127}$/;

const CLAUDE_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseClaudeAgentsJson(output: string): ClaudeActiveSession[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch (error) {
    throw new ExternalProviderSessionHolderUnknownError(
      `Claude active sessions output is not JSON: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  if (!Array.isArray(parsed)) {
    throw new ExternalProviderSessionHolderUnknownError("Claude active sessions output is not a JSON array.");
  }
  return parsed.flatMap((value): ClaudeActiveSession[] => {
    const record = asRecord(value);
    const sessionId = directString(record?.sessionId);
    const cwd = directString(record?.cwd);
    if (!record || !sessionId || !cwd) return [];
    const name = directString(record.name);
    const kind = directString(record.kind);
    const backgroundId = directString(record.id);
    const status = directString(record.status);
    const startedAt = timestamp(record.startedAt);
    return [{
      sessionId,
      cwd,
      ...(typeof record.pid === "number" ? { pid: record.pid } : {}),
      ...(kind ? { kind } : {}),
      ...(backgroundId ? { backgroundId } : {}),
      ...(name ? { name } : {}),
      ...(status ? { status } : {}),
      ...(startedAt ? { startedAt } : {}),
    }];
  });
}

export async function loadClaudeAgentSdk(): Promise<ClaudeAgentSdk | undefined> {
  try {
    return await import("@anthropic-ai/claude-agent-sdk");
  } catch (error) {
    if (isClaudeAgentSdkMissing(error)) return undefined;
    throw error;
  }
}

export function isClaudeAgentSdkMissing(error: unknown): boolean {
  const record = asRecord(error);
  const code = directString(record?.code);
  const message = directString(record?.message);
  return (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND")
    && !!message?.includes("'@anthropic-ai/claude-agent-sdk'");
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

function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".claude");
}

function holderState(session: ClaudeActiveSession): ExternalProviderSessionHolderState {
  return {
    held: true,
    status: normalizedStatus(session.status),
    ...(session.status ? { providerStatus: session.status } : {}),
  };
}

function normalizedStatus(status: string | undefined): ExternalProviderSessionStatus {
  if (status === "busy" || status === "idle") return status;
  return "unknown";
}

function timestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return directString(value);
}
