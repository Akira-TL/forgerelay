import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ActivityAuditStore } from "../../../../activity/history/audit-store.js";
import { BashOutputStore } from "../../../../activity/history/bash-output-store.js";
import { HostTurnStore } from "../../../../activity/history/host-turn-store.js";
import { ActivityQueryService } from "../../../../activity/history/query-service.js";
import { ActivityLifecycle } from "../../../../activity/runtime/lifecycle.js";
import { CodeIntelligenceManager } from "../../../../lsp/runtime/manager.js";
import { ProcessManager } from "../../../../mcp/process/process-sessions.js";
import { loadConfig } from "../../../../runtime/config/config.js";
import { openDatabase } from "../../../../runtime/state/db/client.js";
import { createMcpServer } from "../../../../server.js";
import { createReviewCheckpointManager } from "../../../../workspaces/review/review-checkpoints.js";
import { SqliteWorkspaceStore } from "../../../../workspaces/state/workspace-store.js";
import { WorkspaceRegistry } from "../../../../workspaces.js";
import type { SubagentProvider } from "../../../profiles.js";
import {
  ExternalProviderSessionHolderUnknownError,
  ExternalProviderSessionNotHeldError,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionDeliverInput,
  type ExternalProviderSessionDeliveryResult,
  type ExternalProviderSessionObservation,
} from "../../../providers/external/external-sessions.js";
import { EXTERNAL_PROVIDER_SESSION_MESSAGE_MAX_LENGTH } from "../external-session-schema.js";
import type { ExternalProviderSessionPort } from "../external-sessions.js";
import { activityEventsForTool, readActivityAuditSnapshot } from "../../mcp/activity-audit-test-support.js";

test("deliver requires the write level for the provider", async (t) => {
  for (const setting of [undefined, { claude: "read" }] as const) {
    const context = await fixture(t, setting, () => heldCapability(context, { outcome: "delivered" }));
    const workspaceId = await openWorkspace(context);

    const refused = await deliver(context.client, workspaceId, { providerSessionId: "held-session" });
    assert.equal(refused.isError, true);
    const error = structured(refused).error as { code: string; message: string };
    assert.equal(error.code, "subagent.external_session_disabled");
    assert.match(error.message, /requires access write/);
    assert.deepEqual(context.deliverCalls, []);
  }
});

test("deliver reports each provider outcome with reason and observed status", async (t) => {
  const results: ExternalProviderSessionDeliveryResult[] = [
    { outcome: "delivered", observed: { held: true, status: "busy" } },
    { outcome: "held", reason: "held for approval", observed: { held: true, status: "idle" } },
    { outcome: "refused", reason: "inbound refused", observed: { held: true, status: "unknown", providerStatus: "x" } },
    { outcome: "unsupported", reason: "unverified protocol version" },
  ];
  let next = 0;
  const context = await fixture(t, { claude: "write" }, () => ({
    discover: async () => ({ sessions: [observation("held-session", context.project, true)] }),
    deliver: async (input) => {
      context.deliverCalls.push(input);
      return results[next++]!;
    },
  }));
  const workspaceId = await openWorkspace(context);

  const outcomes: Array<Record<string, unknown>> = [];
  for (let index = 0; index < results.length; index += 1) {
    const delivered = await deliver(context.client, workspaceId, {
      providerSessionId: "held-session",
      message: `message ${index}`,
    });
    assert.equal(delivered.isError, undefined, text(delivered));
    outcomes.push(structured(delivered).result as Record<string, unknown>);
  }

  assert.deepEqual(outcomes, [
    {
      operation: "deliver",
      provider: "claude",
      access: "write",
      providerSessionId: "held-session",
      outcome: "delivered",
      observed: { held: true, status: "busy" },
    },
    {
      operation: "deliver",
      provider: "claude",
      access: "write",
      providerSessionId: "held-session",
      outcome: "held",
      reason: "held for approval",
      observed: { held: true, status: "idle" },
    },
    {
      operation: "deliver",
      provider: "claude",
      access: "write",
      providerSessionId: "held-session",
      outcome: "refused",
      reason: "inbound refused",
      observed: { held: true, status: "unknown", providerStatus: "x" },
    },
    {
      operation: "deliver",
      provider: "claude",
      access: "write",
      providerSessionId: "held-session",
      outcome: "unsupported",
      reason: "unverified protocol version",
    },
  ]);
  assert.deepEqual(
    context.deliverCalls.map(({ providerSessionId, message }) => ({ providerSessionId, message })),
    results.map((_, index) => ({ providerSessionId: "held-session", message: `message ${index}` })),
  );
});

