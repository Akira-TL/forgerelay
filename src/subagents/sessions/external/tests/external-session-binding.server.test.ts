import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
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
import type { SubagentProvider } from "../../../profiles.js";
import type { SubagentRunInput, SubagentRunResult } from "../../../providers/contract.js";
import {
  ExternalProviderSessionHolderUnknownError,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionHolderState,
  type ExternalProviderSessionObservation,
} from "../../../providers/external/external-sessions.js";
import type { ExternalProviderSessionPort } from "../external-sessions.js";
import { SubagentSessionStore } from "../../store.js";
import { activityEventsForTool, readActivityAuditSnapshot } from "../../mcp/activity-audit-test-support.js";

const previousClaudeCommand = process.env.CLAUDE_COMMAND;
const previousCodexCommand = process.env.CODEX_COMMAND;
process.env.CLAUDE_COMMAND = process.execPath;
process.env.CODEX_COMMAND = process.execPath;
after(() => {
  if (previousClaudeCommand === undefined) delete process.env.CLAUDE_COMMAND;
  else process.env.CLAUDE_COMMAND = previousClaudeCommand;
  if (previousCodexCommand === undefined) delete process.env.CODEX_COMMAND;
  else process.env.CODEX_COMMAND = previousCodexCommand;
});

const EXTERNAL_ID = "11111111-2222-3333-4444-555555555555";

test("bind requires write access, a supporting provider and a known session inside the Workspace", async (t) => {
  const readOnly = await fixture(t, { claude: "read" });
  const readWorkspace = await openWorkspace(readOnly);
  const disabled = await bind(readOnly, readWorkspace, { provider: "claude", providerSessionId: EXTERNAL_ID });
  assert.equal(errorCode(disabled), "subagent.external_session_disabled");
  assert.match(errorMessage(disabled), /externalProviderSessions\.claude/);

  const context = await fixture(t, { claude: "write", codex: "write" });
  context.portFor = (provider) => provider === "codex" ? { discover: async () => ({ sessions: [] }) } : context.fake;
  const workspaceId = await openWorkspace(context);
  await mkdir(join(context.root, "outside"), { recursive: true });
  context.observations.push(
    observation("outside-session", join(context.root, "outside"), false),
    observation("held-session", context.project, true),
  );

  const unsupported = await bind(context, workspaceId, { provider: "codex", providerSessionId: "thread-1" });
  assert.equal(errorCode(unsupported), "subagent.external_session_unsupported");

  const unknown = await bind(context, workspaceId, { provider: "claude", providerSessionId: "missing" });
  assert.equal(errorCode(unknown), "subagent.external_session_not_found");
  const outside = await bind(context, workspaceId, { provider: "claude", providerSessionId: "outside-session" });
  assert.equal(errorCode(outside), "subagent.external_session_not_found");
  const held = await bind(context, workspaceId, { provider: "claude", providerSessionId: "held-session" });
  assert.equal(errorCode(held), "subagent.external_session_held");

  context.holderUnknown = true;
  context.observations.push(observation(EXTERNAL_ID, context.project, false));
  const undetermined = await bind(context, workspaceId, { provider: "claude", providerSessionId: EXTERNAL_ID });
  assert.equal(errorCode(undetermined), "subagent.external_session_holder_unknown");

  const mismatched = await bind(context, workspaceId, {
    provider: "claude",
    providerSessionId: EXTERNAL_ID,
    target: "codex",
  });
  assert.equal(errorCode(mismatched), "invalid_arguments");

  assert.equal(sessionCount(context.stateDir), 0);
  assert.equal(context.providerCalls.length, 0);
});

