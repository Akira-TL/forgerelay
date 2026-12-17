import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalProviderSessionHolderUnknownError } from "../../external/external-sessions.js";
import {
  ClaudeExternalProviderSessions,
  parseClaudeAgentsJson,
} from "./claude-external-sessions.js";
import { ClaudeSubagentAdapter } from "./claude.js";
import { writeClaudeSessionFixture } from "./test-fixtures/claude-session-store.js";

const root = await mkdtemp(join(tmpdir(), "forgerelay-claude-external-"));
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
try {
  const workspace = join(root, "work.space");
  const claudeConfig = join(root, "claude-config");
  const argsFile = join(root, "args.json");
  const outputFile = join(root, "agents.json");
  const fakeClaude = join(root, "fake-claude.mjs");
  await mkdir(workspace, { recursive: true });
  await writeFile(fakeClaude, [
    `#!${process.execPath}`,
    "import { readFileSync, writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));`,
    `const output = readFileSync(${JSON.stringify(outputFile)}, 'utf8');`,
    "if (output.startsWith('FAIL')) { process.stderr.write('agents unavailable'); process.exit(3); }",
    "process.stdout.write(output);",
  ].join("\n"));
  await chmod(fakeClaude, 0o755);

  const heldId = "11111111-1111-4111-8111-111111111111";
  const busyId = "22222222-2222-4222-8222-222222222222";
  const storedId = "33333333-3333-4333-8333-333333333333";
  const storedSubId = "55555555-5555-4555-8555-555555555555";
  const collidingId = "66666666-6666-4666-8666-666666666666";
  const siblingId = "77777777-7777-4777-8777-777777777777";
  const relocatedId = "88888888-8888-4888-8888-888888888888";
  await writeFile(outputFile, JSON.stringify([
    {
      pid: 101,
      cwd: workspace,
      kind: "interactive",
      startedAt: 1_765_000_000_000,
      sessionId: heldId,
      name: "held idle",
      status: "idle",
    },
    {
      pid: 102,
      cwd: join(workspace, "src"),
      kind: "background",
      startedAt: 1_765_000_000_500,
      sessionId: busyId,
      name: "held busy",
      status: "busy",
    },
    {
      pid: 103,
      cwd: "/elsewhere",
      kind: "interactive",
      sessionId: "44444444-4444-4444-8444-444444444444",
      status: "blocked",
    },
    { pid: 104, kind: "interactive", status: "idle" },
  ]));

  await writeClaudeSessionFixture(claudeConfig, { sessionId: heldId, cwd: workspace });
  await writeClaudeSessionFixture(claudeConfig, {
    sessionId: storedId,
    cwd: workspace,
    customTitle: "stored root",
    startedAt: 1_765_000_001_000,
  });
  await writeClaudeSessionFixture(claudeConfig, {
    sessionId: storedSubId,
    cwd: join(workspace, "packages", "core"),
    startedAt: 1_765_000_002_000,
    messages: [
      { role: "user", content: "Fix the parser" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Looking at the parser." },
          { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "1 failing" }] }],
      },
      { role: "assistant", content: [{ type: "text", text: "One test fails." }] },
    ],
  });
  await writeClaudeSessionFixture(claudeConfig, { sessionId: collidingId, cwd: join(root, "work", "space") });
  await writeClaudeSessionFixture(claudeConfig, { sessionId: siblingId, cwd: `${workspace}-sibling` });
  await writeClaudeSessionFixture(claudeConfig, {
    sessionId: relocatedId,
    cwd: join(workspace, "deep"),
    projectDirectoryName: "unrelated-project-directory-name",
    startedAt: 1_765_000_003_000,
  });
  await mkdir(join(claudeConfig, "projects", "memory-only", "memory"), { recursive: true });
  await writeFile(join(claudeConfig, "projects", "memory-only", "not-a-session.jsonl"), "");

  process.env.CLAUDE_CONFIG_DIR = claudeConfig;

  const env = { ...process.env, CLAUDE_COMMAND: fakeClaude, CLAUDE_CONFIG_DIR: claudeConfig, CLAUDECODE: "1" };
  const adapter = new ClaudeSubagentAdapter(undefined, env);
  assert.ok(adapter.externalSessions.discover);
  assert.ok(adapter.externalSessions.holderStatus);

  const discovered = await adapter.externalSessions.discover({ workspaceRoot: workspace });
  assert.deepEqual(JSON.parse(await readFile(argsFile, "utf8")), ["agents", "--json"]);
  const heldObservations = discovered.filter((entry) => entry.held);
  const storedObservations = discovered
    .filter((entry) => !entry.held)
    .sort((left, right) => left.providerSessionId.localeCompare(right.providerSessionId));
  assert.deepEqual(heldObservations, [
    {
      providerSessionId: heldId,
      cwd: workspace,
      held: true,
      status: "idle",
      providerStatus: "idle",
      name: "held idle",
      startedAt: new Date(1_765_000_000_000).toISOString(),
    },
    {
      providerSessionId: busyId,
      cwd: join(workspace, "src"),
      held: true,
      status: "busy",
      providerStatus: "busy",
      name: "held busy",
      startedAt: new Date(1_765_000_000_500).toISOString(),
    },
    {
      providerSessionId: "44444444-4444-4444-8444-444444444444",
      cwd: "/elsewhere",
      held: true,
      status: "unknown",
      providerStatus: "blocked",
    },
  ]);
  assert.deepEqual(storedObservations, [
    {
      providerSessionId: storedId,
      cwd: workspace,
      held: false,
      status: "idle",
      name: "stored root",
      startedAt: new Date(1_765_000_001_000).toISOString(),
    },
    {
      providerSessionId: storedSubId,
      cwd: join(workspace, "packages", "core"),
      held: false,
      status: "idle",
      startedAt: new Date(1_765_000_002_000).toISOString(),
    },
    {
      providerSessionId: relocatedId,
      cwd: join(workspace, "deep"),
      held: false,
      status: "idle",
      startedAt: new Date(1_765_000_003_000).toISOString(),
    },
  ]);

  assert.deepEqual(await adapter.externalSessions.holderStatus({ providerSessionId: busyId }), {
    held: true,
    status: "busy",
    providerStatus: "busy",
  });
  assert.deepEqual(await adapter.externalSessions.holderStatus({ providerSessionId: storedId }), {
    held: false,
    status: "idle",
  });

  assert.ok(adapter.externalSessions.readRecord);
  const at = (index: number) => new Date(1_765_000_002_000 + index * 1000).toISOString();
  const fullRecord = await adapter.externalSessions.readRecord({ providerSessionId: storedSubId, maxEntries: 10 });
  assert.equal(fullRecord?.providerSessionId, storedSubId);
  assert.equal(fullRecord?.cwd, join(workspace, "packages", "core"));
  assert.equal(fullRecord?.title, "Fix the parser");
  assert.equal(fullRecord?.createdAt, at(0));
  assert.equal(typeof fullRecord?.updatedAt, "string");
  assert.equal(fullRecord?.totalEntries, 5);
  assert.deepEqual(fullRecord?.entries, [
    { at: at(0), type: "message", role: "user", text: "Fix the parser" },
    { at: at(1), type: "message", role: "assistant", text: "Looking at the parser." },
    { at: at(1), type: "tool_call", callId: "toolu_1", name: "Bash", input: { command: "npm test" } },
    { at: at(2), type: "tool_result", callId: "toolu_1", isError: false, output: "1 failing" },
    { at: at(3), type: "message", role: "assistant", text: "One test fails." },
  ]);
  const recent = await adapter.externalSessions.readRecord({ providerSessionId: storedSubId, maxEntries: 2 });
  assert.equal(recent?.totalEntries, 5);
  assert.deepEqual(recent?.entries.map((entry) => entry.type), ["tool_result", "message"]);
  const titled = await adapter.externalSessions.readRecord({ providerSessionId: storedId, maxEntries: 5 });
  assert.equal(titled?.title, "stored root");
  assert.equal(
    await adapter.externalSessions.readRecord({
      providerSessionId: "99999999-9999-4999-8999-999999999999",
      maxEntries: 5,
    }),
    undefined,
  );
  assert.equal(await adapter.externalSessions.readRecord({ providerSessionId: "../escape", maxEntries: 5 }), undefined);

  process.env.CLAUDE_CONFIG_DIR = join(root, "missing-config");
  const withoutStore = new ClaudeExternalProviderSessions(undefined, env);
  assert.equal((await withoutStore.discover({ workspaceRoot: workspace })).some((entry) => !entry.held), false);
  process.env.CLAUDE_CONFIG_DIR = claudeConfig;

  await writeFile(outputFile, "FAIL");
  await assert.rejects(
    adapter.externalSessions.discover({ workspaceRoot: workspace }),
    (error: unknown) =>
      error instanceof ExternalProviderSessionHolderUnknownError && /agents unavailable/.test(error.message),
  );
  await assert.rejects(
    adapter.externalSessions.holderStatus({ providerSessionId: heldId }),
    ExternalProviderSessionHolderUnknownError,
  );

  assert.throws(() => parseClaudeAgentsJson("not json"), ExternalProviderSessionHolderUnknownError);
  assert.throws(() => parseClaudeAgentsJson("{}"), ExternalProviderSessionHolderUnknownError);
  assert.deepEqual(parseClaudeAgentsJson("[]"), []);
} finally {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  await rm(root, { recursive: true, force: true });
}