test("deliver creates no Subagent Session and no Subagent Run", async (t) => {
  const context = await fixture(t, { claude: "write" }, () => heldCapability(context, { outcome: "delivered" }));
  const workspaceId = await openWorkspace(context);

  const delivered = await deliver(context.client, workspaceId, { providerSessionId: "held-session" });
  assert.equal(delivered.isError, undefined, text(delivered));
  const result = structured(delivered).result as Record<string, unknown>;
  for (const key of ["session", "sessionId", "run", "runId", "activeRun", "latestRun"]) {
    assert.equal(key in result, false, key);
  }
  assert.deepEqual(context.providerRuns, []);

  const listed = await context.client.callTool({
    name: "capability",
    arguments: { workspaceId, name: "subagent.session", action: "run", arguments: { operation: "list" } },
  });
  assert.deepEqual((structured(listed).result as { sessions: unknown[] }).sessions, []);
  const database = openDatabase(context.stateDir);
  try {
    const row = database.sqlite.prepare("select count(*) as count from local_agent_sessions").get() as {
      count: number;
    };
    assert.equal(row.count, 0);
  } finally {
    database.close();
  }
});

test("deliver refuses targets that are not held, unknown, or outside the Workspace", async (t) => {
  const context = await fixture(t, { claude: "write" }, () => ({
    discover: async () => ({
      sessions: [
        observation("stored-session", context.project, false),
        observation("outside-session", join(context.root, "outside"), true),
      ],
    }),
    deliver: async (input) => {
      context.deliverCalls.push(input);
      return { outcome: "delivered" };
    },
  }));
  await mkdir(join(context.root, "outside"), { recursive: true });
  const workspaceId = await openWorkspace(context);

  const notHeld = await deliver(context.client, workspaceId, { providerSessionId: "stored-session" });
  assert.equal(notHeld.isError, true);
  const notHeldError = structured(notHeld).error as { code: string; message: string };
  assert.equal(notHeldError.code, "subagent.external_session_not_held");
  assert.match(notHeldError.message, /does not resume/);

  for (const providerSessionId of ["outside-session", "missing-session"]) {
    const missing = await deliver(context.client, workspaceId, { providerSessionId });
    assert.equal(missing.isError, true);
    assert.equal((structured(missing).error as { code: string }).code, "subagent.external_session_not_found");
  }
  assert.deepEqual(context.deliverCalls, []);
});

test("deliver maps adapter holder errors to explicit refusals", async (t) => {
  let failure: Error = new ExternalProviderSessionNotHeldError("session closed before delivery");
  const context = await fixture(t, { claude: "write" }, () => ({
    discover: async () => ({ sessions: [observation("held-session", context.project, true)] }),
    deliver: async () => {
      throw failure;
    },
  }));
  const workspaceId = await openWorkspace(context);

  const closed = await deliver(context.client, workspaceId, { providerSessionId: "held-session" });
  const closedError = structured(closed).error as { code: string; message: string };
  assert.equal(closedError.code, "subagent.external_session_not_held");
  assert.match(closedError.message, /session closed before delivery/);
  assert.doesNotMatch(closedError.message, /is not held by another process/);

  failure = new ExternalProviderSessionHolderUnknownError("listing failed");
  const unknown = await deliver(context.client, workspaceId, { providerSessionId: "held-session" });
  const unknownError = structured(unknown).error as { code: string; message: string };
  assert.equal(unknownError.code, "subagent.external_session_holder_unknown");
  assert.match(unknownError.message, /listing failed/);
});

