import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { openDatabase } from "../../../../runtime/state/db/client.js";
import {
  ExternalProviderSessionHolderUnknownError,
  type ExternalProviderSessionCapability,
  type ExternalProviderSessionObservation,
  type ExternalProviderSessionStopResult,
} from "../../../providers/external/external-sessions.js";
import { activityEventsForTool, readActivityAuditSnapshot } from "../../mcp/activity-audit-test-support.js";
import {
  externalSessionServerFixture,
  openFixtureWorkspace,
  runSessionOperation,
  structured,
  text,
  type ExternalSessionServerFixture,
  type ToolResult,
} from "./server-test-fixture.js";

interface StopHarness {
  context: ExternalSessionServerFixture;
  workspaceId: string;
  stopCalls: string[];
}

function observation(providerSessionId: string, cwd: string, held: boolean): ExternalProviderSessionObservation {
  return { providerSessionId, cwd, held, status: held ? "busy" : "idle" };
}

async function harness(
  t: TestContext,
  setting: Record<string, string> | undefined,
  capability: (state: { project: string; stopCalls: string[] }) => ExternalProviderSessionCapability | undefined,
): Promise<StopHarness> {
  const state = { project: "", stopCalls: [] as string[] };
  const context = await externalSessionServerFixture(t, setting, (provider) =>
    provider === "claude" ? capability(state) : undefined
  );
  state.project = context.project;
  return { context, workspaceId: await openFixtureWorkspace(context), stopCalls: state.stopCalls };
}

function heldStoppable(result: ExternalProviderSessionStopResult) {
  return (state: { project: string; stopCalls: string[] }): ExternalProviderSessionCapability => ({
    discover: async () => ({
      sessions: [
        observation("background-session", state.project, true),
        observation("stored-session", state.project, false),
        observation("outside-session", "/elsewhere", true),
      ],
    }),
    stop: async (input) => {
      state.stopCalls.push(input.providerSessionId);
      return result;
    },
  });
}

function stopExternal(h: StopHarness, args: Record<string, unknown>): Promise<ToolResult> {
  return runSessionOperation(h.context.client, h.workspaceId, {
    operation: "stop_external",
    provider: "claude",
    providerSessionId: "background-session",
    ...args,
  }) as Promise<ToolResult>;
}

function errorCode(result: ToolResult): string {
  assert.equal(result.isError, true, text(result));
  return (structured(result).error as { code: string }).code;
}

test("stop_external requires the write level for the provider", async (t) => {
  for (const setting of [undefined, { claude: "off" }, { claude: "read" }]) {
    const h = await harness(t, setting, heldStoppable({ outcome: "stopped" }));
    const refused = await stopExternal(h, {});
    assert.equal(errorCode(refused), "subagent.external_session_disabled");
    assert.match((structured(refused).error as { message: string }).message, /requires access write/);
    assert.deepEqual(h.stopCalls, []);
  }
});

test("stop_external is unsupported when the provider declares no stop", async (t) => {
  const h = await harness(t, { claude: "write", codex: "write" }, (state) => ({
    discover: async () => ({ sessions: [observation("background-session", state.project, true)] }),
  }));
  assert.equal(errorCode(await stopExternal(h, {})), "subagent.external_session_unsupported");
  assert.equal(errorCode(await stopExternal(h, { provider: "codex" })), "subagent.external_session_unsupported");
});

test("stopping a stoppable held session reports the status observed afterwards", async (t) => {
  const h = await harness(
    t,
    { claude: "write" },
    heldStoppable({ outcome: "stopped", observed: { held: false, status: "idle" } }),
  );
  const stopped = await stopExternal(h, {});
  assert.equal(stopped.isError, undefined, text(stopped));
  assert.deepEqual(structured(stopped).result, {
    operation: "stop_external",
    provider: "claude",
    access: "write",
    providerSessionId: "background-session",
    outcome: "stopped",
    observed: { held: false, status: "idle" },
  });
  assert.deepEqual(h.stopCalls, ["background-session"]);
});

test("a held session without a public stop returns an explicit unsupported outcome", async (t) => {
  const h = await harness(
    t,
    { claude: "write" },
    heldStoppable({ outcome: "unsupported", reason: "only background sessions can be stopped" }),
  );
  const result = await stopExternal(h, {});
  assert.equal(result.isError, undefined, text(result));
  assert.deepEqual(structured(result).result, {
    operation: "stop_external",
    provider: "claude",
    access: "write",
    providerSessionId: "background-session",
    outcome: "unsupported",
    reason: "only background sessions can be stopped",
  });
});

