import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { openDatabase } from "../../../../runtime/state/db/client.js";
import type { SubagentProvider } from "../../../profiles.js";
import {
  ExternalProviderSessionUnsupportedError,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionRecord,
  type ExternalProviderSessionRecordEntry,
  type ExternalProviderSessionRecordInput,
} from "../../../providers/external/external-sessions.js";
import { activityEventsForTool, readActivityAuditSnapshot } from "../../mcp/activity-audit-test-support.js";
import type { ExternalProviderSessionPort } from "../external-sessions.js";
import { EXTERNAL_PROVIDER_SESSION_RECORD_BOUNDS } from "../operations/record.js";
import {
  externalSessionServerFixture,
  openFixtureWorkspace,
  runSessionOperation,
  structured,
  text,
  type ExternalSessionServerFixture,
  type ToolResult,
} from "./server-test-fixture.js";

const SECRET = "SECRET-TRANSCRIPT-TEXT";

interface RecordHarness {
  records: Map<string, ExternalProviderSessionRecord>;
  calls: Array<{ provider: SubagentProvider } & Omit<ExternalProviderSessionRecordInput, "signal">>;
  otherCalls: string[];
}

function harness(capabilityFor?: (provider: SubagentProvider) => ExternalProviderSessionCapability | undefined): {
  state: RecordHarness;
  port: ExternalProviderSessionPort;
} {
  const state: RecordHarness = { records: new Map(), calls: [], otherCalls: [] };
  const port: ExternalProviderSessionPort = (provider) => {
    if (capabilityFor) return capabilityFor(provider);
    return {
      discover: async () => {
        state.otherCalls.push("discover");
        return { sessions: [] };
      },
      holderStatus: async () => {
        state.otherCalls.push("holderStatus");
        return { held: true, status: "busy" };
      },
      deliver: async () => {
        state.otherCalls.push("deliver");
        return { outcome: "delivered" };
      },
      stop: async () => {
        state.otherCalls.push("stop");
        return { outcome: "stopped" };
      },
      readRecord: async (input) => {
        state.calls.push({ provider, providerSessionId: input.providerSessionId, maxEntries: input.maxEntries });
        const record = state.records.get(input.providerSessionId);
        if (!record) return undefined;
        return { ...record, entries: record.entries.slice(-input.maxEntries) };
      },
    };
  };
  return { state, port };
}

function record(
  providerSessionId: string,
  cwd: string,
  entries: ExternalProviderSessionRecordEntry[],
  extra: Partial<ExternalProviderSessionRecord> = {},
): ExternalProviderSessionRecord {
  return { providerSessionId, cwd, totalEntries: entries.length, entries, ...extra };
}

function conversation(count: number, textBytes = 32): ExternalProviderSessionRecordEntry[] {
  return Array.from({ length: count }, (_, index): ExternalProviderSessionRecordEntry => {
    const at = new Date(1_765_000_000_000 + index * 1000).toISOString();
    if (index % 3 === 1) {
      return { at, type: "tool_call", callId: `call_${index}`, name: "Bash", input: { command: `${SECRET} ${index}` } };
    }
    if (index % 3 === 2) {
      return { at, type: "tool_result", callId: `call_${index - 1}`, isError: false, output: `${SECRET} out` };
    }
    const body = `${SECRET} message ${index} `.padEnd(textBytes, "x");
    return { at, type: "message", role: index % 2 === 0 ? "user" : "assistant", text: body };
  });
}

async function read(context: ExternalSessionServerFixture, workspaceId: string, args: Record<string, unknown>) {
  return runSessionOperation(context.client, workspaceId, { operation: "read", provider: "claude", ...args });
}

test("read is refused at off and reported unsupported when the provider cannot read records", async (t) => {
  const { state, port } = harness();
  const context = await externalSessionServerFixture(t, undefined, port);
  const workspaceId = await openFixtureWorkspace(context);
  state.records.set("session-1", record("session-1", context.project, conversation(2)));

  const refused = await read(context, workspaceId, { providerSessionId: "session-1" });
  assert.equal(refused.isError, true);
  const error = structured(refused).error as { code: string; message: string };
  assert.equal(error.code, "subagent.external_session_disabled");
  assert.match(error.message, /externalProviderSessions\.claude/);
  assert.deepEqual(state.calls, []);

  const noReader = harness((provider) =>
    provider === "codex" ? { discover: async () => ({ sessions: [] }) } : undefined
  );
  const unsupportedContext = await externalSessionServerFixture(t, { codex: "write", claude: "read" }, noReader.port);
  const unsupportedWorkspace = await openFixtureWorkspace(unsupportedContext);
  for (const provider of ["codex", "claude"]) {
    const result = await read(unsupportedContext, unsupportedWorkspace, { provider, providerSessionId: "session-1" });
    assert.equal(result.isError, true, provider);
    assert.equal((structured(result).error as { code: string }).code, "subagent.external_session_unsupported");
  }
});

