import { existsSync } from "node:fs";
import {
  databasePath,
  inspectPendingMigrations,
  type StateDatabasePreparation,
} from "../../runtime/state/db/client.js";
import {
  loadClaudeAgentSdk,
  type ClaudeAgentSdkLoader,
} from "../../subagents/providers/adapters/claude/claude-external-sessions.js";
import type { ExternalProviderSessionsConfig } from "../../subagents/providers/external/external-sessions.js";
import { readRunVersionRecord, type RunVersionRecordRead } from "./run-version-record.js";
import type { OptionalSdkStatus, StartupNotice } from "./startup-output.js";
import { classifyVersionTransition, migrationNotice, versionTransitionNotices } from "./upgrade-notes.js";

export interface ExternalSessionFeatureConfig {
  subagents: boolean;
  externalProviderSessions: ExternalProviderSessionsConfig;
}

export interface ServeStartupInspection {
  record: RunVersionRecordRead;
  notices: StartupNotice[];
  claudeAgentSdk?: OptionalSdkStatus;
}

export async function inspectClaudeAgentSdk(
  config: ExternalSessionFeatureConfig,
  load: ClaudeAgentSdkLoader = loadClaudeAgentSdk,
): Promise<OptionalSdkStatus | undefined> {
  const access = config.externalProviderSessions.claude ?? "off";
  if (access === "off") return undefined;
  if (!config.subagents) return { state: "not-checked", reason: "subagents are disabled" };
  try {
    return await load() ? { state: "installed" } : { state: "missing" };
  } catch (error) {
    return { state: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

export function claudeAgentSdkNotice(
  config: ExternalSessionFeatureConfig,
  status: OptionalSdkStatus | undefined,
): StartupNotice | undefined {
  if (!status || (status.state !== "missing" && status.state !== "error")) return undefined;
  const access = config.externalProviderSessions.claude ?? "off";
  const problem = status.state === "missing"
    ? "the optional package @anthropic-ai/claude-agent-sdk cannot be resolved"
    : `the optional package @anthropic-ai/claude-agent-sdk failed to load (${status.message})`;
  return {
    level: "warning",
    text: `externalProviderSessions.claude is "${access}", but ${problem}. Until it loads, ForgeRelay cannot read `
      + "Claude session records, list Claude sessions that no running process holds, or bind them. Install it "
      + "into the same node_modules as ForgeRelay (global install: npm install -g @anthropic-ai/claude-agent-sdk) "
      + "and restart ForgeRelay.",
  };
}

export async function inspectServeStartup(
  stateDir: string,
  version: string,
  database: StateDatabasePreparation,
  config: ExternalSessionFeatureConfig,
  loadSdk?: ClaudeAgentSdkLoader,
): Promise<ServeStartupInspection> {
  const record = readRunVersionRecord(stateDir);
  const transition = classifyVersionTransition(record, database.existedBefore, version);
  const claudeAgentSdk = await inspectClaudeAgentSdk(config, loadSdk);
  const notices = [
    claudeAgentSdkNotice(config, claudeAgentSdk),
    ...versionTransitionNotices(transition, version),
    database.existedBefore ? migrationNotice(database.executedMigrations, "executed") : undefined,
  ].filter((notice): notice is StartupNotice => notice !== undefined);
  return { record, notices, ...(claudeAgentSdk ? { claudeAgentSdk } : {}) };
}

export async function inspectInitNotices(
  stateDir: string,
  version: string,
  config: ExternalSessionFeatureConfig,
  loadSdk?: ClaudeAgentSdkLoader,
): Promise<StartupNotice[]> {
  const stateExisted = existsSync(databasePath(stateDir));
  const transition = classifyVersionTransition(readRunVersionRecord(stateDir), stateExisted, version);
  const pending = stateExisted ? inspectPendingMigrations(stateDir) ?? [] : [];
  return [
    claudeAgentSdkNotice(config, await inspectClaudeAgentSdk(config, loadSdk)),
    ...versionTransitionNotices(transition, version),
    migrationNotice(pending, "pending"),
  ].filter((notice): notice is StartupNotice => notice !== undefined);
}
