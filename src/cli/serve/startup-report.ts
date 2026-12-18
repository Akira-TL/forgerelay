import type { ServerConfig } from "../../runtime/config/config.js";
import { formatRuntimePrivilege } from "../../runtime/security/runtime-privilege.js";
import { formatCommandShellRuntime } from "../../runtime/shell/command-shell-runtime.js";
import type { SubagentProviderAvailability } from "../../subagents/providers/availability.js";
import { commandShellCompatibilityWarning } from "../shell/setup.js";
import type { OptionalSdkStatus, StartupNotice, StartupReport } from "./startup-output.js";

export interface StartupRuntimeState {
  version: string;
  subagentProviders: readonly SubagentProviderAvailability[];
  diagnosticsPath?: string;
  claudeAgentSdk?: OptionalSdkStatus;
  notices?: readonly StartupNotice[];
}

export function buildStartupReport(config: ServerConfig, runtime: StartupRuntimeState): StartupReport {
  return {
    version: runtime.version,
    host: config.host,
    port: config.port,
    publicBaseUrl: config.publicBaseUrl,
    publicBaseUrls: config.publicBaseUrls,
    allowedRoots: config.allowedRoots,
    allowedHosts: config.allowedHosts,
    ...(config.runtimePrivilege ? { runtimePrivilege: formatRuntimePrivilege(config.runtimePrivilege) } : {}),
    commandShell: formatCommandShellRuntime(config.commandShellRuntime),
    logging: config.logging,
    stateDir: config.stateDir,
    ...(runtime.diagnosticsPath ? { diagnosticsPath: runtime.diagnosticsPath } : {}),
    ...(config.subagents ? { subagentProviders: runtime.subagentProviders } : {}),
    externalProviderSessions: config.externalProviderSessions,
    ...(runtime.claudeAgentSdk ? { claudeAgentSdk: runtime.claudeAgentSdk } : {}),
    notices: [...configurationWarnings(config), ...(runtime.notices ?? [])],
  };
}

function configurationWarnings(config: ServerConfig): StartupNotice[] {
  const notices: StartupNotice[] = [];
  if (config.allowedHosts.includes("*")) {
    notices.push({
      level: "warning",
      text: "Host header allowlist is disabled because FORGERELAY_ALLOWED_HOSTS=*",
    });
  }
  const shellWarning = commandShellCompatibilityWarning(config.commandShellRuntime.family);
  if (shellWarning) notices.push({ level: "warning", text: shellWarning });
  return notices;
}