test("read and write levels return a bounded summary by default for held and not-held sessions", async (t) => {
  const { state, port } = harness();
  const context = await externalSessionServerFixture(t, { claude: "read", codex: "write" }, port);
  await mkdir(join(context.project, "src"), { recursive: true });
  const workspaceId = await openFixtureWorkspace(context);
  const entries = conversation(30, 4096);
  state.records.set("held-session", record("held-session", context.project, entries, {
    title: "Fix the parser",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  }));
  state.records.set("stored-session", record("stored-session", join(context.project, "src"), conversation(4)));

  const summary = await read(context, workspaceId, { providerSessionId: "held-session" });
  assert.equal(summary.isError, undefined, text(summary));
  const result = structured(summary).result as Record<string, unknown> & { entries: Array<Record<string, unknown>> };
  const bounds = EXTERNAL_PROVIDER_SESSION_RECORD_BOUNDS.summary;
  assert.equal(result.operation, "read");
  assert.equal(result.provider, "claude");
  assert.equal(result.access, "read");
  assert.equal(result.detail, "summary");
  assert.equal(result.providerSessionId, "held-session");
  assert.equal(result.cwd, context.project);
  assert.equal(result.title, "Fix the parser");
  assert.equal(result.createdAt, "2026-12-01T00:00:00.000Z");
  assert.equal(result.updatedAt, "2026-12-02T00:00:00.000Z");
  assert.equal(result.totalEntries, 30);
  assert.equal(result.entries.length, bounds.maxEntries);
  assert.equal(result.omittedEntries, 30 - bounds.maxEntries);
  assert.deepEqual(result.bounds, { maxEntries: bounds.maxEntries, maxBytes: bounds.maxBytes });
  assert.ok(Buffer.byteLength(JSON.stringify(result.entries)) <= bounds.maxBytes);
  assert.equal(result.entries.at(-1)?.at, entries.at(-1)?.at);
  const message = result.entries.find((entry) => entry.type === "message");
  assert.equal(message?.truncated, true);
  assert.equal(Buffer.byteLength(String(message?.text)), bounds.maxEntryTextBytes);
  const call = result.entries.find((entry) => entry.type === "tool_call");
  assert.deepEqual(Object.keys(call ?? {}).sort(), ["at", "callId", "name", "type"]);
  const toolResult = result.entries.find((entry) => entry.type === "tool_result");
  assert.deepEqual(Object.keys(toolResult ?? {}).sort(), ["at", "callId", "isError", "type"]);
  assert.deepEqual(state.calls[0], { provider: "claude", providerSessionId: "held-session", maxEntries: 20 });

  const stored = await read(context, workspaceId, { provider: "codex", providerSessionId: "stored-session" });
  assert.equal(stored.isError, undefined, text(stored));
  const storedResult = structured(stored).result as { access: string; totalEntries: number; omittedEntries: number };
  assert.equal(storedResult.access, "write");
  assert.equal(storedResult.totalEntries, 4);
  assert.equal(storedResult.omittedEntries, 0);

  assert.deepEqual(state.otherCalls, []);
  const listed = await runSessionOperation(context.client, workspaceId, { operation: "list" });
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

test("full detail is explicit, normalized, and bounded by total size", async (t) => {
  const { state, port } = harness();
  const context = await externalSessionServerFixture(t, { claude: "read" }, port);
  const workspaceId = await openFixtureWorkspace(context);
  const entries = conversation(240, 7000);
  entries.push({
    at: "2026-12-17T00:00:00.000Z",
    type: "tool_call",
    name: "Edit",
    input: { when: new Date("2026-12-17T00:00:00.000Z"), skip: () => 1, path: "src/a.ts" },
  });
  state.records.set("long-session", record("long-session", context.project, entries));

  const full = await read(context, workspaceId, { providerSessionId: "long-session", detail: "full" });
  assert.equal(full.isError, undefined, text(full));
  const result = structured(full).result as {
    detail: string;
    totalEntries: number;
    omittedEntries: number;
    bounds: { maxEntries: number; maxBytes: number };
    entries: Array<Record<string, unknown>>;
  };
  const bounds = EXTERNAL_PROVIDER_SESSION_RECORD_BOUNDS.full;
  assert.equal(result.detail, "full");
  assert.deepEqual(result.bounds, { maxEntries: bounds.maxEntries, maxBytes: bounds.maxBytes });
  assert.equal(result.totalEntries, 241);
  assert.ok(result.entries.length > 0 && result.entries.length < 241);
  assert.equal(result.omittedEntries, 241 - result.entries.length);
  assert.ok(Buffer.byteLength(JSON.stringify(result.entries)) <= bounds.maxBytes);
  assert.deepEqual(result.entries.at(-1), {
    at: "2026-12-17T00:00:00.000Z",
    type: "tool_call",
    name: "Edit",
    input: { when: "2026-12-17T00:00:00.000Z", path: "src/a.ts" },
  });
  const call = result.entries.find((entry) => entry.type === "tool_call" && entry.name === "Bash");
  assert.match(JSON.stringify(call?.input), new RegExp(SECRET));
  const message = result.entries.find((entry) => entry.type === "message");
  assert.equal(Buffer.byteLength(String(message?.text)), 7000);
  assert.equal(message?.truncated, undefined);
  assert.equal(state.calls[0]?.maxEntries, bounds.maxEntries);
});

test("sessions outside the Workspace or unknown to the provider are not found", async (t) => {
  const { state, port } = harness();
  const context = await externalSessionServerFixture(t, { claude: "read" }, port);
  await mkdir(join(context.root, "project-sibling"), { recursive: true });
  state.records.set("sibling", record("sibling", join(context.root, "project-sibling"), conversation(3)));
  const workspaceId = await openFixtureWorkspace(context);

  for (const providerSessionId of ["sibling", "missing"]) {
    const result = await read(context, workspaceId, { providerSessionId });
    assert.equal(result.isError, true, providerSessionId);
    const error = structured(result).error as { code: string; message: string };
    assert.equal(error.code, "subagent.external_session_not_found");
    assert.doesNotMatch(error.message, new RegExp(SECRET));
    assert.doesNotMatch(error.message, /project-sibling/);
  }
});

test("each read is an Activity audit fact without the provider record content", async (t) => {
  const { state, port } = harness();
  const context = await externalSessionServerFixture(t, { claude: "read" }, port);
  const workspaceId = await openFixtureWorkspace(context);
  state.records.set("audited", record("audited", context.project, conversation(25), { title: `${SECRET} title` }));

  assert.equal((await read(context, workspaceId, { providerSessionId: "audited" })).isError, undefined);
  assert.equal((await read(context, workspaceId, { providerSessionId: "audited", detail: "full" })).isError, undefined);
  assert.equal((await read(context, workspaceId, { provider: "codex", providerSessionId: "audited" })).isError, true);

  const snapshot = readActivityAuditSnapshot(context.stateDir, context.auditStore);
  assert.doesNotMatch(JSON.stringify(snapshot), new RegExp(SECRET));
  const events = activityEventsForTool(snapshot, "capability");
  const starts = events.flatMap((event) =>
    event.type === "started" && JSON.stringify(event.request).includes("\"operation\":\"read\"") ? [event] : []
  );
  assert.equal(starts.length, 3);
  assert.match(JSON.stringify(starts[0]?.request), /"providerSessionId":"audited"/);
  assert.match(JSON.stringify(starts[1]?.request), /"detail":"full"/);
  const finished = events.filter((event) =>
    starts.some((start) => start.activityId === event.activityId) && event.type !== "started"
  );
  const succeeded = finished.filter((event) => event.type === "succeeded");
  assert.equal(succeeded.length, 2);
  assert.deepEqual(succeeded[0]?.type === "succeeded" ? succeeded[0].result : undefined, {
    name: "subagent.session",
    action: "run",
    result: {
      operation: "read",
      provider: "claude",
      access: "read",
      providerSessionId: "audited",
      detail: "summary",
      totalEntries: 25,
      returnedEntries: 20,
      omittedEntries: 5,
    },
  });
  assert.match(JSON.stringify(finished), /subagent\.external_session_disabled/);
});

const REASON = "the optional reader package is not installed";
const HELD_ID = "11111111-1111-4111-8111-111111111111";
const UNHELD_ID = "33333333-3333-4333-8333-333333333333";

interface Calls {
  delivered: string[];
  stopped: string[];
  records: string[];
}

function partialCapability(project: () => string, calls: Calls): ExternalProviderSessionCapability {
  return {
    discover: async () => ({
      sessions: [{ providerSessionId: HELD_ID, cwd: project(), held: true, status: "busy" }],
      incomplete: { reason: `sessions that are not held cannot be listed: ${REASON}` },
    }),
    holderStatus: async ({ providerSessionId }) =>
      providerSessionId === HELD_ID ? { held: true, status: "busy" } : { held: false, status: "idle" },
    deliver: async ({ providerSessionId }) => {
      calls.delivered.push(providerSessionId);
      return { outcome: "delivered" };
    },
    stop: async ({ providerSessionId }) => {
      calls.stopped.push(providerSessionId);
      return { outcome: "stopped" };
    },
    readRecord: async ({ providerSessionId }) => {
      calls.records.push(providerSessionId);
      throw new ExternalProviderSessionUnsupportedError(`session records cannot be read: ${REASON}`);
    },
  };
}

async function partialFixture(t: Parameters<typeof externalSessionServerFixture>[0]) {
  const calls: Calls = { delivered: [], stopped: [], records: [] };
  let project = "";
  const capability = partialCapability(() => project, calls);
  const context = await externalSessionServerFixture(t, { claude: "write" }, (provider) =>
    provider === "claude" ? capability : undefined
  );
  project = context.project;
  const workspaceId = await openFixtureWorkspace(context);
  const run = (args: Record<string, unknown>) =>
    runSessionOperation(context.client, workspaceId, { provider: "claude", ...args });
  return { calls, run };
}

function errorOf(result: ToolResult): { code: string; message: string } {
  assert.equal(result.isError, true, text(result));
  return structured(result).error as { code: string; message: string };
}

test("discover marks an incomplete listing and still returns the held sessions", async (t) => {
  const { run } = await partialFixture(t);
  const result = await run({ operation: "discover" });
  assert.equal(result.isError, undefined, text(result));
  const discovered = structured(result).result as {
    sessions: Array<{ providerSessionId: string; held: boolean }>;
    incomplete?: { reason: string };
  };
  assert.deepEqual(discovered.sessions.map((entry) => [entry.providerSessionId, entry.held]), [[HELD_ID, true]]);
  assert.deepEqual(discovered.incomplete, { reason: `sessions that are not held cannot be listed: ${REASON}` });
});

test("read reports unsupported with the provider reason instead of not found", async (t) => {
  const { calls, run } = await partialFixture(t);
  for (const providerSessionId of [HELD_ID, UNHELD_ID]) {
    const error = errorOf(await run({ operation: "read", providerSessionId }));
    assert.equal(error.code, "subagent.external_session_unsupported");
    assert.ok(error.message.includes(REASON), error.message);
  }
  assert.deepEqual(calls.records, [HELD_ID, UNHELD_ID]);
});

test("bind reports an unlisted session as unsupported and still refuses a held session", async (t) => {
  const { run } = await partialFixture(t);
  const unheld = errorOf(await run({ operation: "bind", providerSessionId: UNHELD_ID }));
  assert.equal(unheld.code, "subagent.external_session_unsupported");
  assert.ok(unheld.message.includes(REASON), unheld.message);
  assert.match(unheld.message, /cannot be bound/);

  const held = errorOf(await run({ operation: "bind", providerSessionId: HELD_ID }));
  assert.equal(held.code, "subagent.external_session_held");
});

test("deliver and stop_external keep working for held sessions and report unlisted ones as not held", async (t) => {
  const { calls, run } = await partialFixture(t);
  const delivered = await run({ operation: "deliver", providerSessionId: HELD_ID, message: "hello" });
  assert.equal(delivered.isError, undefined, text(delivered));
  assert.equal((structured(delivered).result as { outcome: string }).outcome, "delivered");
  const stopped = await run({ operation: "stop_external", providerSessionId: HELD_ID });
  assert.equal(stopped.isError, undefined, text(stopped));
  assert.equal((structured(stopped).result as { outcome: string }).outcome, "stopped");

  for (const args of [{ operation: "deliver", message: "hello" }, { operation: "stop_external" }]) {
    const error = errorOf(await run({ ...args, providerSessionId: UNHELD_ID }));
    assert.equal(error.code, "subagent.external_session_not_held", args.operation);
  }
  assert.deepEqual(calls.delivered, [HELD_ID]);
  assert.deepEqual(calls.stopped, [HELD_ID]);
});
