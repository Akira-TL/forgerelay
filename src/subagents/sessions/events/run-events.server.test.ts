import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ActivityAuditStore } from "../../../activity/history/audit-store.js";
import { BashOutputStore } from "../../../activity/history/bash-output-store.js";
import { HostTurnStore } from "../../../activity/history/host-turn-store.js";
import { ActivityLifecycle } from "../../../activity/runtime/lifecycle.js";
import { ActivityQueryService } from "../../../activity/history/query-service.js";
import { loadConfig } from "../../../runtime/config/config.js";
import { CodeIntelligenceManager } from "../../../lsp/runtime/manager.js";
import { ProcessManager } from "../../../mcp/process/process-sessions.js";
import { createReviewCheckpointManager } from "../../../workspaces/review/review-checkpoints.js";
import { createMcpServer } from "../../../server.js";
import { SqliteWorkspaceStore } from "../../../workspaces/state/workspace-store.js";
import { WorkspaceRegistry } from "../../../workspaces.js";
import type { SubagentProvider } from "../../profiles.js";
import { getSubagentProviderAvailabilitySnapshot } from "../../providers/availability.js";
import type { SubagentRunInput, SubagentRunResult } from "../../providers/contract.js";
import { MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES, SubagentRunEventStore } from "./run-events.js";
import { SubagentSessionStore } from "../store.js";
import { readActivityAuditSnapshot } from "../mcp/activity-audit-test-support.js";

