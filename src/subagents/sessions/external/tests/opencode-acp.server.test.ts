import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { OpencodeSubagentAdapter } from "../../../providers/adapters/opencode/opencode.js";
import { createSubagentProviderAdapter } from "../../../providers/registry.js";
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

interface OpenCodeFixture extends ExternalSessionServerFixture {
  workspaceId: string;
  listSessions(directories: string[]): Promise<void>;
}

async function opencodeFixture(t: TestContext, access: "read" | "write"): Promise<OpenCodeFixture> {
  const context = await externalSessionServerFixture(t, { opencode: access }, (provider) =>
    provider === "opencode"
      ? new OpencodeSubagentAdapter(undefined, { ...process.env, OPENCODE_COMMAND: fakeOpencode }).externalSessions
      : createSubagentProviderAdapter(provider).externalSessions
  );
  const bin = join(context.root, "bin");
  await mkdir(bin, { recursive: true });
  const sessionsFile = join(bin, "sessions.json");
  const fakeOpencode = join(bin, "fake-opencode.mjs");
  await writeFile(fakeOpencode, [
    `#!${process.execPath}`,
    "import { readFileSync } from 'node:fs';",
    `process.stdout.write(readFileSync(${JSON.stringify(sessionsFile)}, 'utf8'));`,
  ].join("\n"));
  await chmod(fakeOpencode, 0o755);
  const listSessions = async (directories: string[]) => {
    const sessions = directories.map((directory, index) => ({
      id: `ses_${index}`,
      title: `session ${index}`,
      updated: 1_765_000_000_000,
      created: 1_765_000_000_000,
      projectId: "project",
      directory,
    }));
    await writeFile(sessionsFile, sessions.length === 0 ? "" : JSON.stringify(sessions));
  };
  await listSessions([]);
  return { ...context, workspaceId: await openFixtureWorkspace(context), listSessions };
}

function errorCode(result: ToolResult): string {
  assert.equal(result.isError, true, text(result));
  return (structured(result).error as { code: string }).code;
}

test("OpenCode discovery lists no sessions when none lie in the Workspace", async (t) => {
  const context = await opencodeFixture(t, "read");
  await context.listSessions([join(context.root, "elsewhere"), `${context.project}-sibling`]);

  const discovered = await runSessionOperation(context.client, context.workspaceId, {
    operation: "discover",
    provider: "opencode",
  });
  assert.equal(discovered.isError, undefined, text(discovered));
  assert.deepEqual(structured(discovered).result, {
    operation: "discover",
    provider: "opencode",
    access: "read",
    sessions: [],
  });
});

test("OpenCode discovery and bind are refused when the Workspace has sessions whose holder is unknown", async (t) => {
  const context = await opencodeFixture(t, "write");
  await context.listSessions([join(context.root, "elsewhere"), join(context.project, "src")]);

  const discovered = await runSessionOperation(context.client, context.workspaceId, {
    operation: "discover",
    provider: "opencode",
  });
  assert.equal(errorCode(discovered), "subagent.external_session_holder_unknown");
  assert.match(text(discovered), /cannot tell whether it is held/);

  const bound = await runSessionOperation(context.client, context.workspaceId, {
    operation: "bind",
    provider: "opencode",
    providerSessionId: "ses_1",
  });
  assert.equal(errorCode(bound), "subagent.external_session_holder_unknown");

  const listed = await runSessionOperation(context.client, context.workspaceId, { operation: "list" });
  assert.equal(listed.isError, undefined, text(listed));
  assert.deepEqual((structured(listed).result as { sessions: unknown[] }).sessions, []);

  const events = activityEventsForTool(readActivityAuditSnapshot(context.stateDir, context.auditStore), "capability");
  const failures = events.flatMap((event) => {
    if (event.type !== "failed") return [];
    const failed = event as { activityId: string; result?: { error?: { code?: string } } };
    const started = events.find((entry) => entry.activityId === failed.activityId && entry.type === "started");
    const request = (started as { request?: { arguments?: { operation?: string } } } | undefined)?.request;
    return [[request?.arguments?.operation, failed.result?.error?.code]];
  });
  assert.deepEqual(failures, [
    ["discover", "subagent.external_session_holder_unknown"],
    ["bind", "subagent.external_session_holder_unknown"],
  ]);
});

test("OpenCode bind reports a session outside the Workspace as not found", async (t) => {
  const context = await opencodeFixture(t, "write");
  await context.listSessions([join(context.root, "elsewhere")]);

  const bound = await runSessionOperation(context.client, context.workspaceId, {
    operation: "bind",
    provider: "opencode",
    providerSessionId: "ses_0",
  });
  assert.equal(errorCode(bound), "subagent.external_session_not_found");
});

test("OpenCode delivery is unsupported", async (t) => {
  const context = await opencodeFixture(t, "write");
  await context.listSessions([context.project]);

  const delivered = await runSessionOperation(context.client, context.workspaceId, {
    operation: "deliver",
    provider: "opencode",
    providerSessionId: "ses_0",
    message: "status?",
  });
  assert.equal(errorCode(delivered), "subagent.external_session_unsupported");
  assert.match(text(delivered), /opencode does not support External Provider Session deliver/);
});

test("ACP-family providers report every External Provider Session operation as unsupported", async (t) => {
  const context = await externalSessionServerFixture(
    t,
    { cursor: "write", copilot: "write" },
    (provider) => createSubagentProviderAdapter(provider).externalSessions,
  );
  const workspaceId = await openFixtureWorkspace(context);
  for (const provider of ["cursor", "copilot"]) {
    for (const operation of [
      { operation: "discover", provider },
      { operation: "read", provider, providerSessionId: "acp-session" },
      { operation: "deliver", provider, providerSessionId: "acp-session", message: "status?" },
      { operation: "bind", provider, providerSessionId: "acp-session" },
    ]) {
      const result = await runSessionOperation(context.client, workspaceId, operation);
      assert.equal(errorCode(result), "subagent.external_session_unsupported", `${provider} ${operation.operation}`);
    }
  }
});