test("stop_external refuses sessions outside the Workspace, not held, or of unknown holder state", async (t) => {
  const h = await harness(t, { claude: "write" }, heldStoppable({ outcome: "stopped" }));
  assert.equal(errorCode(await stopExternal(h, { providerSessionId: "outside-session" })),
    "subagent.external_session_not_found");
  assert.equal(errorCode(await stopExternal(h, { providerSessionId: "missing-session" })),
    "subagent.external_session_not_found");
  assert.equal(errorCode(await stopExternal(h, { providerSessionId: "stored-session" })),
    "subagent.external_session_not_held");
  assert.deepEqual(h.stopCalls, []);

  const unknown = await harness(t, { claude: "write" }, () => ({
    discover: async () => {
      throw new ExternalProviderSessionHolderUnknownError("listing failed");
    },
    stop: async () => ({ outcome: "stopped" }),
  }));
  assert.equal(errorCode(await stopExternal(unknown, {})), "subagent.external_session_holder_unknown");
});

test("stop_external does not collide with stop on a Subagent Session", async (t) => {
  const h = await harness(t, { claude: "write" }, heldStoppable({ outcome: "stopped" }));
  const sessionStop = await runSessionOperation(h.context.client, h.workspaceId, {
    operation: "stop",
    provider: "claude",
    providerSessionId: "background-session",
  }) as ToolResult;
  assert.equal(errorCode(sessionStop), "invalid_arguments");
  assert.deepEqual(h.stopCalls, []);
});

test("stop_external creates no Subagent Session and no Subagent Run", async (t) => {
  const h = await harness(t, { claude: "write" }, heldStoppable({ outcome: "stopped" }));
  const stopped = await stopExternal(h, {});
  assert.equal(stopped.isError, undefined, text(stopped));
  const result = structured(stopped).result as Record<string, unknown>;
  for (const key of ["session", "sessionId", "run", "runId", "activeRun", "latestRun"]) {
    assert.equal(key in result, false, key);
  }
  const listed = await runSessionOperation(h.context.client, h.workspaceId, { operation: "list" }) as ToolResult;
  assert.deepEqual((structured(listed).result as { sessions: unknown[] }).sessions, []);
  const database = openDatabase(h.context.stateDir);
  try {
    for (const table of ["local_agent_sessions", "subagent_run_events"]) {
      const row = database.sqlite.prepare(`select count(*) as count from ${table}`).get() as { count: number };
      assert.equal(row.count, 0, table);
    }
  } finally {
    database.close();
  }
});

test("each stop attempt is an Activity audit fact", async (t) => {
  const h = await harness(
    t,
    { claude: "write" },
    heldStoppable({ outcome: "stopped", observed: { held: false, status: "idle" } }),
  );
  assert.equal((await stopExternal(h, {})).isError, undefined);
  assert.equal((await stopExternal(h, { providerSessionId: "stored-session" })).isError, true);

  const events = activityEventsForTool(readActivityAuditSnapshot(h.context.stateDir, h.context.auditStore),
    "capability");
  const starts = events.flatMap((event) =>
    event.type === "started" && JSON.stringify(event.request).includes("\"operation\":\"stop_external\"")
      ? [event]
      : []
  );
  assert.equal(starts.length, 2);
  assert.match(JSON.stringify(starts[0]?.request), /"provider":"claude"/);
  assert.match(JSON.stringify(starts[0]?.request), /"providerSessionId":"background-session"/);
  const finished = events.filter((event) =>
    starts.some((start) => start.activityId === event.activityId) && event.type !== "started"
  );
  const succeeded = finished.find((event) => event.type === "succeeded");
  assert.ok(succeeded && succeeded.type === "succeeded");
  const audited = JSON.stringify(succeeded.result);
  assert.match(audited, /"operation":"stop_external"/);
  assert.match(audited, /"outcome":"stopped"/);
  assert.match(audited, /"observed":\{"held":false,"status":"idle"\}/);
  assert.match(JSON.stringify(finished), /subagent\.external_session_not_held/);
});
