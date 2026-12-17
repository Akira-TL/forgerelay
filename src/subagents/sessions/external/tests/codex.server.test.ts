import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { CodexSubagentAdapter } from "../../../providers/adapters/codex/codex.js";
import {
  systemCodexWriterLockInspector,
  type CodexWriterLockInspector,
} from "../../../providers/adapters/codex/codex-writer-lock.js";
import {
  createFakeCodex,
  type FakeCodexState,
} from "../../../providers/adapters/codex/test-fixtures/fake-codex.js";
import { SubagentSessionStore, type SubagentSession } from "../../store.js";
import {
  externalSessionServerFixture,
  openFixtureWorkspace,
  runSessionOperation,
  structured,
  text,
  type ExternalSessionServerFixture,
  type ToolResult,
} from "./server-test-fixture.js";

const HELD = "019a0000-0000-7000-8000-0000000000a1";
const STORED = "019a0000-0000-7000-8000-0000000000a2";
const OUTSIDE = "019a0000-0000-7000-8000-0000000000a3";

const fakeRoot = await mkdtemp(join(tmpdir(), "forgerelay-codex-server-"));
const codexHome = join(fakeRoot, "codex-home");
const fake = await createFakeCodex(fakeRoot, { CODEX_HOME: codexHome });
const lockTable: { content: string | Error } = { content: new Error("EACCES: permission denied, open '/proc/locks'") };
const writerLocks: CodexWriterLockInspector = {
  platform: "linux",
  readLockTable: async () => {
    if (lockTable.content instanceof Error) throw lockTable.content;
    return lockTable.content;
  },
  inode: systemCodexWriterLockInspector.inode,
};
const previousCodexCommand = process.env.CODEX_COMMAND;
process.env.CODEX_COMMAND = fake.command;
after(async () => {
  if (previousCodexCommand === undefined) delete process.env.CODEX_COMMAND;
  else process.env.CODEX_COMMAND = previousCodexCommand;
  await rm(fakeRoot, { recursive: true, force: true });
});

test("Codex discovery is gated and reports daemon and writer-lock holder state for Workspace threads", async (t) => {
  const off = await codexFixture(t, undefined);
  const offWorkspace = await openFixtureWorkspace(off);
  const refused = await runSessionOperation(off.client, offWorkspace, { operation: "discover", provider: "codex" });
  assert.equal(errorCode(refused), "subagent.external_session_disabled");

  const context = await codexFixture(t, { codex: "read" });
  await mkdir(join(context.project, "src"), { recursive: true });
  await threads(context, [HELD]);
  const workspaceId = await openFixtureWorkspace(context);
  const discovered = await runSessionOperation(context.client, workspaceId, {
    operation: "discover",
    provider: "codex",
  });
  assert.equal(discovered.isError, undefined, text(discovered));
  const result = structured(discovered).result as { sessions: Array<Record<string, unknown>> };
  assert.deepEqual(result.sessions.map((entry) => [entry.providerSessionId, entry.held, entry.status]), [
    [HELD, true, "busy"],
    [STORED, false, "idle"],
  ]);

  await fake.setState({ threads: [], loaded: [], proxyError: "Error: failed to connect to socket" });
  const unknown = await runSessionOperation(context.client, workspaceId, { operation: "discover", provider: "codex" });
  assert.equal(errorCode(unknown), "subagent.external_session_holder_unknown");
});

test("Codex delivery queues to held threads and reports provider refusals", async (t) => {
  const context = await codexFixture(t, { codex: "write" });
  await threads(context, [HELD]);
  const workspaceId = await openFixtureWorkspace(context);
  await fake.clearCalls();

  const delivered = await deliver(context, workspaceId, HELD, "please run the checks");
  assert.equal(delivered.isError, undefined, text(delivered));
  assert.deepEqual(structured(delivered).result, {
    operation: "deliver",
    provider: "codex",
    access: "write",
    providerSessionId: HELD,
    outcome: "delivered",
    observed: { held: true, status: "busy" },
  });
  const queued = (await fake.calls()).filter((call) => call.argv[0] === "queue").map((call) => call.argv);
  assert.deepEqual(queued, [["queue", `--thread=${HELD}`, "--message=please run the checks"]]);

  const notHeld = await deliver(context, workspaceId, STORED, "hello");
  assert.equal(errorCode(notHeld), "subagent.external_session_not_held");

  await threads(context, [HELD], { queue: { exitCode: 1, stderr: "Error: thread/queue/add failed: queue is full\n" } });
  const refusedResult = await deliver(context, workspaceId, HELD, "hello");
  assert.equal(refusedResult.isError, undefined, text(refusedResult));
  assert.deepEqual(
    pick(structured(refusedResult).result, ["outcome", "reason"]),
    { outcome: "refused", reason: "thread/queue/add failed: queue is full" },
  );
  const queueCalls = (await fake.calls()).filter((call) => call.argv[0] === "queue");
  assert.equal(queueCalls.length, 2);
  assert.equal((await fake.calls()).some((call) => call.argv.includes("resume")), false);
});