test("a bound session resumes the external ID with a stable ForgeRelay profile", async (t) => {
  const context = await fixture(t, { claude: "write" });
  await writeProfile(context.project, { provider: "claude", model: "model-v1", thinking: "high" });
  context.observations.push(observation(EXTERNAL_ID, context.project, false));
  const workspaceId = await openWorkspace(context);

  const bound = await bind(context, workspaceId, {
    provider: "claude",
    providerSessionId: EXTERNAL_ID,
    target: "reviewer",
  });
  assert.equal(bound.isError, undefined, text(bound));
  const result = structured(bound).result as {
    operation: string;
    provider: string;
    providerSessionId: string;
    session: Record<string, unknown>;
  };
  assert.equal(result.operation, "bind");
  assert.equal(result.providerSessionId, EXTERNAL_ID);
  assert.equal(result.session.status, "idle");
  assert.equal(result.session.profileName, "reviewer");
  assert.equal(result.session.provider, "claude");
  assert.equal(result.session.externalProviderSessionId, EXTERNAL_ID);
  assert.equal(result.session.resumable, true);
  const sessionId = String(result.session.id);
  assert.equal(context.providerCalls.length, 0);

  const again = await bind(context, workspaceId, { provider: "claude", providerSessionId: EXTERNAL_ID });
  assert.equal(errorCode(again), "subagent.external_session_already_bound");

  const listed = structured(await session(context, workspaceId, { operation: "list" })).result as {
    sessions: Array<Record<string, unknown>>;
  };
  assert.deepEqual(listed.sessions.map((entry) => [entry.id, entry.externalProviderSessionId]), [
    [sessionId, EXTERNAL_ID],
  ]);

  await writeProfile(context.project, { provider: "codex", model: "model-v2", thinking: "low" });
  const resumed = await session(context, workspaceId, { operation: "resume", sessionId, prompt: "continue" });
  assert.equal(resumed.isError, undefined, text(resumed));
  await waitForIdle(context.stateDir, sessionId);
  assert.equal(context.providerCalls.length, 1);
  const call = context.providerCalls[0]!;
  assert.equal(call.provider, "claude");
  assert.equal(call.input.providerSessionId, EXTERNAL_ID);
  assert.equal(call.input.prompt, "continue");
  assert.equal(call.input.writeMode, "allowed");
  assert.equal(call.input.model, "model-v1");
  assert.equal(call.input.thinking, "high");
  assert.deepEqual(context.holderChecks, [EXTERNAL_ID, EXTERNAL_ID]);

  const status = structured(await session(context, workspaceId, { operation: "status", sessionId })).result as {
    session: Record<string, unknown>;
    latestRun: { status: string };
  };
  assert.equal(status.latestRun.status, "succeeded");
  assert.equal(status.session.externalProviderSessionId, EXTERNAL_ID);
});

test("resume of a bound session that became held or undeterminable is refused and launches nothing", async (t) => {
  const context = await fixture(t, { claude: "write" });
  context.observations.push(observation(EXTERNAL_ID, context.project, false));
  const workspaceId = await openWorkspace(context);
  const sessionId = await bindSession(context, workspaceId);

  context.held = { held: true, status: "idle" };
  const held = await session(context, workspaceId, { operation: "resume", sessionId, prompt: "must not run" });
  assert.equal(held.isError, true);
  assert.equal(errorCode(held), "subagent.external_session_held");
  assert.notEqual(errorCode(held), "subagent.busy");

  context.held = { held: false, status: "idle" };
  context.holderUnknown = true;
  const unknown = await session(context, workspaceId, { operation: "resume", sessionId, prompt: "must not run" });
  assert.equal(errorCode(unknown), "subagent.external_session_holder_unknown");

  assert.equal(context.providerCalls.length, 0);
  const store = new SubagentSessionStore(context.stateDir);
  try {
    const record = store.get(sessionId);
    assert.equal(record?.status, "idle");
    assert.equal(record?.activeRun, undefined);
    assert.equal(record?.latestRun, undefined);
    assert.equal(record?.providerSessionId, EXTERNAL_ID);
  } finally {
    store.close();
  }

  context.holderUnknown = false;
  const released = await session(context, workspaceId, { operation: "resume", sessionId, prompt: "now free" });
  assert.equal(released.isError, undefined, text(released));
  await waitForIdle(context.stateDir, sessionId);
  assert.equal(context.providerCalls.length, 1);
});

test("an active ForgeRelay Run still reports subagent.busy without a holder check", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const context = await fixture(t, { claude: "write" }, async () => {
    await gate;
  });
  context.observations.push(observation(EXTERNAL_ID, context.project, false));
  const workspaceId = await openWorkspace(context);
  const sessionId = await bindSession(context, workspaceId);

  const first = await session(context, workspaceId, { operation: "resume", sessionId, prompt: "long" });
  assert.equal(first.isError, undefined, text(first));
  await eventually(() => context.providerCalls.length === 1);
  context.held = { held: true, status: "busy" };
  const checksBefore = context.holderChecks.length;
  const busy = await session(context, workspaceId, { operation: "resume", sessionId, prompt: "second" });
  assert.equal(errorCode(busy), "subagent.busy");
  assert.equal(context.holderChecks.length, checksBefore);
  release();
  await waitForIdle(context.stateDir, sessionId);
});

test("Sessions created by start are resumed without any holder check", async (t) => {
  const context = await fixture(t, { claude: "write" });
  const workspaceId = await openWorkspace(context);
  context.held = { held: true, status: "busy" };

  const started = await session(context, workspaceId, { operation: "start", target: "claude", prompt: "first" });
  assert.equal(started.isError, undefined, text(started));
  const sessionId = String((structured(started).result as { session: { id: string } }).session.id);
  await waitForIdle(context.stateDir, sessionId);
  const startedSession = (structured(started).result as { session: Record<string, unknown> }).session;
  assert.equal(startedSession.externalProviderSessionId, undefined);

  const resumed = await session(context, workspaceId, { operation: "resume", sessionId, prompt: "second" });
  assert.equal(resumed.isError, undefined, text(resumed));
  await waitForIdle(context.stateDir, sessionId);
  assert.equal(context.providerCalls.length, 2);
  assert.deepEqual(context.holderChecks, []);
});

