import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ActivityAuditStore } from "../../../../activity/history/audit-store.js";
import { BashOutputStore } from "../../../../activity/history/bash-output-store.js";
import { HostTurnStore } from "../../../../activity/history/host-turn-store.js";
import { ActivityQueryService } from "../../../../activity/history/query-service.js";
import { ActivityLifecycle } from "../../../../activity/runtime/lifecycle.js";
import { CodeIntelligenceManager } from "../../../../lsp/runtime/manager.js";
import { ProcessManager } from "../../../../mcp/process/process-sessions.js";
import { loadConfig } from "../../../../runtime/config/config.js";
import { createMcpServer } from "../../../../server.js";
import { createReviewCheckpointManager } from "../../../../workspaces/review/review-checkpoints.js";
import { SqliteWorkspaceStore } from "../../../../workspaces/state/workspace-store.js";
import { WorkspaceRegistry } from "../../../../workspaces.js";
import type { ExternalProviderSessionPort } from "../external-sessions.js";
import type { SubagentProviderRunner } from "../../execution.js";

export interface ExternalSessionServerFixture {
  client: Client;
  auditStore: ActivityAuditStore;
  root: string;
  project: string;
  stateDir: string;
}

export type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

export async function externalSessionServerFixture(
  t: TestContext,
  externalProviderSessions: Record<string, string> | undefined,
  port: ExternalProviderSessionPort,
  providerRunner: SubagentProviderRunner = async () => {
    throw new Error("External Provider Session operations must not start a Subagent Run.");
  },
): Promise<ExternalSessionServerFixture> {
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
      subagentProviderRunner: providerRunner,
    },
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
  return { client, auditStore, root, project, stateDir };
}

export async function openFixtureWorkspace(context: ExternalSessionServerFixture): Promise<string> {
  const opened = await context.client.callTool({
    name: "open_workspace",
    arguments: { path: context.project },
    _meta: { "openai/session": "external-session-chat" },
  } as Parameters<Client["callTool"]>[0]);
  return String(structured(opened).workspaceId);
}

export function runSessionOperation(client: Client, workspaceId: string, args: Record<string, unknown>) {
  return client.callTool({
    name: "capability",
    arguments: { workspaceId, name: "subagent.session", action: "run", arguments: args },
  });
}

export function structured(result: ToolResult): Record<string, unknown> {
  assert.ok(result.structuredContent, text(result));
  return result.structuredContent as Record<string, unknown>;
}

export function text(result: ToolResult): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((entry) => (entry as { text?: unknown }).text)
    .filter((entry): entry is string => typeof entry === "string")
    .join("\n");
}
