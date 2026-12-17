import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  ExternalProviderSessionHolderUnknownError,
  ExternalProviderSessionNotHeldError,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionDeliverInput,
  type ExternalProviderSessionDeliveryResult,
  type ExternalProviderSessionDiscoverInput,
  type ExternalProviderSessionHolderInput,
  type ExternalProviderSessionHolderState,
  type ExternalProviderSessionObservation,
  type ExternalProviderSessionRecord,
  type ExternalProviderSessionRecordEntry,
  type ExternalProviderSessionRecordInput,
  type ExternalProviderSessionStatus,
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
  name?: string;
  status?: string;
  startedAt?: string;
}

export class ClaudeExternalProviderSessions implements ExternalProviderSessionCapability {
  constructor(
    private readonly runner: ExternalCommandRunner = runExternalCommand,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly delivery: ClaudeInboxDeliveryOptions = {},
  ) {}

  async discover(input: ExternalProviderSessionDiscoverInput): Promise<ExternalProviderSessionObservation[]> {
    const active = await this.activeSessions(input.signal);
    const held = new Set(active.map((session) => session.sessionId));
    const observations: ExternalProviderSessionObservation[] = active.map((session) => ({
      providerSessionId: session.sessionId,
      cwd: session.cwd,
      ...holderState(session),
      ...(session.name ? { name: session.name } : {}),
      ...(session.startedAt ? { startedAt: session.startedAt } : {}),
    }));
    const roots = await workspaceRoots(input.workspaceRoot);
    for (const session of await storedSessions()) {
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
    return observations;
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
    if (!CLAUDE_SESSION_ID_PATTERN.test(input.providerSessionId)) return undefined;
    const { getSessionInfo, getSessionMessages } = await import("@anthropic-ai/claude-agent-sdk");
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
    const status = directString(record.status);
    const startedAt = timestamp(record.startedAt);
    return [{
      sessionId,
      cwd,
      ...(typeof record.pid === "number" ? { pid: record.pid } : {}),
      ...(kind ? { kind } : {}),
      ...(name ? { name } : {}),
      ...(status ? { status } : {}),
      ...(startedAt ? { startedAt } : {}),
    }];
  });
}

async function storedSessions(): Promise<SDKSessionInfo[]> {
  const { listSessions } = await import("@anthropic-ai/claude-agent-sdk");
  return listSessions();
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
