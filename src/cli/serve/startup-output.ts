import { publicEndpointUrl } from "../../mcp/oauth/public-url.js";
import {
  formatSubagentProviderAvailabilitySummary,
  type SubagentProviderAvailability,
} from "../../subagents/providers/availability.js";

export interface StartupReport {
  host: string;
  port: number;
  publicBaseUrl: string;
  allowedRoots: readonly string[];
  allowedHosts: readonly string[];
  commandShell?: string;
  runtimePrivilege?: string;
  logging: { level: string; format: string };
  diagnosticsPath?: string;
  subagentProviders?: readonly SubagentProviderAvailability[];
}

export interface StartupLine {
  stream: "stdout" | "stderr";
  text: string;
}

export function startupReadyLine(report: Pick<StartupReport, "host" | "port" | "publicBaseUrl">): string {
  const path = publicEndpointUrl(report.publicBaseUrl, "mcp").pathname;
  return `forgerelay listening on http://${report.host}:${report.port}${path}`;
}

export function renderStartupLines(report: StartupReport): StartupLine[] {
  const out = (text: string): StartupLine => ({ stream: "stdout", text });
  return [
    out(startupReadyLine(report)),
    out(`client-facing base url: ${report.publicBaseUrl}`),
    out(`allowed roots: ${report.allowedRoots.join(", ")}`),
    out(`allowed hosts: ${report.allowedHosts.join(", ")}`),
    ...(report.allowedHosts.includes("*")
      ? [{
          stream: "stderr" as const,
          text: "warning: Host header allowlist is disabled because FORGERELAY_ALLOWED_HOSTS=*",
        }]
      : []),
    out("auth: Owner password approval required"),
    ...(report.commandShell ? [out(`command shell: ${report.commandShell}`)] : []),
    ...(report.runtimePrivilege ? [out(`runtime privilege: ${report.runtimePrivilege}`)] : []),
    out(`logging: ${report.logging.level} ${report.logging.format}`),
    ...(report.diagnosticsPath ? [out(`runtime diagnostics: ${report.diagnosticsPath}`)] : []),
    ...(report.subagentProviders
      ? [out(`subagent providers: ${formatSubagentProviderAvailabilitySummary([...report.subagentProviders])}`)]
      : []),
  ];
}

export function writeStartupLines(lines: readonly StartupLine[]): void {
  for (const line of lines) {
    if (line.stream === "stderr") console.warn(line.text);
    else console.log(line.text);
  }
}
