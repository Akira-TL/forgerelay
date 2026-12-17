import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalProviderSessionHolderUnknownError } from "../../external/external-sessions.js";
import { parseOpenCodeSessionList } from "./opencode-external-sessions.js";
import { OpencodeSubagentAdapter } from "./opencode.js";

const root = await mkdtemp(join(tmpdir(), "forgerelay-opencode-external-"));
try {
  const workspace = join(root, "work.space");
  const linkedWorkspace = join(root, "linked-workspace");
  const invocationFile = join(root, "invocation.json");
  const outputFile = join(root, "sessions.json");
  const fakeOpencode = join(root, "fake-opencode.mjs");
  await mkdir(join(workspace, "packages", "core"), { recursive: true });
  await symlink(workspace, linkedWorkspace);
  await writeFile(fakeOpencode, [
    `#!${process.execPath}`,
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const invocation = { args: process.argv.slice(2), cwd: process.cwd() };",
    `writeFileSync(${JSON.stringify(invocationFile)}, JSON.stringify(invocation));`,
    `const output = readFileSync(${JSON.stringify(outputFile)}, 'utf8');`,
    "if (output.startsWith('FAIL')) { process.stderr.write('database locked'); process.exit(4); }",
    "process.stdout.write(output);",
  ].join("\n"));
  await chmod(fakeOpencode, 0o755);
  const adapter = new OpencodeSubagentAdapter(undefined, { ...process.env, OPENCODE_COMMAND: fakeOpencode });
  const capability = adapter.externalSessions;
  assert.ok(capability.discover);
  assert.ok(capability.holderStatus);
  assert.equal("deliver" in capability, false);
  assert.equal("readRecord" in capability, false);
  assert.equal("stop" in capability, false);

  const sessionList = (directories: string[]) => JSON.stringify(directories.map((directory, index) => ({
    id: `ses_${index}`,
    title: `session ${index}`,
    updated: 1_765_000_000_000 + index,
    created: 1_765_000_000_000,
    projectId: "project",
    directory,
  })), null, 2);

  await writeFile(outputFile, "");
  assert.deepEqual(await capability.discover({ workspaceRoot: workspace }), { sessions: [] });
  assert.deepEqual(JSON.parse(await readFile(invocationFile, "utf8")), {
    args: ["session", "list", "--format", "json", "--max-count", "1000", "--pure"],
    cwd: await realpath(workspace),
  });

  await writeFile(outputFile, sessionList([
    `${workspace}-sibling`,
    join(root, "work", "space"),
    "/elsewhere",
  ]));
  assert.deepEqual(await capability.discover({ workspaceRoot: workspace }), { sessions: [] });

  for (const directory of [workspace, join(workspace, "packages", "core"), join(linkedWorkspace, "packages")]) {
    await writeFile(outputFile, sessionList(["/elsewhere", directory]));
    await assert.rejects(
      capability.discover({ workspaceRoot: workspace }),
      (error: unknown) =>
        error instanceof ExternalProviderSessionHolderUnknownError
        && /1 OpenCode session in this Workspace/.test(error.message)
        && /does not publish which process holds a session/.test(error.message),
    );
  }
  await writeFile(outputFile, sessionList([workspace, join(workspace, "packages")]));
  await assert.rejects(
    capability.discover({ workspaceRoot: linkedWorkspace }),
    (error: unknown) =>
      error instanceof ExternalProviderSessionHolderUnknownError && /2 OpenCode sessions/.test(error.message),
  );

  await assert.rejects(
    capability.holderStatus({ providerSessionId: "ses_0" }),
    (error: unknown) =>
      error instanceof ExternalProviderSessionHolderUnknownError && /OpenCode session ses_0/.test(error.message),
  );

  await writeFile(outputFile, "FAIL");
  await assert.rejects(
    capability.discover({ workspaceRoot: workspace }),
    (error: unknown) =>
      error instanceof Error
      && !(error instanceof ExternalProviderSessionHolderUnknownError)
      && /OpenCode sessions could not be listed/.test(error.message)
      && /database locked/.test(error.message),
  );

  await writeFile(outputFile, "{\"id\":\"ses_0\"}");
  await assert.rejects(capability.discover({ workspaceRoot: workspace }), /not a JSON array/);
  await writeFile(outputFile, "Session ID  Title");
  await assert.rejects(capability.discover({ workspaceRoot: workspace }), /not JSON/);

  assert.deepEqual(parseOpenCodeSessionList(JSON.stringify([
    { id: "ses_a", directory: "/a", title: "a" },
    { id: "ses_b" },
    { directory: "/c" },
    "ses_d",
    null,
  ])), [{ id: "ses_a", directory: "/a" }]);
} finally {
  await rm(root, { recursive: true, force: true });
}
