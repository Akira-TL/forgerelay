import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../runtime/config/config.js";
import { buildStartupReport } from "./startup-report.js";
import {
  renderStartupOutput,
  resolveStartupStyle,
  startupReadyLine,
  type StartupReport,
} from "./startup-output.js";

const ESC = String.fromCharCode(27);

function report(overrides: Partial<StartupReport> = {}): StartupReport {
  return {
    version: "9.9.9",
    host: "127.0.0.1",
    port: 7677,
    publicBaseUrl: "http://127.0.0.1:7677",
    publicBaseUrls: ["http://127.0.0.1:7677"],
    allowedRoots: ["/srv/projects"],
    allowedHosts: ["127.0.0.1", "::1", "localhost"],
    runtimePrivilege: "standard",
    commandShell: "bash 5.2 (/bin/bash; launcher)",
    logging: { level: "info", format: "json", requests: true, assets: false },
    stateDir: "/var/forgerelay",
    diagnosticsPath: "/var/forgerelay/runtime-diagnostics.jsonl",
    externalProviderSessions: {},
    notices: [],
    ...overrides,
  };
}

function block(lines: string[], title: string): string[] {
  const start = lines.indexOf(title);
  assert.notEqual(start, -1, `missing section ${title}`);
  const end = lines.indexOf("", start);
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

{
  const lines = renderStartupOutput(report({
    publicBaseUrl: "https://forge.example.com/relay",
    publicBaseUrls: ["https://forge.example.com/relay", "https://alt.example.com/x"],
  }));
  assert.equal(lines[0], "ForgeRelay 9.9.9");
  assert.equal(lines[1], "forgerelay listening on http://127.0.0.1:7677/relay/mcp");
  assert.deepEqual(block(lines, "Addresses"), [
    "  Local MCP           http://127.0.0.1:7677/relay/mcp",
    "  Client-facing MCP   https://forge.example.com/relay/mcp",
    "                      https://alt.example.com/x/mcp",
    "  Health check        http://127.0.0.1:7677/relay/healthz",
  ]);
  assert.deepEqual(block(lines, "Access control"), [
    "  Allowed roots       /srv/projects",
    "  Allowed hosts       127.0.0.1, ::1, localhost",
    "  Authentication      OAuth with Owner password approval",
    "  Runtime privilege   standard",
  ]);
  assert.deepEqual(block(lines, "Runtime"), [
    "  Command shell       bash 5.2 (/bin/bash; launcher)",
    "  Logging             info json; requests on, assets off",
    "  State directory     /var/forgerelay",
    "  Diagnostics file    /var/forgerelay/runtime-diagnostics.jsonl",
  ]);
  assert.deepEqual(block(lines, "Features"), [
    "  Subagent providers  disabled",
    "  External sessions   off",
  ]);
  assert.equal(lines.includes("Notices"), false);
  assert.equal(lines.some((line) => line.includes(ESC)), false);
}

assert.equal(
  startupReadyLine({ host: "::1", port: 7678, publicBaseUrl: "http://localhost:7678" }),
  "forgerelay listening on http://::1:7678/mcp",
);

{
  const lines = renderStartupOutput(report({
    allowedRoots: ["/srv/one", "/srv/two", "/srv/three"],
    allowedHosts: Array.from({ length: 12 }, (_, index) => `host-${index}.example.internal`),
  }));
  const access = block(lines, "Access control");
  assert.deepEqual(access.slice(0, 3), [
    "  Allowed roots       /srv/one",
    "                      /srv/two",
    "                      /srv/three",
  ]);
  const hostLines = access.slice(3, access.findIndex((line) => line.includes("Authentication")));
  assert.ok(hostLines.length > 1);
  assert.ok(hostLines.every((line) => line.length <= 100));
  assert.ok(hostLines.slice(1).every((line) => line.startsWith(" ".repeat(22))));
  assert.equal(hostLines.join(" ").match(/host-\d+\.example\.internal/g)?.length, 12);
}

{
  const providers = [
    { name: "claude", available: true, continuationSupported: true },
    { name: "codex", available: true, continuationSupported: true },
    { name: "cursor", available: false, continuationSupported: false, reason: "cursor-agent not found" },
  ] as const;
  const plain = block(renderStartupOutput(report({
    subagentProviders: providers,
    externalProviderSessions: { claude: "write", codex: "read", opencode: "off" },
    claudeAgentSdk: { state: "missing" },
  })), "Features");
  assert.deepEqual(plain, [
    "  Subagent providers  available: claude, codex",
    "                      unavailable: cursor (cursor-agent not found)",
    "  External sessions   claude write, codex read",
    "  Claude Agent SDK    not installed",
  ]);
  const inactive = block(renderStartupOutput(report({
    externalProviderSessions: { claude: "read" },
    claudeAgentSdk: { state: "not-checked", reason: "subagents are disabled" },
  })), "Features");
  assert.deepEqual(inactive, [
    "  Subagent providers  disabled",
    "  External sessions   claude read (inactive: subagents are disabled)",
    "  Claude Agent SDK    not checked (subagents are disabled)",
  ]);
  const none = block(renderStartupOutput(report({ subagentProviders: [] })), "Features");
  assert.equal(none[0], "  Subagent providers  enabled; no providers detected");
  const failing = block(renderStartupOutput(report({
    subagentProviders: providers,
    externalProviderSessions: { claude: "read" },
    claudeAgentSdk: { state: "error", message: "boom" },
  })), "Features");
  assert.equal(failing.at(-1), "  Claude Agent SDK    failed to load (boom)");
  const tty = renderStartupOutput(report({ subagentProviders: providers }), { color: false, symbols: true });
  assert.deepEqual(block(tty, "Features").slice(0, 2), [
    "  Subagent providers  ✓ claude, codex",
    "                      ✗ cursor: cursor-agent not found",
  ]);
}

{
  const notices = [
    { level: "warning" as const, text: "Host header allowlist is disabled because FORGERELAY_ALLOWED_HOSTS=*" },
    {
      level: "notice" as const,
      text: "Upgraded from 1.0.0 to 9.9.9.",
      items: ["A long upgrade note ".repeat(8).trim(), "Short note."],
    },
  ];
  const plain = renderStartupOutput(report({ notices }));
  const section = plain.slice(plain.indexOf("Notices") + 1);
  assert.equal(section[0], "  warning: Host header allowlist is disabled because FORGERELAY_ALLOWED_HOSTS=*");
  assert.equal(section[1], "  notice: Upgraded from 1.0.0 to 9.9.9.");
  assert.ok(section[2]?.startsWith("          - A long upgrade note"));
  assert.match(section[3] ?? "", /^ {12}\S/);
  assert.ok(section.every((line) => line.length <= 100));
  assert.equal(section.at(-1), "          - Short note.");
  assert.equal(plain.at(-1), section.at(-1));

  const colored = renderStartupOutput(report({ notices }), { color: true, symbols: true });
  assert.equal(colored[1], "forgerelay listening on http://127.0.0.1:7677/mcp");
  assert.ok(colored[0]?.includes(`${ESC}[1m`));
  const coloredNotices = colored.slice(colored.findIndex((line) => line.includes("Notices")) + 1);
  assert.ok(coloredNotices[0]?.includes("⚠"));
  assert.ok(coloredNotices[0]?.includes(`${ESC}[33m`));
  assert.ok(coloredNotices[1]?.includes("•"));
  assert.equal(coloredNotices.some((line) => line.includes("warning:")), false);
  const longWarning = renderStartupOutput(
    report({ notices: [{ level: "warning", text: "Downgrade detected. ".repeat(10).trim() }] }),
    { color: true, symbols: true },
  );
  const warningLines = longWarning.slice(longWarning.findIndex((line) => line.includes("Notices")) + 1);
  assert.ok(warningLines.length > 1);
  assert.ok(warningLines.every((line) => line.includes(`${ESC}[33m`)));
}

{
  const root = mkdtempSync(join(tmpdir(), "forgerelay-startup-output-"));
  try {
    const secret = "owner-token-that-must-not-leak-0123456789";
    const config = loadConfig({
      FORGERELAY_CONFIG_DIR: join(root, "config"),
      FORGERELAY_OAUTH_OWNER_TOKEN: secret,
      FORGERELAY_ALLOWED_ROOTS: root,
      FORGERELAY_ALLOWED_HOSTS: "*",
    });
    const built = buildStartupReport(config, { version: "9.9.9", subagentProviders: [] });
    const text = renderStartupOutput(built).join("\n");
    assert.equal(text.includes(secret), false);
    assert.equal(/authorization|bearer/i.test(text), false);
    assert.match(text, /warning: Host header allowlist is disabled because FORGERELAY_ALLOWED_HOSTS=\*/);
    assert.ok(text.includes(`  Allowed roots       ${config.allowedRoots[0]}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

assert.deepEqual(resolveStartupStyle({ isTTY: true }, {}), { color: true, symbols: true });
assert.deepEqual(resolveStartupStyle({ isTTY: true }, { NO_COLOR: "1" }), { color: false, symbols: true });
assert.deepEqual(resolveStartupStyle({ isTTY: true }, { NO_COLOR: "" }), { color: true, symbols: true });
assert.deepEqual(resolveStartupStyle({ isTTY: false }, {}), { color: false, symbols: false });
assert.deepEqual(resolveStartupStyle({}, {}), { color: false, symbols: false });
