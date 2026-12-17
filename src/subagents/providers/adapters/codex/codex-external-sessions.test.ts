import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  ExternalProviderSessionHolderUnknownError,
  ExternalProviderSessionNotHeldError,
} from "../../external/external-sessions.js";
import {
  CODEX_QUEUE_ARGUMENT_MAX_BYTES,
  CODEX_QUEUE_WINDOWS_ARGUMENT_MAX_CHARS,
  CodexExternalProviderSessions,
  codexQueueMessageLimitReason,
} from "./codex-external-sessions.js";
import { CodexSubagentAdapter } from "./codex.js";
import {
  codexWriterLockVersionGap,
  lockedInodes,
  systemCodexWriterLockInspector,
  type CodexWriterLockInspector,
} from "./codex-writer-lock.js";
import { createFakeCodex, type FakeCodexThread } from "./test-fixtures/fake-codex.js";

const root = await mkdtemp(join(tmpdir(), "forgerelay-codex-external-"));
after(() => rm(root, { recursive: true, force: true }));
const workspace = join(root, "work.space");
const codexHome = join(root, "codex-home");
await mkdir(join(workspace, "src"), { recursive: true });

const HELD_IDLE = "019a0000-0000-7000-8000-000000000001";
const HELD_BUSY = "019a0000-0000-7000-8000-000000000002";
const STORED = "019a0000-0000-7000-8000-000000000003";
const OUTSIDE = "019a0000-0000-7000-8000-000000000004";
const SIBLING = "019a0000-0000-7000-8000-000000000005";
const BROKEN = "019a0000-0000-7000-8000-000000000006";
const SUBAGENT = "019a0000-0000-7000-8000-000000000007";
const LATE_PAGE = "019a0000-0000-7000-8000-000000000008";

function threads(): FakeCodexThread[] {
  const fillers = Array.from({ length: 120 }, (_, index): FakeCodexThread => ({
    id: `019a0000-0000-7000-9000-${String(index).padStart(12, "0")}`,
    cwd: "/elsewhere",
    status: { type: "notLoaded" },
  }));
  return [
    { id: HELD_IDLE, cwd: workspace, status: { type: "idle" }, name: "held idle", source: "vscode" },
    {
      id: HELD_BUSY,
      cwd: join(workspace, "src"),
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
      source: "cli",
    },
    { id: STORED, cwd: workspace, status: { type: "notLoaded" }, source: "exec", createdAt: 1_765_000_100 },
    { id: OUTSIDE, cwd: "/elsewhere", status: { type: "idle" } },
    { id: SIBLING, cwd: `${workspace}-other`, status: { type: "notLoaded" } },
    { id: BROKEN, cwd: workspace, status: { type: "systemError" }, source: "appServer" },
    { id: SUBAGENT, cwd: workspace, status: { type: "notLoaded" }, source: "subAgent" },
    ...fillers,
    { id: LATE_PAGE, cwd: join(workspace, "src"), status: { type: "notLoaded" } },
  ];
}

const fake = await createFakeCodex(root, { CODEX_HOME: codexHome });
const lockTable: { platform: NodeJS.Platform; content: string | Error; reads: number } = {
  platform: "darwin",
  content: "",
  reads: 0,
};
const writerLocks: CodexWriterLockInspector = {
  get platform() {
    return lockTable.platform;
  },
  readLockTable: async () => {
    lockTable.reads++;
    if (lockTable.content instanceof Error) throw lockTable.content;
    return lockTable.content;
  },
  inode: systemCodexWriterLockInspector.inode,
};
const sessions = new CodexSubagentAdapter(undefined, fake.env, writerLocks).externalSessions;