test("providers without delivery report unsupported regardless of the setting", async (t) => {
  const context = await fixture(t, { claude: "write", codex: "write" }, (provider) =>
    provider === "claude" ? { discover: async () => ({ sessions: [] }) } : undefined
  );
  const workspaceId = await openWorkspace(context);

  for (const provider of ["claude", "codex", "pi"] as const) {
    const result = await deliver(context.client, workspaceId, { provider, providerSessionId: "held-session" });
    assert.equal(result.isError, true, provider);
    assert.equal((structured(result).error as { code: string }).code, "subagent.external_session_unsupported");
  }
});

test("deliver rejects messages above the size limit before reaching the provider", async (t) => {
  const context = await fixture(t, { claude: "write" }, () => heldCapability(context, { outcome: "delivered" }));
  const workspaceId = await openWorkspace(context);

  const tooLarge = await deliver(context.client, workspaceId, {
    providerSessionId: "held-session",
    message: "x".repeat(EXTERNAL_PROVIDER_SESSION_MESSAGE_MAX_LENGTH + 1),
  });
  assert.equal(tooLarge.isError, true);
  assert.equal((structured(tooLarge).error as { code: string }).code, "invalid_arguments");
  const empty = await deliver(context.client, workspaceId, { providerSessionId: "held-session", message: "" });
  assert.equal(empty.isError, true);
  assert.deepEqual(context.deliverCalls, []);
});

test("each delivery and its outcome is an Activity audit fact without the message text", async (t) => {
  const context = await fixture(t, { claude: "write" }, () =>
    heldCapability(context, { outcome: "refused", reason: "inbound refused", observed: { held: true, status: "idle" } })
  );
  const workspaceId = await openWorkspace(context);

  const message = "secret steering message";
  assert.equal((await deliver(context.client, workspaceId, { providerSessionId: "held-session", message })).isError,
    undefined);
  assert.equal((await deliver(context.client, workspaceId, { provider: "codex", providerSessionId: "x" })).isError,
    true);

  const snapshot = readActivityAuditSnapshot(context.stateDir, context.auditStore);
  const events = activityEventsForTool(snapshot, "capability");
  const starts = events.flatMap((event) =>
    event.type === "started" && JSON.stringify(event.request).includes("\"operation\":\"deliver\"") ? [event] : []
  );
  assert.equal(starts.length, 2);
  const request = JSON.stringify(starts[0]?.request);
  assert.match(request, /"provider":"claude"/);
  assert.match(request, /"providerSessionId":"held-session"/);
  assert.match(request, new RegExp(`"messageLength":${message.length}`));
  assert.doesNotMatch(JSON.stringify(events), /secret steering message/);

  const finished = events.filter((event) =>
    starts.some((start) => start.activityId === event.activityId) && event.type !== "started"
  );
  const succeeded = finished.find((event) => event.type === "succeeded");
  assert.ok(succeeded && succeeded.type === "succeeded");
  const auditedResult = JSON.stringify(succeeded.result);
  assert.match(auditedResult, /"outcome":"refused"/);
  assert.match(auditedResult, /"reason":"inbound refused"/);
  assert.match(auditedResult, /"observed":\{"held":true,"status":"idle"\}/);
  assert.match(JSON.stringify(finished), /subagent\.external_session_disabled/);
});

interface Fixture {
  client: Client;
  auditStore: ActivityAuditStore;
  root: string;
  project: string;
  stateDir: string;
  deliverCalls: ExternalProviderSessionDeliverInput[];
  providerRuns: SubagentProvider[];
}

function heldCapability(
  context: Fixture,
  result: ExternalProviderSessionDeliveryResult,
): ExternalProviderSessionCapability {
  return {
    discover: async () => ({ sessions: [observation("held-session", context.project, true)] }),
    deliver: async (input) => {
      context.deliverCalls.push(input);
      return result;
    },
  };
}