test("a provider-made copy is not accepted as the bound session", async (t) => {
  const context = await fixture(t, { claude: "write" }, async () => "forked-copy-id");
  context.observations.push(observation(EXTERNAL_ID, context.project, false));
  const workspaceId = await openWorkspace(context);
  const sessionId = await bindSession(context, workspaceId);

  const resumed = await session(context, workspaceId, { operation: "resume", sessionId, prompt: "continue" });
  assert.equal(resumed.isError, undefined, text(resumed));
  await waitForIdle(context.stateDir, sessionId);
  const store = new SubagentSessionStore(context.stateDir);
  try {
    const record = store.get(sessionId);
    assert.equal(record?.latestRun?.status, "failed");
    assert.equal(record?.providerSessionId, EXTERNAL_ID);
  } finally {
    store.close();
  }
});

test("delete of a bound session removes only the ForgeRelay record", async (t) => {
  const context = await fixture(t, { claude: "write" });
  context.observations.push(observation(EXTERNAL_ID, context.project, false));
  const providerTranscript = join(context.root, "provider-store", `${EXTERNAL_ID}.jsonl`);
  await mkdir(join(context.root, "provider-store"), { recursive: true });
  await writeFile(providerTranscript, "{\"type\":\"user\"}\n");
  const workspaceId = await openWorkspace(context);
  const sessionId = await bindSession(context, workspaceId);
  const portCallsBefore = context.portCalls.length;

  const deleted = await session(context, workspaceId, { operation: "delete", sessionId });
  assert.equal(deleted.isError, undefined, text(deleted));
  assert.equal((structured(deleted).result as { deletedSessionId: string }).deletedSessionId, sessionId);
  assert.equal(sessionCount(context.stateDir), 0);
  assert.equal(context.portCalls.length, portCallsBefore);
  assert.equal(await readFile(providerTranscript, "utf8"), "{\"type\":\"user\"}\n");

  const rebound = await bind(context, workspaceId, { provider: "claude", providerSessionId: EXTERNAL_ID });
  assert.equal(rebound.isError, undefined, text(rebound));
});

test("bind and refusals are recorded as Activity audit facts", async (t) => {
  const context = await fixture(t, { claude: "write" });
  context.observations.push(observation(EXTERNAL_ID, context.project, false));
  const workspaceId = await openWorkspace(context);
  const sessionId = await bindSession(context, workspaceId);
  context.held = { held: true, status: "busy" };
  await session(context, workspaceId, { operation: "resume", sessionId, prompt: "refused" });

  const snapshot = readActivityAuditSnapshot(context.stateDir, context.auditStore);
  const events = activityEventsForTool(snapshot, "capability");
  const bindStart = startedWith(events, "bind");
  assert.ok(bindStart);
  assert.match(JSON.stringify(bindStart.request), new RegExp(`"providerSessionId":"${EXTERNAL_ID}"`));
  const bindDone = events.find((event) => event.activityId === bindStart.activityId && event.type === "succeeded");
  assert.ok(bindDone && bindDone.type === "succeeded");
  const bindResult = JSON.stringify(bindDone.result);
  assert.match(bindResult, /"operation":"bind"/);
  assert.match(bindResult, new RegExp(`"providerSessionId":"${EXTERNAL_ID}"`));
  assert.match(bindResult, new RegExp(`"id":"${sessionId}"`));

  const resumeStart = startedWith(events, "resume");
  assert.ok(resumeStart);
  const refused = events.filter((event) => event.activityId === resumeStart.activityId && event.type !== "started");
  assert.match(JSON.stringify(refused), /subagent\.external_session_held/);
});

function startedWith(events: ReturnType<typeof activityEventsForTool>, operation: string) {
  for (const event of events) {
    if (event.type !== "started") continue;
    if (JSON.stringify(event.request).includes(`"operation":"${operation}"`)) return event;
  }
  return undefined;
}

interface ProviderCall {
  provider: SubagentProvider;
  input: SubagentRunInput;
}

interface Fixture {
  client: Client;
  auditStore: ActivityAuditStore;
  root: string;
  project: string;
  stateDir: string;
  observations: ExternalProviderSessionObservation[];
  held: ExternalProviderSessionHolderState;
  holderUnknown: boolean;
  holderChecks: string[];
  portCalls: string[];
  providerCalls: ProviderCall[];
  fake: ExternalProviderSessionCapability;
  portFor: (provider: SubagentProvider) => ExternalProviderSessionCapability | undefined;
}

