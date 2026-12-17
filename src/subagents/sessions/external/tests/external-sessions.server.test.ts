import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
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
import type {
  ExternalProviderSessionCapability,
  ExternalProviderSessionObservation,
} from "../../../providers/external/external-sessions.js";
import { ExternalProviderSessionHolderUnknownError } from "../../../providers/external/external-sessions.js";
import type { ExternalProviderSessionPort } from "../external-sessions.js";
import {
  activityEventsForTool,
  readActivityAuditSnapshot,
} from "../../mcp/activity-audit-test-support.js";

test("discover is refused while the provider setting is off by default", async (t) => {
  const context = await fixture(t, undefined, () => ({ discover: async () => ({ sessions: [] }) }));
  const workspaceId = await openWorkspace(context);

  const refused = await discover(context.client, workspaceId, "claude");
  assert.equal(refused.isError, true);
  const error = structured(refused).error as { code: string; message: string };
  assert.equal(error.code, "subagent.external_session_disabled");
  assert.match(error.message, /externalProviderSessions\.claude/);
  assert.equal(context.discoverCalls.length, 0);
});

test("read and write levels discover only sessions inside the Workspace", async (t) => {
  const observations: ExternalProviderSessionObservation[] = [];
  const context = await fixture(
    t,
    { claude: "read", codex: "write" },
    () => ({ discover: async () => ({ sessions: observations }) }),
  );
  await mkdir(join(context.project, "src"), { recursive: true });
  await mkdir(join(context.root, "project-sibling"), { recursive: true });
  await mkdir(join(context.root, "outside"), { recursive: true });
  await symlink(join(context.root, "outside"), join(context.project, "escape"));
  observations.push(
    observation("held-root", context.project, { held: true, status: "busy", name: "Root session" }),
    observation("held-sub", join(context.project, "src"), { held: true, status: "idle" }),
    observation("stored", context.project, { held: false, status: "idle" }),
    observation("sibling", join(context.root, "project-sibling"), { held: true, status: "idle" }),
    observation("outside", join(context.root, "outside"), { held: true, status: "idle" }),
    observation("escape", join(context.project, "escape"), { held: true, status: "idle" }),
  );
  const workspaceId = await openWorkspace(context);

  const readResult = await discover(context.client, workspaceId, "claude");
  assert.equal(readResult.isError, undefined, text(readResult));
  const result = structured(readResult).result as {
    operation: string;
    provider: string;
    access: string;
    sessions: Array<Record<string, unknown>>;
  };
  assert.equal(result.operation, "discover");
  assert.equal(result.provider, "claude");
  assert.equal(result.access, "read");
  assert.deepEqual(result.sessions, [
    {
      provider: "claude",
      providerSessionId: "held-root",
      name: "Root session",
      cwd: context.project,
      held: true,
      status: "busy",
    },
    {
      provider: "claude",
      providerSessionId: "held-sub",
      cwd: join(context.project, "src"),
      held: true,
      status: "idle",
    },
    {
      provider: "claude",
      providerSessionId: "stored",
      cwd: context.project,
      held: false,
      status: "idle",
    },
  ]);
  assert.deepEqual(context.discoverCalls, [{ provider: "claude", workspaceRoot: context.project }]);

  const writeResult = await discover(context.client, workspaceId, "codex");
  assert.equal(writeResult.isError, undefined, text(writeResult));
  assert.equal((structured(writeResult).result as { access: string }).access, "write");
});