async function fixture(
  t: TestContext,
  externalProviderSessions: Record<string, string> | undefined,
  capabilityFor: (provider: SubagentProvider) => ExternalProviderSessionCapability | undefined,
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-external-deliver-test-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const configDir = join(root, ".config");
  const stateDir = join(root, ".state");
  await mkdir(project, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await writeFile(join(project, "AGENTS.md"), "project instructions\n");
  if (externalProviderSessions) {
    await writeFile(join(configDir, "config.json"), JSON.stringify({ externalProviderSessions }));
  }
  const config = loadConfig({
    FORGERELAY_CONFIG_DIR: configDir,
    FORGERELAY_STATE_DIR: stateDir,
    FORGERELAY_ALLOWED_ROOTS: root,
    FORGERELAY_WORKTREE_ROOT: join(root, ".worktrees"),
    FORGERELAY_AGENT_DIR: agentDir,
    FORGERELAY_TOOL_MODE: "full",
    FORGERELAY_SUBAGENTS: "1",
    FORGERELAY_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    PORT: "1",
  });

  const deliverCalls: ExternalProviderSessionDeliverInput[] = [];
  const providerRuns: SubagentProvider[] = [];
  const port: ExternalProviderSessionPort = (provider) => capabilityFor(provider);

  const store = new SqliteWorkspaceStore(stateDir);
  const workspaces = new WorkspaceRegistry(config, store);
  const auditStore = new ActivityAuditStore(stateDir);
  const bashOutputStore = new BashOutputStore(stateDir);
  const hostTurnStore = new HostTurnStore(stateDir);
  const activityQueries = new ActivityQueryService(hostTurnStore, auditStore, bashOutputStore);
  const processSessions = new ProcessManager({ outputAudit: bashOutputStore });
  const activityLifecycle = new ActivityLifecycle(auditStore, {
    turnIdForConversation: (conversationScopeId, workspaceId) =>
      activityQueries.currentTurnId(conversationScopeId, workspaceId),
  });
  const codeIntelligence = new CodeIntelligenceManager(config);
  const server = createMcpServer(
    config,
    workspaces,
    createReviewCheckpointManager(),
    processSessions,
    [],
    [],
    codeIntelligence,
    activityLifecycle,
    bashOutputStore,
    activityQueries,
    {
      externalProviderSessionPort: port,
      subagentProviderRunner: async (provider) => {
        providerRuns.push(provider);
        throw new Error("held-session delivery must not start a provider run");
      },
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "forgerelay-external-deliver-test-client", version: "1.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
    await codeIntelligence.shutdown();
    processSessions.shutdown();
    hostTurnStore.close();
    bashOutputStore.close();
    auditStore.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { client, auditStore, root, project, stateDir, deliverCalls, providerRuns };
}

function observation(providerSessionId: string, cwd: string, held: boolean): ExternalProviderSessionObservation {
  return { providerSessionId, cwd, held, status: held ? "busy" : "idle" };
}

async function openWorkspace(context: Fixture): Promise<string> {
  const opened = await context.client.callTool({
    name: "open_workspace",
    arguments: { path: context.project },
    _meta: { "openai/session": "external-deliver-chat" },
  } as Parameters<Client["callTool"]>[0]);
  return String(structured(opened).workspaceId);
}

function deliver(
  client: Client,
  workspaceId: string,
  input: { provider?: string; providerSessionId: string; message?: string },
) {
  return client.callTool({
    name: "capability",
    arguments: {
      workspaceId,
      name: "subagent.session",
      action: "run",
      arguments: {
        operation: "deliver",
        provider: input.provider ?? "claude",
        providerSessionId: input.providerSessionId,
        message: input.message ?? "please continue",
      },
    },
  });
}

function structured(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.ok(result.structuredContent, text(result));
  return result.structuredContent as Record<string, unknown>;
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((entry) => (entry as { text?: unknown }).text)
    .filter((entry): entry is string => typeof entry === "string")
    .join("\n");
}