async function fixture(
  t: TestContext,
  externalProviderSessions: Record<string, string>,
  providerBehavior: (input: SubagentRunInput) => Promise<string | void> = async () => undefined,
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-external-binding-test-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const configDir = join(root, ".config");
  const stateDir = join(root, ".state");
  await mkdir(join(project, ".forgerelay", "subagents"), { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await writeFile(join(project, "AGENTS.md"), "project instructions\n");
  await writeFile(join(configDir, "config.json"), JSON.stringify({ externalProviderSessions }));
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

  const context = {
    root,
    project,
    stateDir,
    observations: [],
    held: { held: false, status: "idle" },
    holderUnknown: false,
    holderChecks: [],
    portCalls: [],
    providerCalls: [],
  } as unknown as Fixture;
  context.fake = {
    discover: async () => {
      context.portCalls.push("discover");
      if (context.holderUnknown) throw new ExternalProviderSessionHolderUnknownError("listing failed");
      return { sessions: context.observations };
    },
    holderStatus: async ({ providerSessionId }) => {
      context.portCalls.push("holderStatus");
      context.holderChecks.push(providerSessionId);
      if (context.holderUnknown) throw new ExternalProviderSessionHolderUnknownError("listing failed");
      return context.held;
    },
  };
  context.portFor = () => context.fake;
  const port: ExternalProviderSessionPort = (provider) => context.portFor(provider);
  const providerRunner = async (provider: SubagentProvider, input: SubagentRunInput): Promise<SubagentRunResult> => {
    context.providerCalls.push({ provider, input: { ...input } });
    const replacement = await providerBehavior(input);
    return {
      provider,
      providerSessionId: replacement ?? input.providerSessionId ?? "started-provider-session",
      finalResponse: `done:${input.prompt}`,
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
    { externalProviderSessionPort: port, subagentProviderRunner: providerRunner },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "forgerelay-external-binding-test-client", version: "1.0.0" });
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
  context.client = client;
  context.auditStore = auditStore;
  return context;
}

function observation(providerSessionId: string, cwd: string, held: boolean): ExternalProviderSessionObservation {
  return { providerSessionId, cwd, held, status: "idle" };
}

async function writeProfile(
  project: string,
  profile: { provider: string; model: string; thinking: string },
): Promise<void> {
  await writeFile(join(project, ".forgerelay", "subagents", "reviewer.md"), [
    "---",
    "name: reviewer",
    "description: Reviews project changes.",
    `provider: ${profile.provider}`,
    `model: ${profile.model}`,
    `thinking: ${profile.thinking}`,
    "---",
    "PROFILE BODY",
  ].join("\n"));
}

async function openWorkspace(context: Fixture): Promise<string> {
  const opened = await context.client.callTool({
    name: "open_workspace",
    arguments: { path: context.project },
    _meta: { "openai/session": "external-binding-chat" },
  } as Parameters<Client["callTool"]>[0]);
  return String(structured(opened).workspaceId);
}

async function bindSession(context: Fixture, workspaceId: string): Promise<string> {
  const bound = await bind(context, workspaceId, { provider: "claude", providerSessionId: EXTERNAL_ID });
  assert.equal(bound.isError, undefined, text(bound));
  return String((structured(bound).result as { session: { id: string } }).session.id);
}

function bind(context: Fixture, workspaceId: string, argumentsValue: Record<string, unknown>) {
  return session(context, workspaceId, { operation: "bind", ...argumentsValue });
}

function session(context: Fixture, workspaceId: string, argumentsValue: Record<string, unknown>) {
  return context.client.callTool({
    name: "capability",
    arguments: { workspaceId, name: "subagent.session", action: "run", arguments: argumentsValue },
  });
}

function sessionCount(stateDir: string): number {
  const store = new SubagentSessionStore(stateDir);
  try {
    return store.list().length;
  } finally {
    store.close();
  }
}

async function waitForIdle(stateDir: string, sessionId: string): Promise<void> {
  await eventually(() => {
    const store = new SubagentSessionStore(stateDir);
    try {
      return store.get(sessionId)?.status === "idle";
    } finally {
      store.close();
    }
  });
}

async function eventually(predicate: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition did not become true");
}

function structured(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.ok(result.structuredContent, text(result));
  return result.structuredContent as Record<string, unknown>;
}

function errorCode(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  return (structured(result).error as { code?: unknown } | undefined)?.code;
}

function errorMessage(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return String((structured(result).error as { message?: unknown } | undefined)?.message ?? "");
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((entry) => (entry as { text?: unknown }).text)
    .filter((entry): entry is string => typeof entry === "string")
    .join("\n");
}