test("Codex bind follows the daemon and the thread writer lock and refuses when neither can decide", async (t) => {
  const context = await codexFixture(t, { codex: "write" });
  await threads(context, [HELD]);
  const workspaceId = await openFixtureWorkspace(context);
  await fake.clearCalls();
  const inode = await writerLockFile(STORED);

  const heldBind = await bind(context, workspaceId, HELD);
  assert.equal(errorCode(heldBind), "subagent.external_session_held");

  lockTable.content = new Error("EACCES: permission denied, open '/proc/locks'");
  const unknownBind = await bind(context, workspaceId, STORED);
  assert.equal(errorCode(unknownBind), "subagent.external_session_holder_unknown");
  assert.match(text(unknownBind), /permission denied/);

  lockTable.content = `1: FLOCK  ADVISORY  WRITE 4242 08:30:${inode} 0 EOF\n`;
  const lockedBind = await bind(context, workspaceId, STORED);
  assert.equal(errorCode(lockedBind), "subagent.external_session_held");

  lockTable.content = "";
  const freeBind = await bind(context, workspaceId, STORED);
  assert.equal(freeBind.isError, undefined, text(freeBind));
  const session = (structured(freeBind).result as { session: Record<string, unknown> }).session;
  assert.equal(session.externalProviderSessionId, STORED);
  assert.equal(session.status, "idle");
  assert.equal((await fake.calls()).some((call) => call.argv[0] === "exec"), false);
});

test("a bound Codex thread that another writer holds at execution time reports held and keeps its id", async (t) => {
  const context = await codexFixture(t, { codex: "write" });
  await threads(context, [HELD]);
  const workspaceId = await openFixtureWorkspace(context);
  lockTable.content = "";
  const bound = await bind(context, workspaceId, STORED);
  assert.equal(bound.isError, undefined, text(bound));
  const sessionId = String((structured(bound).result as { session: { id: string } }).session.id);

  await threads(context, [HELD], {
    exec: {
      exitCode: 1,
      stderr: [
        `ERROR codex_core::session: Failed to create session: thread-store conflict: thread ${STORED} already `
          + "has an active writer",
        `Error: thread/resume: thread/resume failed: thread ${STORED} already has an active writer (code -32600)`,
        "",
      ].join("\n"),
    },
  });
  await fake.clearCalls();
  const resumed = await runSessionOperation(context.client, workspaceId, {
    operation: "resume",
    sessionId,
    prompt: "continue",
  });
  assert.equal(resumed.isError, undefined, text(resumed));
  const record = await settledSession(context.stateDir, sessionId);
  assert.equal(record.latestRun?.status, "failed");
  assert.equal(record.providerSessionId, STORED);
  assert.equal(record.externalProviderSession, true);
  const execCalls = (await fake.calls()).filter((call) => call.argv[0] === "exec");
  assert.deepEqual(execCalls.map((call) => call.argv.slice(-2)), [["resume", STORED]]);

  const status = await runSessionOperation(context.client, workspaceId, { operation: "status", sessionId });
  const heldReport = `subagent\\.external_session_held: Codex refused to resume thread ${STORED}`;
  assert.match(text(status), new RegExp(`Run \\S+ failed\\.\\n${heldReport}`));
  assert.doesNotMatch(text(status), /Codex returned an error|different session id/);

  await threads(context, [HELD]);
  const again = await runSessionOperation(context.client, workspaceId, {
    operation: "resume",
    sessionId,
    prompt: "continue",
  });
  assert.equal(again.isError, undefined, text(again));
  assert.equal((await settledSession(context.stateDir, sessionId)).latestRun?.status, "succeeded");
});

async function settledSession(stateDir: string, sessionId: string): Promise<SubagentSession> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const store = new SubagentSessionStore(stateDir);
    try {
      const record = store.get(sessionId);
      if (record && record.status === "idle" && record.latestRun) return record;
    } finally {
      store.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`Subagent Session ${sessionId} did not settle.`);
}

async function codexFixture(
  t: TestContext,
  setting: Record<string, string> | undefined,
): Promise<ExternalSessionServerFixture> {
  const adapter = new CodexSubagentAdapter(undefined, fake.env, writerLocks);
  return externalSessionServerFixture(
    t,
    setting,
    (provider) => provider === "codex" ? adapter.externalSessions : undefined,
    (provider, input) => {
      assert.equal(provider, "codex");
      return adapter.run(input);
    },
  );
}

async function writerLockFile(threadId: string): Promise<bigint> {
  const directory = join(codexHome, "thread-writer-locks");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${threadId}.lock`);
  await writeFile(path, "");
  return (await stat(path, { bigint: true })).ino;
}

function bind(context: ExternalSessionServerFixture, workspaceId: string, providerSessionId: string) {
  return runSessionOperation(context.client, workspaceId, { operation: "bind", provider: "codex", providerSessionId });
}

async function threads(
  context: ExternalSessionServerFixture,
  loaded: string[],
  extra: Pick<FakeCodexState, "queue" | "exec"> = {},
): Promise<void> {
  await fake.setState({
    threads: [
      { id: HELD, cwd: join(context.project, "src"), status: { type: "active" } },
      { id: STORED, cwd: context.project, status: { type: loaded.includes(STORED) ? "idle" : "notLoaded" } },
      { id: OUTSIDE, cwd: join(context.root, "outside"), status: { type: "idle" } },
    ],
    loaded,
    ...extra,
  });
}

function deliver(
  context: ExternalSessionServerFixture,
  workspaceId: string,
  providerSessionId: string,
  message: string,
) {
  return runSessionOperation(context.client, workspaceId, {
    operation: "deliver",
    provider: "codex",
    providerSessionId,
    message,
  });
}

function errorCode(result: ToolResult): unknown {
  return (structured(result).error as { code?: unknown } | undefined)?.code;
}

function pick(value: unknown, keys: string[]): Record<string, unknown> {
  const record = value as Record<string, unknown>;
  return Object.fromEntries(keys.map((key) => [key, record[key]]));
}

