import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalProviderSessionHolderUnknownError } from "../external-sessions.js";
import {
  ClaudeExternalProviderSessions,
  claudeProjectDirectoryName,
  parseClaudeAgentsJson,
} from "./claude-external-sessions.js";
import { ClaudeSubagentAdapter } from "./claude.js";

const root = await mkdtemp(join(tmpdir(), "forgerelay-claude-external-"));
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

  const projectDir = join(claudeConfig, "projects", claudeProjectDirectoryName(workspace));
  assert.equal(claudeProjectDirectoryName("/home/u/work.space/a_b"), "-home-u-work-space-a-b");
  await mkdir(join(projectDir, "memory"), { recursive: true });
  await writeFile(join(projectDir, `${heldId}.jsonl`), "{\"internal\":true}\n");
  await writeFile(join(projectDir, `${storedId}.jsonl`), "{\"internal\":true}\n");
  await writeFile(join(projectDir, "not-a-session.jsonl"), "");
  await writeFile(join(projectDir, `${storedId}.txt`), "");

  const env = { ...process.env, CLAUDE_COMMAND: fakeClaude, CLAUDE_CONFIG_DIR: claudeConfig, CLAUDECODE: "1" };
  const adapter = new ClaudeSubagentAdapter(undefined, env);
  assert.ok(adapter.externalSessions.discover);
  assert.ok(adapter.externalSessions.holderStatus);

  const discovered = await adapter.externalSessions.discover({ workspaceRoot: workspace });
  assert.deepEqual(JSON.parse(await readFile(argsFile, "utf8")), ["agents", "--json"]);
  assert.deepEqual(discovered, [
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
    { providerSessionId: storedId, cwd: workspace, held: false, status: "idle" },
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

  const withoutStore = new ClaudeExternalProviderSessions(undefined, {
    ...env,
    CLAUDE_CONFIG_DIR: join(root, "missing-config"),
  });
  assert.equal((await withoutStore.discover({ workspaceRoot: workspace })).some((entry) => !entry.held), false);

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
  await rm(root, { recursive: true, force: true });
}
