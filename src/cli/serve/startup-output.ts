import { publicEndpointUrl } from "../../mcp/oauth/public-url.js";
import type { SubagentProviderAvailability } from "../../subagents/providers/availability.js";
import type { ExternalProviderSessionsConfig } from "../../subagents/providers/external/external-sessions.js";

export type OptionalSdkStatus =
  | { state: "installed" }
  | { state: "missing" }
  | { state: "error"; message: string }
  | { state: "not-checked"; reason: string };

export type StartupNoticeLevel = "warning" | "notice";

export interface StartupNotice {
  level: StartupNoticeLevel;
  text: string;
  items?: readonly string[];
}

export interface StartupReport {
  version: string;
  host: string;
  port: number;
  publicBaseUrl: string;
  publicBaseUrls: readonly string[];
  allowedRoots: readonly string[];
  allowedHosts: readonly string[];
  runtimePrivilege?: string;
  commandShell?: string;
  logging: { level: string; format: string; requests: boolean; assets: boolean };
  stateDir?: string;
  diagnosticsPath?: string;
  subagentProviders?: readonly SubagentProviderAvailability[];
  externalProviderSessions: ExternalProviderSessionsConfig;
  claudeAgentSdk?: OptionalSdkStatus;
  notices: readonly StartupNotice[];
}

export interface StartupStyle {
  color: boolean;
  symbols: boolean;
}

export const PLAIN_STARTUP_STYLE: StartupStyle = { color: false, symbols: false };

const WRAP_WIDTH = 100;
const INDENT = "  ";
const LABEL_GAP = 2;

const ANSI = {
  bold: ["\u001b[1m", "\u001b[22m"],
  dim: ["\u001b[2m", "\u001b[22m"],
  cyan: ["\u001b[36m", "\u001b[39m"],
  green: ["\u001b[32m", "\u001b[39m"],
  yellow: ["\u001b[33m", "\u001b[39m"],
  red: ["\u001b[31m", "\u001b[39m"],
} as const;

type Tone = keyof typeof ANSI;

interface Field {
  label: string;
  lines: string[];
}

interface Section {
  title: string;
  fields: Field[];
}

