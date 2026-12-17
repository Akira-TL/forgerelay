import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ExternalProviderSessionNotHeldError } from "../../external/external-sessions.js";
import { ClaudeExternalProviderSessions, parseClaudeAgentsJson } from "./claude-external-sessions.js";

const backgroundSessionId = "11111111-1111-4111-8111-111111111111";
const interactiveSessionId = "22222222-2222-4222-8222-222222222222";
const unnamedBackgroundSessionId = "33333333-3333-4333-8333-333333333333";
const unsafeBackgroundSessionId = "44444444-4444-4444-8444-444444444444";

interface FakeClaude {
  adapter: ClaudeExternalProviderSessions;
  calls(): Promise<string[][]>;
}

async function fakeClaude(t: TestContext, options: { failStop?: boolean } = {}): Promise<FakeClaude> {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-claude-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const callsFile = join(root, "calls.jsonl");
  const agentsFile = join(root, "agents.json");
  const executable = join(root, "fake-claude.mjs");
  await writeFile(agentsFile, JSON.stringify([
    {
      id: "7c5dcf5d",
      kind: "background",
      cwd: root,
      startedAt: 1_765_000_000_000,
      state: "working",
      pid: 201,
      status: "busy",
      sessionId: backgroundSessionId,
      name: "flaky-test-fix",
    },
    { kind: "interactive", cwd: root, startedAt: 1, pid: 202, status: "idle", sessionId: interactiveSessionId },
    { kind: "background", cwd: root, startedAt: 2, state: "blocked", sessionId: unnamedBackgroundSessionId },
    {
      id: "--all",
      kind: "background",
      cwd: root,
      startedAt: 3,
      state: "working",
      sessionId: unsafeBackgroundSessionId,
    },
  ]));
  await writeFile(executable, [
    `#!${process.execPath}`,
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    `appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');`,
    `const agentsFile = ${JSON.stringify(agentsFile)};`,
    "if (args[0] === 'agents') { process.stdout.write(readFileSync(agentsFile, 'utf8')); process.exit(0); }",
    "if (args[0] === 'stop') {",
    `  if (${JSON.stringify(Boolean(options.failStop))}) { process.stderr.write('stop refused'); process.exit(2); }`,
    "  const sessions = JSON.parse(readFileSync(agentsFile, 'utf8')).filter((entry) => entry.id !== args[1]);",
    "  writeFileSync(agentsFile, JSON.stringify(sessions));",
    "  process.exit(0);",
    "}",
    "process.stderr.write('unexpected command'); process.exit(9);",
  ].join("\n"));
  await chmod(executable, 0o755);
  appendFileSync(callsFile, "");
  const env = { ...process.env, CLAUDE_COMMAND: executable, CLAUDECODE: "1" };
  return {
    adapter: new ClaudeExternalProviderSessions(undefined, env),
    calls: async () =>
      (await readFile(callsFile, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
  };
}

test("agents --json background entries keep their short background ID", () => {
  const parsed = parseClaudeAgentsJson(JSON.stringify([
    { id: "7c5dcf5d", kind: "background", cwd: "/w", sessionId: backgroundSessionId, startedAt: 1 },
    { kind: "interactive", cwd: "/w", sessionId: interactiveSessionId, startedAt: 1 },
  ]));
  assert.equal(parsed[0]?.kind, "background");
  assert.equal(parsed[0]?.backgroundId, "7c5dcf5d");
  assert.equal(parsed[1]?.kind, "interactive");
  assert.equal(parsed[1]?.backgroundId, undefined);
});

test("a background session is stopped with claude stop and the status is observed afterwards", async (t) => {
  const fake = await fakeClaude(t);
  const result = await fake.adapter.stop({ providerSessionId: backgroundSessionId });
  assert.deepEqual(result, { outcome: "stopped", observed: { held: false, status: "idle" } });
  assert.deepEqual(await fake.calls(), [["agents", "--json"], ["stop", "7c5dcf5d"], ["agents", "--json"]]);
});

test("interactive and unidentifiable sessions are unsupported and claude stop is never invoked", async (t) => {
  const fake = await fakeClaude(t);
  for (const providerSessionId of [interactiveSessionId, unnamedBackgroundSessionId, unsafeBackgroundSessionId]) {
    const result = await fake.adapter.stop({ providerSessionId });
    assert.equal(result.outcome, "unsupported", providerSessionId);
    assert.ok(result.reason, providerSessionId);
    assert.equal(result.observed, undefined);
  }
  const interactive = await fake.adapter.stop({ providerSessionId: interactiveSessionId });
  assert.match(interactive.reason ?? "", /background sessions/);
  assert.match(interactive.reason ?? "", /"interactive"/);
  const calls = await fake.calls();
  assert.ok(calls.length > 0);
  assert.ok(calls.every((args) => args[0] === "agents"), JSON.stringify(calls));
});

test("a session that no process holds is reported as not held", async (t) => {
  const fake = await fakeClaude(t);
  await assert.rejects(
    fake.adapter.stop({ providerSessionId: "55555555-5555-4555-8555-555555555555" }),
    ExternalProviderSessionNotHeldError,
  );
  assert.deepEqual(await fake.calls(), [["agents", "--json"]]);
});

test("a failed claude stop surfaces the provider error and never removes the session", async (t) => {
  const fake = await fakeClaude(t, { failStop: true });
  await assert.rejects(
    fake.adapter.stop({ providerSessionId: backgroundSessionId }),
    /exited with code 2[\s\S]*stop refused/,
  );
  const calls = await fake.calls();
  assert.deepEqual(calls, [["agents", "--json"], ["stop", "7c5dcf5d"]]);
  assert.ok(calls.every((args) => args[0] !== "rm" && args[0] !== "kill"));
});
