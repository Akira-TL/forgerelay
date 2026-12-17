import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { authenticateRemote } from "../auth/remote-auth.js";
import {
  setupGitRepository,
  startForge,
  startGatewayClient,
} from "./test-support.js";

const execFileAsync = promisify(execFile);

test("Relay routes workspace.checkpoint ownership, restore, and cleanup to the Execution ForgeRelay", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-workspace-relay-checkpoint-"));
  const remoteRepo = join(root, "remote-repo");
  const gatewayRoot = join(root, "gateway-root");
  const remoteServerRoot = join(root, "remote-server");
  const gatewayServerRoot = join(root, "gateway");
  await setupGitRepository(remoteRepo);
  await mkdir(gatewayRoot, { recursive: true });

  const remote = await startForge(t, {
    root: remoteServerRoot,
    allowedRoot: remoteRepo,
    ownerToken: "remote-checkpoint-owner-token-long-enough",
    instanceId: "forge-relay-checkpoint-remote",
  });
  const remoteRecord = await authenticateRemote(remote.endpoint, remote.ownerToken);
  const gatewayConfigDir = join(gatewayServerRoot, "config");
  await mkdir(gatewayConfigDir, { recursive: true });
  await writeFile(join(gatewayConfigDir, "auth.json"), JSON.stringify({
    ownerToken: "gateway-checkpoint-owner-token-long-enough",
    instanceId: "forge-relay-checkpoint-gateway",
    remotes: { workstation: remoteRecord },
  }, null, 2), { mode: 0o600 });
  const client = await startGatewayClient(t, {
    root: gatewayServerRoot,
    allowedRoot: gatewayRoot,
    configDir: gatewayConfigDir,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const opened = await client.callTool({
    name: "open_workspace",
    arguments: { path: remoteRepo, relay: "workstation", context: "none" },
  });
  assert.equal(opened.isError, undefined, resultText(opened));
  const gatewayWorkspaceId = String(structured(opened).workspaceId);
  const catalog = structured(opened).capabilityCatalog as Array<Record<string, unknown>>;
  assert.equal(catalog.some((entry) => entry.name === "workspace.checkpoint" && entry.available === true), true);

  await writeFile(join(remoteRepo, "relay-checkpoint.txt"), "execution-owned checkpoint\n");
  const created = await client.callTool({
    name: "capability",
    arguments: {
      workspaceId: gatewayWorkspaceId,
      name: "workspace.checkpoint",
      action: "run",
      arguments: { operation: "create", name: "remote checkpoint" },
    },
  });
  assert.equal(created.isError, undefined, resultText(created));
  const createResult = structured(created).result as Record<string, unknown>;
  const checkpoint = createResult.checkpoint as Record<string, unknown>;
  const checkpointId = String(checkpoint.id);
  const checkpointCommit = String(checkpoint.commit);
  assert.equal(createResult.workspaceId, gatewayWorkspaceId);
  assert.equal(await gitOutput(remoteRepo, ["show", `${checkpointCommit}:relay-checkpoint.txt`]), "execution-owned checkpoint");

  const remoteCheckpointFiles = await checkpointStateFiles(join(remoteServerRoot, "state", "workspaces"));
  assert.equal(remoteCheckpointFiles.length, 1);
  assert.match(await readFile(remoteCheckpointFiles[0]!, "utf8"), /remote checkpoint/);
  const gatewayCheckpointFiles = await checkpointStateFiles(join(gatewayServerRoot, "state", "workspaces"));
  assert.deepEqual(gatewayCheckpointFiles, []);

  const listed = await client.callTool({
    name: "capability",
    arguments: {
      workspaceId: gatewayWorkspaceId,
      name: "workspace.checkpoint",
      action: "run",
      arguments: { operation: "list" },
    },
  });
  assert.equal(listed.isError, undefined, resultText(listed));
  const checkpoints = (structured(listed).result as Record<string, unknown>).checkpoints as Array<Record<string, unknown>>;
  assert.equal(checkpoints[0]?.id, checkpointId);

  await writeFile(join(remoteRepo, "relay-checkpoint.txt"), "gateway must restore on execution forge\n");
  const preflight = await client.callTool({
    name: "capability",
    arguments: {
      workspaceId: gatewayWorkspaceId,
      name: "workspace.checkpoint",
      action: "run",
      arguments: { operation: "restore.preflight", checkpointId },
    },
  });
  assert.equal(preflight.isError, undefined, resultText(preflight));
  const preflightResult = structured(preflight).result as Record<string, unknown>;
  assert.equal(preflightResult.workspaceId, gatewayWorkspaceId);
  const restored = await client.callTool({
    name: "capability",
    arguments: {
      workspaceId: gatewayWorkspaceId,
      name: "workspace.checkpoint",
      action: "run",
      arguments: {
        operation: "restore",
        checkpointId,
        expectedCurrentSnapshot: preflightResult.currentSnapshot,
      },
    },
  });
  assert.equal(restored.isError, undefined, resultText(restored));
  assert.equal((structured(restored).result as Record<string, unknown>).workspaceId, gatewayWorkspaceId);
  assert.equal(
    (await readFile(join(remoteRepo, "relay-checkpoint.txt"), "utf8")).replace(/\r\n/g, "\n"),
    "execution-owned checkpoint\n",
  );

  const deletedWorkspace = await client.callTool({
    name: "close_workspace",
    arguments: { workspaceId: gatewayWorkspaceId, action: "delete" },
  });
  assert.equal(deletedWorkspace.isError, undefined, resultText(deletedWorkspace));
  assert.deepEqual(await checkpointStateFiles(join(remoteServerRoot, "state", "workspaces")), []);
  await assert.rejects(execFileAsync("git", [
    "show-ref",
    "--verify",
    `refs/forgerelay/checkpoints/${executionWorkspaceId(remoteCheckpointFiles[0]!)}/${checkpointId}`,
  ], { cwd: remoteRepo }));
});

test("Relay preserves workspace.conversation-health semantics on the Execution ForgeRelay", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-workspace-relay-conversation-health-"));
  const remoteRepo = join(root, "remote-repo");
  const gatewayRoot = join(root, "gateway-root");
  const remoteServerRoot = join(root, "remote-server");
  const gatewayServerRoot = join(root, "gateway");
  await setupGitRepository(remoteRepo);
  await mkdir(gatewayRoot, { recursive: true });

  const remote = await startForge(t, {
    root: remoteServerRoot,
    allowedRoot: remoteRepo,
    ownerToken: "remote-conversation-health-owner-token",
    instanceId: "forge-relay-conversation-health-remote",
  });
  const remoteRecord = await authenticateRemote(remote.endpoint, remote.ownerToken);
  const gatewayConfigDir = join(gatewayServerRoot, "config");
  await mkdir(gatewayConfigDir, { recursive: true });
  await writeFile(join(gatewayConfigDir, "auth.json"), JSON.stringify({
    ownerToken: "gateway-conversation-health-owner-token",
    instanceId: "forge-relay-conversation-health-gateway",
    remotes: { workstation: remoteRecord },
  }, null, 2), { mode: 0o600 });
  const client = await startGatewayClient(t, {
    root: gatewayServerRoot,
    allowedRoot: gatewayRoot,
    configDir: gatewayConfigDir,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const conversation = "relay-conversation-health";
  const opened = await client.callTool({
    name: "open_workspace",
    arguments: { path: remoteRepo, relay: "workstation", context: "none" },
    _meta: { "openai/session": conversation },
  });
  assert.equal(opened.isError, undefined, resultText(opened));
  const gatewayWorkspaceId = String(structured(opened).workspaceId);
  const catalog = structured(opened).capabilityCatalog as Array<Record<string, unknown>>;
  assert.equal(
    catalog.some((entry) =>
      entry.name === "workspace.conversation-health" && entry.available === true
    ),
    true,
  );

  for (let index = 0; index < 12; index += 1) {
    const panel = await client.callTool({
      name: "activity_panel",
      arguments: { workspaceId: gatewayWorkspaceId },
      _meta: { "openai/session": conversation },
    });
    assert.equal(panel.isError, undefined, resultText(panel));
  }

  const health = await client.callTool({
    name: "capability",
    arguments: {
      workspaceId: gatewayWorkspaceId,
      name: "workspace.conversation-health",
      action: "run",
      arguments: {},
    },
    _meta: { "openai/session": conversation },
  });
  assert.equal(health.isError, undefined, resultText(health));
  const result = structured(health).result as Record<string, unknown>;
  assert.equal(result.workspaceId, gatewayWorkspaceId);
  assert.equal(result.status, "checkpoint-recommended");
  assert.equal(result.recommendedAction, "checkpoint");
  assert.equal((result.metrics as Record<string, unknown>).hostTurnCount, 12);
});

test("Relay preserves Composite top-level conversation age for remote member health", async (t) => {
  const { client, compositeId } = await compositeRemoteMember(t, "composite-relay-health");

  for (let index = 0; index < 12; index += 1) {
    const panel = await client.callTool({
      name: "activity_panel",
      arguments: { workspaceId: compositeId },
      _meta: { "openai/session": "composite-relay-health" },
    });
    assert.equal(panel.isError, undefined, resultText(panel));
  }

  const health = await client.callTool({
    name: "capability",
    arguments: {
      workspaceId: compositeId,
      member: "code",
      name: "workspace.conversation-health",
      action: "run",
      arguments: {},
    },
    _meta: { "openai/session": "composite-relay-health" },
  });
  assert.equal(health.isError, undefined, resultText(health));
  const result = structured(health).result as Record<string, unknown>;
  assert.equal(result.workspaceId, compositeId);
  assert.equal(result.status, "checkpoint-recommended");
  assert.equal(result.recommendedAction, "checkpoint");
  assert.equal((result.metrics as Record<string, unknown>).hostTurnCount, 12);
});

test("Composite remote member health counts turns after a relayed checkpoint by the gateway turn anchor", async (t) => {
  const conversation = "composite-relay-anchor";
  const gatewayClockSkewMs = 60 * 60 * 1_000;
  const { client, compositeId } = await compositeRemoteMember(t, conversation, {
    hostTurnClock: () => new Date(Date.now() + gatewayClockSkewMs),
  });
  const turn = async () => {
    const panel = await client.callTool({
      name: "activity_panel",
      arguments: { workspaceId: compositeId },
      _meta: { "openai/session": conversation },
    });
    assert.equal(panel.isError, undefined, resultText(panel));
  };
  const memberCapability = async (name: string, capabilityArguments: Record<string, unknown>) => {
    const response = await client.callTool({
      name: "capability",
      arguments: { workspaceId: compositeId, member: "code", name, action: "run", arguments: capabilityArguments },
      _meta: { "openai/session": conversation },
    });
    assert.equal(response.isError, undefined, resultText(response));
    return structured(response).result as Record<string, unknown>;
  };

  for (let index = 0; index < 12; index += 1) await turn();
  const created = await memberCapability("workspace.checkpoint", { operation: "create", name: "anchored" });
  const checkpointId = String((created.checkpoint as Record<string, unknown>).id);

  const atCheckpoint = await memberCapability("workspace.conversation-health", {});
  assert.equal((atCheckpoint.latestCheckpoint as Record<string, unknown>).id, checkpointId);
  assert.deepEqual(atCheckpoint.metrics, { hostTurnCount: 12, turnsSinceLatestCheckpoint: 0 });
  assert.equal(atCheckpoint.recommendedAction, "continue");

  await turn();
  await turn();
  const afterCheckpoint = await memberCapability("workspace.conversation-health", {});
  assert.deepEqual(afterCheckpoint.metrics, { hostTurnCount: 14, turnsSinceLatestCheckpoint: 2 });
});

async function compositeRemoteMember(
  t: TestContext,
  conversation: string,
  options: { hostTurnClock?: () => Date } = {},
): Promise<{ client: Awaited<ReturnType<typeof startGatewayClient>>; compositeId: string }> {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-composite-relay-conversation-health-"));
  const remoteRepo = join(root, "remote-repo");
  const gatewayRoot = join(root, "gateway-root");
  const remoteServerRoot = join(root, "remote-server");
  const gatewayServerRoot = join(root, "gateway");
  await setupGitRepository(remoteRepo);
  await mkdir(gatewayRoot, { recursive: true });

  const remote = await startForge(t, {
    root: remoteServerRoot,
    allowedRoot: remoteRepo,
    ownerToken: "remote-composite-health-owner-token",
    instanceId: "forge-relay-composite-health-remote",
  });
  const remoteRecord = await authenticateRemote(remote.endpoint, remote.ownerToken);
  const gatewayConfigDir = join(gatewayServerRoot, "config");
  await mkdir(gatewayConfigDir, { recursive: true });
  await writeFile(join(gatewayConfigDir, "auth.json"), JSON.stringify({
    ownerToken: "gateway-composite-health-owner-token",
    instanceId: "forge-relay-composite-health-gateway",
    remotes: { workstation: remoteRecord },
  }, null, 2), { mode: 0o600 });
  const client = await startGatewayClient(t, {
    root: gatewayServerRoot,
    allowedRoot: gatewayRoot,
    configDir: gatewayConfigDir,
    ...options,
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const composite = await client.callTool({
    name: "open_workspace",
    arguments: {
      kind: "composite",
      name: "remote-conversation-health",
      context: "none",
    },
    _meta: { "openai/session": conversation },
  });
  assert.equal(composite.isError, undefined, resultText(composite));
  const compositeId = String(structured(composite).workspaceId);
  const mounted = await client.callTool({
    name: "open_workspace",
    arguments: {
      action: "member",
      workspaceId: compositeId,
      memberAction: "add",
      member: {
        name: "code",
        purpose: "Remote conversation health",
        path: remoteRepo,
        relay: "workstation",
      },
    },
    _meta: { "openai/session": conversation },
  });
  assert.equal(mounted.isError, undefined, resultText(mounted));
  return { client, compositeId };
}

async function checkpointStateFiles(workspacesDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(workspacesDir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(workspacesDir, entry.name, "checkpoints.json");
    try {
      await readFile(path, "utf8");
      files.push(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return files;
}

function executionWorkspaceId(checkpointStatePath: string): string {
  return checkpointStatePath.split(/[\\/]/).at(-2) ?? "";
}

function structured(result: Awaited<ReturnType<import("@modelcontextprotocol/client").Client["callTool"]>>): Record<string, unknown> {
  assert.ok(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}

function resultText(result: Awaited<ReturnType<import("@modelcontextprotocol/client").Client["callTool"]>>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type: "text"; text: string } =>
      typeof item === "object" && item !== null && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}