export function resolveStartupStyle(
  stream: { isTTY?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): StartupStyle {
  const tty = stream.isTTY === true;
  const noColor = env.NO_COLOR !== undefined && env.NO_COLOR !== "";
  return { color: tty && !noColor, symbols: tty };
}

export function startupReadyLine(report: Pick<StartupReport, "host" | "port" | "publicBaseUrl">): string {
  const path = publicEndpointUrl(report.publicBaseUrl, "mcp").pathname;
  return `forgerelay listening on http://${report.host}:${report.port}${path}`;
}

export function renderStartupOutput(report: StartupReport, style: StartupStyle = PLAIN_STARTUP_STYLE): string[] {
  const paint = (tone: Tone, text: string) => style.color ? `${ANSI[tone][0]}${text}${ANSI[tone][1]}` : text;
  const sections = startupSections(report, style, paint);
  const labelWidth = Math.max(...sections.flatMap((section) => section.fields.map((field) => field.label.length)));
  const lines = [paint("bold", `ForgeRelay ${report.version}`), startupReadyLine(report)];
  for (const section of sections) {
    lines.push("", paint("bold", section.title));
    for (const field of section.fields) {
      const pad = " ".repeat(labelWidth + LABEL_GAP);
      field.lines.forEach((value, index) => {
        const label = index === 0 ? field.label.padEnd(labelWidth + LABEL_GAP) : pad;
        lines.push(`${INDENT}${index === 0 ? paint("dim", label) : label}${value}`.trimEnd());
      });
    }
  }
  if (report.notices.length > 0) {
    lines.push("", paint("bold", "Notices"));
    for (const notice of report.notices) lines.push(...renderNotice(notice, style, paint));
  }
  return lines;
}

export function renderNotices(
  notices: readonly StartupNotice[],
  style: StartupStyle = PLAIN_STARTUP_STYLE,
): string[] {
  const paint = (tone: Tone, text: string) => style.color ? `${ANSI[tone][0]}${text}${ANSI[tone][1]}` : text;
  return notices.flatMap((notice) => renderNotice(notice, style, paint));
}

function startupSections(
  report: StartupReport,
  style: StartupStyle,
  paint: (tone: Tone, text: string) => string,
): Section[] {
  const clientFacing = report.publicBaseUrls.length > 0 ? report.publicBaseUrls : [report.publicBaseUrl];
  const sections: Section[] = [
    {
      title: "Addresses",
      fields: [
        { label: "Local MCP", lines: [localUrl(report, "mcp")] },
        {
          label: "Client-facing MCP",
          lines: clientFacing.map((baseUrl) => publicEndpointUrl(baseUrl, "mcp").toString()),
        },
        { label: "Health check", lines: [localUrl(report, "healthz")] },
      ],
    },
    {
      title: "Access control",
      fields: [
        { label: "Allowed roots", lines: report.allowedRoots.length > 0 ? [...report.allowedRoots] : ["none"] },
        { label: "Allowed hosts", lines: wrapList(report.allowedHosts) },
        { label: "Authentication", lines: ["OAuth with Owner password approval"] },
        ...(report.runtimePrivilege ? [{ label: "Runtime privilege", lines: [report.runtimePrivilege] }] : []),
      ],
    },
    {
      title: "Runtime",
      fields: [
        ...(report.commandShell ? [{ label: "Command shell", lines: [report.commandShell] }] : []),
        {
          label: "Logging",
          lines: [
            `${report.logging.level} ${report.logging.format}; requests ${onOff(report.logging.requests)}, `
              + `assets ${onOff(report.logging.assets)}`,
          ],
        },
        ...(report.stateDir ? [{ label: "State directory", lines: [report.stateDir] }] : []),
        ...(report.diagnosticsPath ? [{ label: "Diagnostics file", lines: [report.diagnosticsPath] }] : []),
      ],
    },
    {
      title: "Features",
      fields: [
        { label: "Subagent providers", lines: subagentLines(report.subagentProviders, style, paint) },
        { label: "External sessions", lines: [externalSessionsLine(report)] },
        ...(report.claudeAgentSdk ? [{ label: "Claude Agent SDK", lines: [sdkLine(report.claudeAgentSdk)] }] : []),
      ],
    },
  ];
  return sections;
}

function subagentLines(
  providers: readonly SubagentProviderAvailability[] | undefined,
  style: StartupStyle,
  paint: (tone: Tone, text: string) => string,
): string[] {
  if (!providers) return ["disabled"];
  const available = providers.filter((provider) => provider.available).map((provider) => provider.name);
  const unavailable = providers.filter((provider) => !provider.available);
  const lines: string[] = [];
  if (available.length > 0) {
    lines.push(style.symbols ? `${paint("green", "✓")} ${available.join(", ")}` : `available: ${available.join(", ")}`);
  }
  for (const provider of unavailable) {
    const reason = provider.reason ?? "unavailable";
    lines.push(style.symbols
      ? `${paint("red", "✗")} ${provider.name}: ${reason}`
      : `unavailable: ${provider.name} (${reason})`);
  }
  return lines.length > 0 ? lines : ["enabled; no providers detected"];
}

function externalSessionsLine(report: StartupReport): string {
  const enabled = Object.entries(report.externalProviderSessions)
    .filter(([, access]) => access !== undefined && access !== "off")
    .map(([provider, access]) => `${provider} ${access}`);
  if (enabled.length === 0) return "off";
  const suffix = report.subagentProviders ? "" : " (inactive: subagents are disabled)";
  return `${enabled.join(", ")}${suffix}`;
}

function sdkLine(status: OptionalSdkStatus): string {
  switch (status.state) {
    case "installed":
      return "installed";
    case "missing":
      return "not installed";
    case "error":
      return `failed to load (${status.message})`;
    case "not-checked":
      return `not checked (${status.reason})`;
  }
}

function renderNotice(
  notice: StartupNotice,
  style: StartupStyle,
  paint: (tone: Tone, text: string) => string,
): string[] {
  const marker = style.symbols
    ? notice.level === "warning" ? paint("yellow", "⚠") : paint("cyan", "•")
    : `${notice.level}:`;
  const markerWidth = style.symbols ? 1 : notice.level.length + 1;
  const hang = " ".repeat(INDENT.length + markerWidth + 1);
  const [first = "", ...rest] = wrapText(notice.text, WRAP_WIDTH - hang.length);
  const tone = (line: string) => notice.level === "warning" ? paint("yellow", line) : line;
  const lines = [`${INDENT}${marker} ${tone(first)}`, ...rest.map((line) => `${hang}${tone(line)}`)];
  for (const item of notice.items ?? []) {
    const [itemFirst = "", ...itemRest] = wrapText(item, WRAP_WIDTH - hang.length - 2);
    lines.push(`${hang}- ${itemFirst}`, ...itemRest.map((line) => `${hang}  ${line}`));
  }
  return lines;
}

function wrapList(values: readonly string[]): string[] {
  const lines: string[] = [];
  let current = "";
  for (const [index, value] of values.entries()) {
    const piece = index < values.length - 1 ? `${value},` : value;
    if (current && current.length + 1 + piece.length > WRAP_WIDTH - 30) {
      lines.push(current);
      current = piece;
    } else {
      current = current ? `${current} ${piece}` : piece;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : ["none"];
}

function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (current && current.length + 1 + word.length > width) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function localUrl(report: Pick<StartupReport, "host" | "port" | "publicBaseUrl">, suffix: string): string {
  const host = report.host.includes(":") ? `[${report.host}]` : report.host;
  return `http://${host}:${report.port}${publicEndpointUrl(report.publicBaseUrl, suffix).pathname}`;
}

function onOff(value: boolean): string {
  return value ? "on" : "off";
}
