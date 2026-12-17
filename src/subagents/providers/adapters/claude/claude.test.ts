import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SubagentRunEvent } from "../../events/run-events.js";
import type { ExternalCommandRequest } from "../../runtime/external-command.js";
import { ClaudeSubagentAdapter, claudeCommandArgs } from "./claude.js";

const fixtures = new URL("./test-fixtures/", import.meta.url);

async function fixture(name: string): Promise<string> {
  return readFile(new URL(name, fixtures), "utf8");
}

function replayingRunner(stdout: string, calls: ExternalCommandRequest[]) {
  return async (request: ExternalCommandRequest) => {
    calls.push(request);
    for (const line of stdout.split("\n")) request.onStdoutLine?.(line);
    return { stdout, stderr: "", exitCode: 0 };
  };
}

test("Claude requests stream-json output", () => {
  const args = claudeCommandArgs({ prompt: "review", workspace: "/tmp/project" });
  assert.deepEqual(args.slice(0, 4), ["--print", "--output-format", "stream-json", "--verbose"]);
});

test("Claude stream-json tool run normalizes into provider-neutral events", async () => {
  const stdout = await fixture("claude-stream-tool-run.jsonl");
  const calls: ExternalCommandRequest[] = [];
  const events: SubagentRunEvent[] = [];
  const adapter = new ClaudeSubagentAdapter(replayingRunner(stdout, calls), {
    ...process.env,
    CLAUDE_COMMAND: "/custom/claude",
  });
  const result = await adapter.run({
    prompt: "run the marker",
    workspace: "/tmp/claude-record",
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.finalResponse, "done");
  assert.equal(result.providerSessionId, "0e16a0be-9a06-47b4-9b2e-e455f579fa69");
  assert.equal(typeof calls[0]?.onStdoutLine, "function");
  assert.deepEqual(events, [
    { type: "message", role: "assistant", text: "Running the command first." },
    {
      type: "tool_call",
      callId: "toolu_01GWTcsxZQWAADVydScxAKsQ",
      name: "Bash",
      input: { command: "echo recorded-output", description: "Echo recorded-output" },
    },
    {
      type: "tool_result",
      callId: "toolu_01GWTcsxZQWAADVydScxAKsQ",
      isError: false,
      output: "recorded-output",
    },
    {
      type: "tool_call",
      callId: "toolu_01YTKZ5DdBnzR4ajpSpgmvFp",
      name: "Read",
      input: { file_path: "/tmp/claude-record/missing-file.txt" },
    },
    {
      type: "tool_result",
      callId: "toolu_01YTKZ5DdBnzR4ajpSpgmvFp",
      isError: true,
      output: "File does not exist. Note: your current working directory is /tmp/claude-record.",
    },
    { type: "message", role: "assistant", text: "done" },
  ]);
});

test("recorded Claude authentication failure normalizes into error events", async () => {
  const stdout = await fixture("claude-stream-auth-error.jsonl");
  const events: SubagentRunEvent[] = [];
  const adapter = new ClaudeSubagentAdapter(replayingRunner(stdout, []), process.env);
  await assert.rejects(
    adapter.run({ prompt: "x", workspace: "/tmp/claude-record", onEvent: (event) => events.push(event) }),
    /Claude returned an error result: Not logged in/,
  );
  assert.deepEqual(events, [
    { type: "error", message: "authentication_failed: Not logged in · Please run /login" },
    { type: "error", message: "Claude returned an error result: Not logged in · Please run /login" },
  ]);
});

test("Claude without an event sink does not request line streaming", async () => {
  const stdout = await fixture("claude-stream-tool-run.jsonl");
  const calls: ExternalCommandRequest[] = [];
  const adapter = new ClaudeSubagentAdapter(replayingRunner(stdout, calls), process.env);
  const result = await adapter.run({ prompt: "x", workspace: "/tmp/claude-record" });
  assert.equal(result.finalResponse, "done");
  assert.equal(calls[0]?.onStdoutLine, undefined);
});

test("Claude events stream from a real child process before it exits", async (t) => {
  if (process.platform === "win32") {
    t.skip("fake executable uses a POSIX shebang");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "forgerelay-claude-stream-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stdout = await fixture("claude-stream-tool-run.jsonl");
  const gate = join(root, "gate");
  const fake = join(root, "claude");
  await writeFile(fake, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    `const data = ${JSON.stringify(stdout)};`,
    `const gate = ${JSON.stringify(gate)};`,
    "const lines = data.split('\\n');",
    "const split = lines.findIndex((line) => line.includes('\"tool_use\"')) + 1;",
    "const head = lines.slice(0, split).join('\\n') + '\\n';",
    "const tail = lines.slice(split).join('\\n');",
    "process.stdout.write(head.slice(0, 17));",
    "setTimeout(() => process.stdout.write(head.slice(17)), 20);",
    "const wait = setInterval(() => {",
    "  if (!fs.existsSync(gate)) return;",
    "  clearInterval(wait);",
    "  process.stdout.write(tail);",
    "}, 10);",
  ].join("\n"));
  await chmod(fake, 0o755);

  const events: SubagentRunEvent[] = [];
  const adapter = new ClaudeSubagentAdapter(undefined, { ...process.env, CLAUDE_COMMAND: fake });
  const running = adapter.run({
    prompt: "x",
    workspace: root,
    onEvent: (event) => events.push(event),
  });
  for (let attempt = 0; attempt < 200 && events.length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(events.map((event) => event.type), ["message", "tool_call"]);
  await writeFile(gate, "");
  const result = await running;
  assert.equal(result.finalResponse, "done");
  assert.equal(events.length, 6);
});

test("Claude receives the prompt on standard input from a real child process", { timeout: 10_000 }, async (t) => {
  if (process.platform === "win32") {
    t.skip("fake executable uses a POSIX shebang");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "forgerelay-claude-stdin-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = join(root, "claude");
  await writeFile(fake, [
    `#!${process.execPath}`,
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false,",
    "    session_id: '5f3c2a10-8d4e-4b6a-9c71-2e0f4d8b7a63', result: `prompt:${input}` }) + '\\n');",
    "});",
  ].join("\n"));
  await chmod(fake, 0o755);

  const adapter = new ClaudeSubagentAdapter(undefined, { ...process.env, CLAUDE_COMMAND: fake });
  const result = await adapter.run({ prompt: "continue the review", workspace: root });
  assert.equal(result.finalResponse, "prompt:continue the review");
});
