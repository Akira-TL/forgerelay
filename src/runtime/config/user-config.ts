import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  rename as renameAsync,
  rm as rmAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { withFileLock } from "../state/lock/file-lock.js";
import { expandHomePath } from "../../mcp/filesystem/roots.js";
import type { LanguageServerConfigInput } from "../../lsp/language-server-config.js";
import type { CommandShellPreference } from "../shell/command-shell-runtime.js";
import type { ExternalMcpServersConfig } from "./external-mcp-config.js";
import type { HookConfigInput } from "../../mcp/hooks/hooks.js";
import type { ExternalProviderSessionsConfig } from "../../subagents/providers/external/external-sessions.js";
import { parseConfigSource } from "./definition/definition.js";
import { generalConfigDefinition } from "./definition/general-config.js";

export interface ForgeRelayRetentionConfig {
  historyDays?: number;
  orphanedAdministrativeState?: boolean;
}

export interface ForgeRelayUserConfig {
  $schema?: string;
  host?: string;
  port?: number;
  allowedRoots?: string[];
  publicBaseUrl?: string | string[] | null;
  allowedHosts?: string[];
  trustedProxies?: string[];
  stateDir?: string;
  worktreeRoot?: string;
  artifactsEnabled?: boolean;
  artifactMaxFileBytes?: number;
  mediaMaxBytes?: number;
  taskReminderInterval?: number;
  retention?: ForgeRelayRetentionConfig;
  activityPanelExpanded?: boolean;
  workflowInstructions?: string | false;
  appendInstructions?: string;
  agentDir?: string;
  systemInstructionsPath?: string;
  instructionNames?: string[];
  skillPaths?: string[];
  commandShell?: CommandShellPreference;
  shellInstructions?: boolean;
  subagents?: boolean;
  externalProviderSessions?: ExternalProviderSessionsConfig;
  languageServers?: LanguageServerConfigInput;
  allowAgentLanguageServerInstall?: boolean;
  mcpServers?: ExternalMcpServersConfig;
  hooks?: HookConfigInput;
}

export interface ForgeRelayRemoteRecord {
  instanceId: string;
  target: string;
  sshRoute?: string[];
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  scope?: string;
}

export interface ForgeRelayAuthConfig {
  ownerToken?: string;
  instanceId?: string;
  remotes?: Record<string, ForgeRelayRemoteRecord>;
}

export interface ForgeRelayFiles {
  dir: string;
  configPath: string;
  authPath: string;
  hooksPath: string;
  configExists: boolean;
  authExists: boolean;
  hooksExists: boolean;
  config: ForgeRelayUserConfig;
  auth: ForgeRelayAuthConfig;
  hooks: HookConfigInput;
}

export function forgerelayConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.FORGERELAY_CONFIG_DIR;
  if (explicit) return resolve(expandHomePath(explicit));
  return resolve(join(homedir(), ".forgerelay"));
}

export function forgerelayConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(forgerelayConfigDir(env), "config.json");
}

export function forgerelayAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(forgerelayConfigDir(env), "auth.json");
}

export function forgerelayHooksPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(forgerelayConfigDir(env), "hooks.json");
}

export function forgerelayHooksDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(forgerelayConfigDir(env), "hooks");
}

export function loadForgeRelayFiles(
  env: NodeJS.ProcessEnv = process.env,
  options: { readLegacyHooks?: boolean } = {},
): ForgeRelayFiles {
  const dir = forgerelayConfigDir(env);
  const configPath = join(dir, "config.json");
  const authPath = join(dir, "auth.json");
  const hooksPath = join(dir, "hooks.json");
  const configExists = existsSync(configPath);
  const authExists = existsSync(authPath);
  const hooksExists = existsSync(hooksPath);

  return {
    dir,
    configPath,
    authPath,
    hooksPath,
    configExists,
    authExists,
    hooksExists,
    config: configExists ? readJsonFile<ForgeRelayUserConfig>(configPath) : {},
    auth: authExists ? readJsonFile<ForgeRelayAuthConfig>(authPath) : {},
    hooks: options.readLegacyHooks && hooksExists ? readJsonFile<HookConfigInput>(hooksPath) : {},
  };
}

export function writeForgeRelayConfig(
  config: ForgeRelayUserConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = forgerelayConfigPath(env);
  const validated = parseConfigSource(
    generalConfigDefinition,
    "user",
    config,
  ) as ForgeRelayUserConfig;
  mkdirSync(forgerelayConfigDir(env), { recursive: true });
  writeConfigJsonFile(filePath, validated, 0o600);
  return filePath;
}

export async function writeForgeRelayAuth(
  auth: ForgeRelayAuthConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const filePath = forgerelayAuthPath(env);
  mkdirSync(forgerelayConfigDir(env), { recursive: true });
  return withFileLock(`${filePath}.lock`, async () => {
    await writeAuthJsonFile(filePath, auth, 0o600);
    return filePath;
  });
}