test("holder and busy state are re-evaluated on every discover and never stored", async (t) => {
  let held = true;
  let status: "busy" | "idle" = "busy";
  const context = await fixture(t, { claude: "read" }, () => ({
    discover: async () => ({ sessions: [observation("session-1", context.project, { held, status })] }),
  }));
  const workspaceId = await openWorkspace(context);

  const first = structured(await discover(context.client, workspaceId, "claude")).result as {
    sessions: Array<{ held: boolean; status: string }>;
  };
  assert.deepEqual(first.sessions.map(({ held, status }) => ({ held, status })), [{ held: true, status: "busy" }]);

  held = false;
  status = "idle";
  const second = structured(await discover(context.client, workspaceId, "claude")).result as {
    sessions: Array<{ held: boolean; status: string }>;
  };
  assert.deepEqual(second.sessions.map(({ held, status }) => ({ held, status })), [{ held: false, status: "idle" }]);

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

test("providers without discovery are reported as unsupported regardless of the setting", async (t) => {
  const context = await fixture(t, { codex: "read", claude: "read" }, (provider) =>
    provider === "codex" ? {} : undefined
  );
  const workspaceId = await openWorkspace(context);

  for (const provider of ["codex", "claude", "pi"] as const) {
    const result = await discover(context.client, workspaceId, provider);
    assert.equal(result.isError, true, provider);
    const error = structured(result).error as { code: string; message: string };
    assert.equal(error.code, "subagent.external_session_unsupported", provider);
    assert.match(error.message, new RegExp(provider));
  }
});

test("unknown holder state refuses discovery", async (t) => {
  const context = await fixture(t, { claude: "read" }, () => ({
    discover: async () => {
      throw new ExternalProviderSessionHolderUnknownError("active session listing failed");
    },
  }));
  const workspaceId = await openWorkspace(context);

  const result = await discover(context.client, workspaceId, "claude");
  assert.equal(result.isError, true);
  const error = structured(result).error as { code: string; message: string };
  assert.equal(error.code, "subagent.external_session_holder_unknown");
  assert.match(error.message, /active session listing failed/);
});

test("each discover call is recorded as an Activity audit fact", async (t) => {
  const context = await fixture(t, { claude: "read" }, () => ({
    discover: async () => ({
      sessions: [observation("audited-session", context.project, { held: true, status: "busy", name: "Private name" })],
    }),
  }));
  const workspaceId = await openWorkspace(context);

  assert.equal((await discover(context.client, workspaceId, "claude")).isError, undefined);
  assert.equal((await discover(context.client, workspaceId, "codex")).isError, true);

  const snapshot = readActivityAuditSnapshot(context.stateDir, context.auditStore);
  const events = activityEventsForTool(snapshot, "capability");
  const discoverStarts = events.flatMap((event) =>
    event.type === "started" && JSON.stringify(event.request).includes("\"operation\":\"discover\"")
      ? [event]
      : []
  );
  assert.equal(discoverStarts.length, 2);
  assert.match(JSON.stringify(discoverStarts[0]?.request), /"provider":"claude"/);
  assert.match(JSON.stringify(discoverStarts[1]?.request), /"provider":"codex"/);

  const finished = events.filter((event) =>
    discoverStarts.some((start) => start.activityId === event.activityId) && event.type !== "started"
  );
  const succeeded = finished.find((event) => event.type === "succeeded");
  assert.ok(succeeded && succeeded.type === "succeeded");
  const succeededResult = JSON.stringify(succeeded.result);
  assert.match(succeededResult, /"providerSessionId":"audited-session"/);
  assert.match(succeededResult, /"held":true/);
  assert.match(succeededResult, /"status":"busy"/);
  assert.doesNotMatch(succeededResult, /Private name/);
  assert.match(JSON.stringify(finished), /subagent\.external_session_disabled/);
});

interface Fixture {
  client: Client;
  auditStore: ActivityAuditStore;
  root: string;
  project: string;
  stateDir: string;
  discoverCalls: Array<{ provider: SubagentProvider; workspaceRoot: string }>;
}

async function fixture(
  t: TestContext,
  externalProviderSessions: Record<string, string> | undefined,
  capabilityFor: (provider: SubagentProvider) => ExternalProviderSessionCapability | undefined,
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-external-session-test-"));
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

  const discoverCalls: Fixture["discoverCalls"] = [];
  const port: ExternalProviderSessionPort = (provider) => {
    const capability = capabilityFor(provider);
    if (!capability?.discover) return capability;
    const discoverSessions = capability.discover.bind(capability);
    return {
      ...capability,
      discover: async (input) => {
        discoverCalls.push({ provider, workspaceRoot: input.workspaceRoot });
        return discoverSessions(input);
      },
    };
  };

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
    { externalProviderSessionPort: port },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "forgerelay-external-session-test-client", version: "1.0.0" });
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
  return { client, auditStore, root, project, stateDir, discoverCalls };
}

function observation(
  providerSessionId: string,
  cwd: string,
  state: { held: boolean; status: "busy" | "idle" | "unknown"; name?: string },
): ExternalProviderSessionObservation {
  return { providerSessionId, cwd, ...state };
}

async function openWorkspace(context: Fixture): Promise<string> {
  const opened = await context.client.callTool({
    name: "open_workspace",
    arguments: { path: context.project },
    _meta: { "openai/session": "external-session-chat" },
  } as Parameters<Client["callTool"]>[0]);
  return String(structured(opened).workspaceId);
}

function discover(client: Client, workspaceId: string, provider: string) {
  return client.callTool({
    name: "capability",
    arguments: {
      workspaceId,
      name: "subagent.session",
      action: "run",
      arguments: { operation: "discover", provider },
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