async function writerLockFile(threadId: string): Promise<bigint> {
  const directory = join(codexHome, "thread-writer-locks");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${threadId}.lock`);
  await writeFile(path, "");
  return (await stat(path, { bigint: true })).ino;
}

function flockRecord(inode: bigint, pid = 4242): string {
  return `1: FLOCK  ADVISORY  WRITE ${pid} 08:30:${inode} 0 EOF`;
}

function useLockTable(platform: NodeJS.Platform, content: string | Error): void {
  Object.assign(lockTable, { platform, content, reads: 0 });
}

test("discover lists Workspace threads with holder state from the local app-server daemon", async () => {
  await fake.setState({ threads: threads(), loaded: [HELD_IDLE, HELD_BUSY, BROKEN] });
  await fake.clearCalls();

  const found = (await sessions.discover({ workspaceRoot: workspace })).sessions;

  assert.deepEqual(found, [
    { providerSessionId: HELD_IDLE, cwd: workspace, held: true, status: "idle", name: "held idle",
      startedAt: "2025-12-06T05:46:40.000Z" },
    { providerSessionId: HELD_BUSY, cwd: join(workspace, "src"), held: true, status: "busy",
      providerStatus: "active:waitingOnApproval", startedAt: "2025-12-06T05:46:40.000Z" },
    { providerSessionId: STORED, cwd: workspace, held: false, status: "unknown", providerStatus: "notLoaded",
      startedAt: "2025-12-06T05:48:20.000Z" },
    { providerSessionId: BROKEN, cwd: workspace, held: true, status: "unknown", providerStatus: "systemError",
      startedAt: "2025-12-06T05:46:40.000Z" },
    { providerSessionId: LATE_PAGE, cwd: join(workspace, "src"), held: false, status: "unknown",
      providerStatus: "notLoaded",
      startedAt: "2025-12-06T05:46:40.000Z" },
  ]);
  const calls = await fake.calls();
  assert.ok(calls.every((call) => call.argv.join(" ") === "app-server proxy"));
  assert.ok(calls.every((call) => call.codexHome === codexHome));
  const methods = calls.flatMap((call) => call.request ? [call.request.method] : []);
  assert.deepEqual(methods, ["initialize", "initialized", "thread/loaded/list", "thread/list", "thread/list"]);
  const listParams = calls.find((call) => call.request?.method === "thread/list")?.request?.params;
  assert.deepEqual(listParams, {
    limit: 100,
    useStateDbOnly: true,
    sourceKinds: ["cli", "vscode", "exec", "appServer"],
  });
});

test("a thread the daemon reports as loaded is held even when its listed status lags", async () => {
  await fake.setState({
    threads: [{ id: STORED, cwd: workspace, status: { type: "notLoaded" } }],
    loaded: [STORED],
  });
  const [observation] = (await sessions.discover({ workspaceRoot: workspace })).sessions;
  assert.deepEqual(
    { held: observation?.held, status: observation?.status, providerStatus: observation?.providerStatus },
    { held: true, status: "unknown", providerStatus: "notLoaded" },
  );
});

test("holder state comes from the loaded thread list and the thread status", async () => {
  await fake.setState({ threads: threads(), loaded: [HELD_IDLE, HELD_BUSY] });
  assert.deepEqual(await sessions.holderStatus({ providerSessionId: HELD_IDLE }), { held: true, status: "idle" });
  assert.deepEqual(await sessions.holderStatus({ providerSessionId: HELD_BUSY }), {
    held: true,
    status: "busy",
    providerStatus: "active:waitingOnApproval",
  });
  await assert.rejects(
    sessions.holderStatus({ providerSessionId: STORED }),
    (error) => error instanceof ExternalProviderSessionHolderUnknownError,
  );

  await fake.setState({ threads: threads(), loaded: [HELD_IDLE], readError: true });
  assert.deepEqual(await sessions.holderStatus({ providerSessionId: HELD_IDLE }), { held: true, status: "unknown" });
});

test("an unreachable app-server daemon makes holder state unknown", async () => {
  await fake.setState({
    threads: threads(),
    loaded: [],
    proxyError: "Error: failed to connect to socket at /codex-home/app-server-control/app-server-control.sock",
  });
  await assert.rejects(
    sessions.discover({ workspaceRoot: workspace }),
    (error: unknown) =>
      error instanceof ExternalProviderSessionHolderUnknownError && /failed to connect to socket/.test(error.message),
  );
  await assert.rejects(
    sessions.holderStatus({ providerSessionId: HELD_IDLE }),
    ExternalProviderSessionHolderUnknownError,
  );
  await fake.clearCalls();
  await assert.rejects(
    sessions.deliver({ providerSessionId: HELD_IDLE, message: "hello" }),
    ExternalProviderSessionHolderUnknownError,
  );
  assert.equal((await fake.calls()).some((call) => call.argv[0] === "queue"), false);
});

test("deliver queues the message on a held thread through codex queue", async () => {
  await fake.setState({ threads: threads(), loaded: [HELD_BUSY] });
  await fake.clearCalls();
  const message = "--resume\nsecond line with \"quotes\"";

  const result = await sessions.deliver({ providerSessionId: HELD_BUSY, message });

  assert.deepEqual(result, {
    outcome: "delivered",
    observed: { held: true, status: "busy", providerStatus: "active:waitingOnApproval" },
  });
  const queued = (await fake.calls()).filter((call) => call.argv[0] === "queue");
  assert.deepEqual(queued.map((call) => call.argv), [["queue", `--thread=${HELD_BUSY}`, `--message=${message}`]]);
  assert.equal(queued[0]?.codexHome, codexHome);
});

test("deliver refuses a thread that the daemon does not hold and never resumes it", async () => {
  await fake.setState({ threads: threads(), loaded: [] });
  await fake.clearCalls();
  await assert.rejects(
    sessions.deliver({ providerSessionId: STORED, message: "hello" }),
    ExternalProviderSessionNotHeldError,
  );
  const calls = await fake.calls();
  assert.equal(calls.some((call) => call.argv[0] === "queue" || call.argv.includes("resume")), false);
});

test("codex queue failures map to refused or unsupported with the provider reason", async () => {
  await fake.setState({
    threads: threads(),
    loaded: [HELD_IDLE],
    queue: {
      exitCode: 1,
      stderr: "WARNING: proceeding without PATH aliases\nError: No active session found matching 'x'.\n",
    },
  });
  assert.deepEqual(await sessions.deliver({ providerSessionId: HELD_IDLE, message: "hello" }), {
    outcome: "refused",
    reason: "No active session found matching 'x'.",
    observed: { held: true, status: "idle" },
  });

  await fake.setState({
    threads: threads(),
    loaded: [HELD_IDLE],
    queue: { exitCode: 2, stderr: "error: unexpected argument '--thread' found\n\nUsage: codex [OPTIONS] [PROMPT]\n" },
  });
  const unsupported = await sessions.deliver({ providerSessionId: HELD_IDLE, message: "hello" });
  assert.equal(unsupported.outcome, "unsupported");
  assert.match(unsupported.reason ?? "", /^error: unexpected argument '--thread' found/);

  await fake.setState({ threads: threads(), loaded: [HELD_IDLE], queue: { exitCode: 3 } });
  const silent = await sessions.deliver({ providerSessionId: HELD_IDLE, message: "hello" });
  assert.deepEqual([silent.outcome, silent.reason], ["refused", "codex queue exited with code 3."]);

  const missingCommand = new CodexExternalProviderSessions(
    undefined,
    { ...fake.env, CODEX_COMMAND: join(root, "missing-codex") },
    async (_options, use) => use({ request: async () => ({ data: [HELD_IDLE] }) }),
  );
  const notRunnable = await missingCommand.deliver({ providerSessionId: HELD_IDLE, message: "hello" });
  assert.equal(notRunnable.outcome, "unsupported");
  assert.match(notRunnable.reason ?? "", /^codex queue could not run: /);
});

test("messages above the command-line argument limit are unsupported before codex queue runs", async () => {
  await fake.setState({ threads: threads(), loaded: [HELD_IDLE] });
  await fake.clearCalls();
  const result = await sessions.deliver({
    providerSessionId: HELD_IDLE,
    message: "x".repeat(CODEX_QUEUE_ARGUMENT_MAX_BYTES),
  });
  assert.equal(result.outcome, "unsupported");
  assert.match(result.reason ?? "", /command-line argument limit/);
  assert.equal((await fake.calls()).some((call) => call.argv[0] === "queue"), false);

  assert.equal(codexQueueMessageLimitReason("x".repeat(CODEX_QUEUE_WINDOWS_ARGUMENT_MAX_CHARS), "linux"), undefined);
  assert.match(
    codexQueueMessageLimitReason("x".repeat(CODEX_QUEUE_WINDOWS_ARGUMENT_MAX_CHARS), "win32") ?? "",
    /on Windows/,
  );
});

test("an unloaded thread whose writer lock is held by another process is held", async () => {
  await fake.setState({ threads: threads(), loaded: [] });
  const inode = await writerLockFile(STORED);
  useLockTable("linux", [
    "1: POSIX  ADVISORY  WRITE 99 08:30:12 0 EOF",
    flockRecord(inode),
    `1: -> FLOCK  ADVISORY  WRITE 4343 08:30:${inode} 0 EOF`,
  ].join("\n"));
  assert.deepEqual(await sessions.holderStatus({ providerSessionId: STORED }), {
    held: true,
    status: "unknown",
    providerStatus: "writerLocked",
  });
  const discovered = (await sessions.discover({ workspaceRoot: workspace })).sessions;
  const stored = discovered.find((entry) => entry.providerSessionId === STORED);
  const late = discovered.find((entry) => entry.providerSessionId === LATE_PAGE);
  assert.deepEqual([stored?.held, stored?.status, stored?.providerStatus], [true, "unknown", "writerLocked"]);
  assert.deepEqual([late?.held, late?.status, late?.providerStatus], [false, "idle", "notLoaded"]);
});

test("an unloaded thread without a held writer lock is not held", async () => {
  await fake.setState({ threads: threads(), loaded: [] });
  const inode = await writerLockFile(STORED);
  useLockTable("linux", `1: FLOCK  ADVISORY  WRITE 4242 08:30:${inode + 1n} 0 EOF\n`);
  assert.deepEqual(
    await sessions.holderStatus({ providerSessionId: STORED }),
    { held: false, status: "idle", providerStatus: "notLoaded" },
  );
  assert.equal(lockTable.reads, 1);

  await rm(join(codexHome, "thread-writer-locks", `${STORED}.lock`));
  useLockTable("linux", new Error("must not be read"));
  assert.deepEqual(
    await sessions.holderStatus({ providerSessionId: STORED }),
    { held: false, status: "idle", providerStatus: "notLoaded" },
  );
  assert.equal(lockTable.reads, 0);
});

test("an unloaded thread whose writer lock cannot be inspected stays undeterminable", async () => {
  await fake.setState({ threads: threads(), loaded: [] });
  await writerLockFile(STORED);
  useLockTable("linux", Object.assign(new Error("EACCES: permission denied, open '/proc/locks'"), { code: "EACCES" }));
  await assert.rejects(
    sessions.holderStatus({ providerSessionId: STORED }),
    (error: unknown) =>
      error instanceof ExternalProviderSessionHolderUnknownError && /permission denied/.test(error.message),
  );
  const [stored] = (await sessions.discover({ workspaceRoot: workspace })).sessions
    .filter((entry) => entry.providerSessionId === STORED);
  assert.deepEqual([stored?.held, stored?.status, stored?.providerStatus], [false, "unknown", "notLoaded"]);

  useLockTable("win32", "");
  await assert.rejects(sessions.holderStatus({ providerSessionId: STORED }), ExternalProviderSessionHolderUnknownError);

  useLockTable("linux", "");
  const relativeHome = new CodexSubagentAdapter(undefined, { ...fake.env, CODEX_HOME: "relative/home" }, writerLocks)
    .externalSessions;
  await assert.rejects(
    relativeHome.holderStatus({ providerSessionId: STORED }),
    (error: unknown) => error instanceof ExternalProviderSessionHolderUnknownError && /CODEX_HOME/.test(error.message),
  );

  let calls = 0;
  const replaced = new CodexSubagentAdapter(undefined, fake.env, {
    platform: "linux",
    readLockTable: async () => "",
    inode: async () => BigInt(++calls),
  }).externalSessions;
  await assert.rejects(
    replaced.holderStatus({ providerSessionId: STORED }),
    (error: unknown) => error instanceof ExternalProviderSessionHolderUnknownError && /changed/.test(error.message),
  );
  useLockTable("darwin", "");
});

test("the lock table parser reads the inode of every lock record", () => {
  assert.deepEqual(
    [...lockedInodes([
      "1: FLOCK  ADVISORY  WRITE 2586828 08:30:68443973 0 EOF",
      "2: OFDLCK ADVISORY  READ  -1 00:05:1024 0 EOF",
      "2: -> FLOCK  ADVISORY  WRITE 77 fd:01:9 0 EOF",
      "garbage",
    ].join("\n"))],
    [68443973n, 1024n, 9n],
  );
});

test("the writer lock precheck requires a Codex CLI that locks every thread", async () => {
  await fake.setState({ threads: threads(), loaded: [] });
  const inode = await writerLockFile(STORED);
  useLockTable("linux", "");
  const versions = ["codex-cli 0.146.2\n", "not a version\n"];
  for (const version of versions) {
    const old = new CodexExternalProviderSessions(
      async (request) => {
        assert.deepEqual(request.args, ["--version"]);
        return { stdout: version, stderr: "", exitCode: 0 };
      },
      fake.env,
      undefined,
      writerLocks,
    );
    await assert.rejects(
      old.holderStatus({ providerSessionId: STORED }),
      (error: unknown) => error instanceof ExternalProviderSessionHolderUnknownError
        && /0\.146\.2 predates 0\.147\.0|could not be read/.test(error.message),
    );
  }
  assert.equal(lockTable.reads, 0);
  assert.equal(codexWriterLockVersionGap("codex-cli 0.147.0"), undefined);
  assert.equal(codexWriterLockVersionGap("codex-cli 1.0.0"), undefined);
  assert.match(codexWriterLockVersionGap("codex-cli 0.99.9") ?? "", /predates/);
  useLockTable("linux", `1: FLOCK  ADVISORY  WRITE 4242 08:30:${inode} 0 EOF\n`);
  assert.equal((await sessions.holderStatus({ providerSessionId: STORED })).held, true);
  useLockTable("darwin", "");
});