export function generateOwnerToken(): string {
  return randomBytes(32).toString("base64url");
}

export function generateInstanceId(): string {
  return `forge-${randomUUID()}`;
}

export async function ensureForgeRelayInstanceId(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const existing = loadForgeRelayFiles(env).auth.instanceId?.trim();
  if (existing) return existing;

  let resolved = "";
  await updateForgeRelayAuth((auth) => {
    const current = auth.instanceId?.trim();
    if (current) {
      resolved = current;
      return auth;
    }
    resolved = generateInstanceId();
    return { ...auth, instanceId: resolved };
  }, env);
  return resolved;
}

function normalizeRemoteAlias(alias: string): string {
  const normalized = alias.trim();
  if (!normalized || /\s/.test(normalized)) {
    throw new Error("Remote alias must be a non-empty name without whitespace.");
  }
  return normalized;
}

export async function writeForgeRelayRemote(
  alias: string,
  remote: ForgeRelayRemoteRecord,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const normalizedAlias = normalizeRemoteAlias(alias);
  return updateForgeRelayAuth((auth) => {
    const remotes = { ...(auth.remotes ?? {}) };
    const existing = remotes[normalizedAlias];
    if (existing && existing.instanceId !== remote.instanceId) {
      throw new Error(`Remote alias ${normalizedAlias} already belongs to another ForgeRelay instance.`);
    }
    const duplicate = Object.entries(remotes).find(
      ([name, record]) => name !== normalizedAlias && record.instanceId === remote.instanceId,
    );
    if (duplicate) {
      throw new Error(`ForgeRelay instance is already registered as ${duplicate[0]}; rename that remote instead.`);
    }
    remotes[normalizedAlias] = remote;
    return { ...auth, remotes };
  }, env);
}


export async function renameForgeRelayRemote(
  fromAlias: string,
  toAlias: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const from = normalizeRemoteAlias(fromAlias);
  const to = normalizeRemoteAlias(toAlias);
  return updateForgeRelayAuth((auth) => {
    const remotes = { ...(auth.remotes ?? {}) };
    const remote = remotes[from];
    if (!remote) throw new Error(`Unknown remote alias: ${from}`);
    if (from !== to && remotes[to]) throw new Error(`Remote alias already exists: ${to}`);
    delete remotes[from];
    remotes[to] = remote;
    return { ...auth, remotes };
  }, env);
}

export async function removeForgeRelayRemote(
  alias: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const normalizedAlias = normalizeRemoteAlias(alias);
  return updateForgeRelayAuth((auth) => {
    const remotes = { ...(auth.remotes ?? {}) };
    if (!remotes[normalizedAlias]) throw new Error(`Unknown remote alias: ${normalizedAlias}`);
    delete remotes[normalizedAlias];
    return { ...auth, remotes };
  }, env);
}

export function resolveSubagentsFlag(
  config: Pick<ForgeRelayUserConfig, "subagents">,
  env: NodeJS.ProcessEnv = process.env,
): boolean | undefined {
  const value = env.FORGERELAY_SUBAGENTS;
  if (value === undefined) return config.subagents;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function readJsonFile<T>(filePath: string): T {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read ${filePath}: ${reason}`);
  }
}

async function updateForgeRelayAuth(
  update: (auth: ForgeRelayAuthConfig) => ForgeRelayAuthConfig,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const filePath = forgerelayAuthPath(env);
  mkdirSync(forgerelayConfigDir(env), { recursive: true });
  return withFileLock(`${filePath}.lock`, async () => {
    const auth = existsSync(filePath) ? readJsonFile<ForgeRelayAuthConfig>(filePath) : {};
    await writeAuthJsonFile(filePath, update(auth), 0o600);
    return filePath;
  });
}

async function writeAuthJsonFile(filePath: string, value: unknown, mode: number): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFileAsync(tempPath, JSON.stringify(value, null, 2) + "\n", { mode });
    await replaceAuthFile(tempPath, filePath);
  } finally {
    await rmAsync(tempPath, { force: true });
  }
}

async function replaceAuthFile(tempPath: string, filePath: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 40 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await renameAsync(tempPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = process.platform === "win32"
        && ["EACCES", "EBUSY", "EEXIST", "EPERM"].includes(code ?? "");
      if (!retryable || attempt === maxAttempts) throw error;
      await delay(25);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function writeConfigJsonFile(filePath: string, value: unknown, mode: number): void {
  writeConfigTextFile(filePath, JSON.stringify(value, null, 2) + "\n", mode);
}

export function writeConfigTextFile(filePath: string, value: string, mode: number): void {
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tempPath, value, { mode });
    renameSync(tempPath, filePath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}