const previousCommands = {
  codex: process.env.CODEX_COMMAND,
  claude: process.env.CLAUDE_COMMAND,
};
process.env.CODEX_COMMAND = process.execPath;
process.env.CLAUDE_COMMAND = process.execPath;
after(() => {
  for (const [key, value] of [
    ["CODEX_COMMAND", previousCommands.codex],
    ["CLAUDE_COMMAND", previousCommands.claude],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type ProviderRunner = (provider: SubagentProvider, input: SubagentRunInput) => Promise<SubagentRunResult>;

test("subagent.session events streams normalized events of an active and finished Run", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const secretToolOutput = "tool output that must stay out of the Activity audit";
  const context = await fixture(t, async (provider, input) => {
    input.onEvent?.({ type: "message", role: "assistant", text: "Inspecting the project." });
    input.onEvent?.({ type: "tool_call", callId: "call_1", name: "Bash", input: { command: "ls" } });
    await gate;
    input.onEvent?.({ type: "tool_result", callId: "call_1", isError: false, output: secretToolOutput });
    input.onEvent?.({ type: "message", role: "assistant", text: "z".repeat(MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES * 2) });
    input.onEvent?.({ type: "error", message: "transient provider warning" });
    return { provider, providerSessionId: "claude-thread", finalResponse: "finished" };
  });
  const workspaceId = await openWorkspace(context.client, context.project, "events-owner");

  const started = await runSubagent(context.client, workspaceId, {
    operation: "start",
    target: "claude",
    prompt: "inspect",
  });
  assert.equal(started.isError, undefined, responseText(started));
  const sessionId = String((result(started).session as { id: string }).id);
  const runId = String((result(started).run as { id: string }).id);

  let active: Record<string, unknown> = {};
  await eventually(async () => {
    active = result(await runSubagent(context.client, workspaceId, { operation: "events", sessionId }));
    return Array.isArray(active.events) && active.events.length === 2;
  });
  assert.equal(active.availability, "available");
  const activeRun = active.run as Record<string, unknown>;
  assert.equal(activeRun.id, runId);
  assert.equal(activeRun.status, "running");
  assert.deepEqual(stripTimes(active.events), [
    { sequence: 1, type: "message", role: "assistant", text: "Inspecting the project." },
    { sequence: 2, type: "tool_call", callId: "call_1", name: "Bash", input: { command: "ls" } },
  ]);
  assert.equal(active.nextCursor, 2);
  assert.equal(active.hasMore, false);

  release();
  await waitForSessionIdle(context.stateDir, sessionId);

  const page = result(await runSubagent(context.client, workspaceId, {
    operation: "events",
    sessionId,
    runId,
    cursor: 2,
    limit: 2,
  }));
  assert.equal((page.run as { status: string }).status, "succeeded");
  assert.deepEqual(stripTimes(page.events).map((event) => event.sequence), [3, 4]);
  const bounded = (page.events as Array<Record<string, unknown>>)[1];
  assert.equal(bounded?.truncated, true);
  assert.equal(Buffer.byteLength(String(bounded?.text)), MAX_SUBAGENT_RUN_EVENT_TEXT_BYTES);
  assert.equal(page.hasMore, true);

  const rest = result(await runSubagent(context.client, workspaceId, {
    operation: "events",
    sessionId,
    cursor: page.nextCursor,
  }));
  assert.deepEqual(stripTimes(rest.events), [
    { sequence: 5, type: "error", message: "transient provider warning" },
  ]);
  assert.equal(rest.hasMore, false);

  const unknownRun = await runSubagent(context.client, workspaceId, {
    operation: "events",
    sessionId,
    runId: "run_unknown",
  });
  assert.equal(unknownRun.isError, true);
  assert.equal(errorCode(unknownRun), "subagent.run_not_found");

  const badCursor = await runSubagent(context.client, workspaceId, {
    operation: "events",
    sessionId,
    cursor: -1,
  });
  assert.equal(badCursor.isError, true);
  assert.equal(errorCode(badCursor), "invalid_arguments");

  const otherWorkspaceId = await openWorkspace(context.client, context.otherProject, "events-other");
  const crossWorkspace = await runSubagent(context.client, otherWorkspaceId, { operation: "events", sessionId });
  assert.equal(crossWorkspace.isError, true);
  assert.equal(errorCode(crossWorkspace), "subagent.session_not_found");

  const audit = readActivityAuditSnapshot(context.stateDir, context.auditStore);
  const auditJson = JSON.stringify(audit.events);
  assert.doesNotMatch(auditJson, new RegExp(secretToolOutput));
  assert.doesNotMatch(auditJson, /Inspecting the project/);
  assert.match(auditJson, /"eventCount":2/);

  const deleted = await runSubagent(context.client, workspaceId, { operation: "delete", sessionId });
  assert.equal(deleted.isError, undefined, responseText(deleted));
  const events = new SubagentRunEventStore(context.stateDir);
  try {
    assert.deepEqual(events.read(runId).events, []);
  } finally {
    events.close();
  }
});

test("subagent.session events reports providers without structured output as unavailable", async (t) => {
  const context = await fixture(t, async (provider) => ({
    provider,
    providerSessionId: "codex-thread",
    finalResponse: "codex done",
  }));
  const workspaceId = await openWorkspace(context.client, context.project, "events-unavailable");
  const started = result(await runSubagent(context.client, workspaceId, {
    operation: "start",
    target: "codex",
    prompt: "inspect",
  }));
  const sessionId = String((started.session as { id: string }).id);
  await waitForSessionIdle(context.stateDir, sessionId);

  const read = await runSubagent(context.client, workspaceId, { operation: "events", sessionId });
  assert.equal(read.isError, undefined, responseText(read));
  const value = result(read);
  assert.equal(value.availability, "unavailable");
  assert.match(String(value.reason), /codex/);
  assert.equal(value.events, undefined);
  assert.equal(value.nextCursor, undefined);
});

interface Fixture {
  client: Client;
  project: string;
  otherProject: string;
  stateDir: string;
  auditStore: ActivityAuditStore;
}

async function fixture(t: TestContext, providerRunner: ProviderRunner): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-subagent-run-events-server-test-"));
  const project = join(root, "project");
  const otherProject = join(root, "other-project");
  const agentDir = join(root, "agent");
  const stateDir = join(root, ".state");
  await Promise.all([
    mkdir(project, { recursive: true }),
    mkdir(otherProject, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(agentDir, "AGENTS.md"), "global instructions\n"),
    writeFile(join(project, "AGENTS.md"), "project instructions\n"),
    writeFile(join(otherProject, "AGENTS.md"), "other instructions\n"),
  ]);
  const config = loadConfig({
    FORGERELAY_CONFIG_DIR: join(root, ".config"),
    FORGERELAY_STATE_DIR: stateDir,
    FORGERELAY_ALLOWED_ROOTS: root,
    FORGERELAY_WORKTREE_ROOT: join(root, ".worktrees"),
    FORGERELAY_AGENT_DIR: agentDir,
    FORGERELAY_WIDGETS: "full",
    FORGERELAY_TOOL_MODE: "full",
    FORGERELAY_SUBAGENTS: "1",
    FORGERELAY_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    PORT: "1",
  });
  const store = new SqliteWorkspaceStore(stateDir);
  const workspaces = new WorkspaceRegistry(config, store);
  const auditStore = new ActivityAuditStore(stateDir);
  const bashOutputStore = new BashOutputStore(stateDir);
  const hostTurns = new HostTurnStore(stateDir);
  const activityQueries = new ActivityQueryService(hostTurns, auditStore, bashOutputStore);
  const processes = new ProcessManager({ outputAudit: bashOutputStore });
  const lifecycle = new ActivityLifecycle(auditStore, {
    turnIdForConversation: (conversationScopeId, workspaceId) =>
      activityQueries.currentTurnId(conversationScopeId, workspaceId),
  });
  const codeIntelligence = new CodeIntelligenceManager(config);
  const server = createMcpServer(
    config,
    workspaces,
    createReviewCheckpointManager(),
    processes,
    getSubagentProviderAvailabilitySnapshot(),
    [],
    codeIntelligence,
    lifecycle,
    bashOutputStore,
    activityQueries,
    { subagentProviderRunner: providerRunner },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "forgerelay-run-events-test-client", version: "1.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
    await codeIntelligence.shutdown();
    processes.shutdown();
    hostTurns.close();
    bashOutputStore.close();
    auditStore.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { client, project, otherProject, stateDir, auditStore };
}

async function openWorkspace(client: Client, path: string, scope: string): Promise<string> {
  const opened = await client.callTool({
    name: "open_workspace",
    arguments: { path },
    _meta: { "openai/session": scope },
  } as Parameters<Client["callTool"]>[0]);
  return String((opened.structuredContent as Record<string, unknown>).workspaceId);
}

async function runSubagent(client: Client, workspaceId: string, argumentsValue: Record<string, unknown>) {
  return client.callTool({
    name: "capability",
    arguments: {
      workspaceId,
      name: "subagent.session",
      action: "run",
      arguments: argumentsValue,
    },
  });
}

function result(response: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const structured = response.structuredContent as Record<string, unknown> | undefined;
  assert.ok(structured?.result, responseText(response));
  return structured.result as Record<string, unknown>;
}

function errorCode(response: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const structured = response.structuredContent as Record<string, unknown> | undefined;
  return (structured?.error as { code?: unknown } | undefined)?.code;
}

function responseText(response: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = (response as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((entry) =>
      typeof entry === "object" && entry !== null && typeof entry.text === "string" ? [entry.text] : []
    )
    .join("\n");
}

function stripTimes(events: unknown): Array<Record<string, unknown>> {
  assert.ok(Array.isArray(events));
  return events.map((event) => {
    const { at, ...rest } = event as Record<string, unknown>;
    assert.equal(typeof at, "string");
    return rest;
  });
}

async function waitForSessionIdle(stateDir: string, sessionId: string): Promise<void> {
  await eventually(() => {
    const store = new SubagentSessionStore(stateDir);
    try {
      return store.get(sessionId)?.status === "idle";
    } finally {
      store.close();
    }
  });
}

async function eventually(predicate: () => boolean | Promise<boolean>, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition did not become true");
}
