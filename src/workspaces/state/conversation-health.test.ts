import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ActivityAuditStore } from "../../activity/history/audit-store.js";
import { BashOutputStore } from "../../activity/history/bash-output-store.js";
import { HostTurnStore } from "../../activity/history/host-turn-store.js";
import { ActivityQueryService } from "../../activity/history/query-service.js";
import { git } from "../git/git.js";
import { WorkspaceTaskStore } from "../tasks/workspace-tasks.js";
import { inspectConversationHealth } from "./conversation-health.js";
import { WorkspaceCheckpointStore } from "./workspace-checkpoints.js";

const workspaceId = "ws_health_clock";
const conversation = "conversation_health_clock";

test("turns since the latest checkpoint follow recording order when the wall clock steps backward", async (t) => {
  const context = await healthFixture(t);

  context.at("2026-12-17T10:00:10.000Z");
  context.turns.begin(conversation, workspaceId);
  context.at("2026-12-17T10:00:10.100Z");
  context.turns.begin(conversation, workspaceId);
  context.at("2026-12-17T10:00:10.200Z");
  context.turns.begin(conversation, workspaceId);

  context.at("2026-12-17T10:00:09.000Z");
  await context.checkpoints.create(workspaceId, context.project, "after a backward clock step");

  const atCheckpoint = await context.inspect();
  assert.deepEqual(atCheckpoint.metrics, { hostTurnCount: 3, turnsSinceLatestCheckpoint: 0 });
  assert.equal(atCheckpoint.recommendedAction, "continue");

  context.at("2026-12-17T10:00:09.500Z");
  context.turns.begin(conversation, workspaceId);
  context.at("2026-12-17T10:00:08.000Z");
  context.turns.begin(conversation, workspaceId);

  const afterCheckpoint = await context.inspect();
  assert.deepEqual(afterCheckpoint.metrics, { hostTurnCount: 5, turnsSinceLatestCheckpoint: 2 });
});

test("legacy version 1 checkpoint state stays readable and counts turns by creation time", async (t) => {
  const context = await healthFixture(t);

  context.at("2026-12-17T10:00:01.000Z");
  context.turns.begin(conversation, workspaceId);
  context.at("2026-12-17T10:00:02.000Z");
  const legacy = await context.checkpoints.create(workspaceId, context.project, "legacy checkpoint");
  context.at("2026-12-17T10:00:03.000Z");
  context.turns.begin(conversation, workspaceId);

  const current = JSON.parse(await readFile(context.statePath, "utf8")) as {
    version: number;
    checkpoints: Array<Record<string, unknown>>;
  };
  assert.equal(current.version, 2);
  assert.equal(current.checkpoints[0]?.turnAnchor, 1);
  await writeFile(context.statePath, `${JSON.stringify({
    ...current,
    version: 1,
    checkpoints: current.checkpoints.map(({ turnAnchor: _turnAnchor, ...checkpoint }) => checkpoint),
  }, null, 2)}\n`);

  const latest = await context.checkpoints.latest(workspaceId, context.project);
  assert.deepEqual(latest.checkpoint, legacy);
  assert.equal(latest.turnAnchor, undefined);
  const health = await context.inspect();
  assert.deepEqual(health.metrics, { hostTurnCount: 2, turnsSinceLatestCheckpoint: 1 });
  assert.deepEqual(health.latestCheckpoint, legacy);

  context.at("2026-12-17T10:00:04.000Z");
  const upgraded = await context.checkpoints.create(workspaceId, context.project, "anchored checkpoint");
  const rewritten = JSON.parse(await readFile(context.statePath, "utf8")) as {
    version: number;
    checkpoints: Array<Record<string, unknown>>;
  };
  assert.equal(rewritten.version, 2);
  assert.equal("turnAnchor" in (rewritten.checkpoints[0] ?? {}), false);
  assert.equal(rewritten.checkpoints[1]?.turnAnchor, 2);
  const listed = await context.checkpoints.list(workspaceId, context.project);
  assert.deepEqual(listed.checkpoints, [legacy, upgraded]);
  assert.deepEqual((await context.inspect()).metrics, { hostTurnCount: 2, turnsSinceLatestCheckpoint: 0 });
});

interface HealthFixture {
  project: string;
  statePath: string;
  turns: HostTurnStore;
  checkpoints: WorkspaceCheckpointStore;
  at(instant: string): void;
  inspect(): ReturnType<typeof inspectConversationHealth>;
}

async function healthFixture(t: TestContext): Promise<HealthFixture> {
  const root = await mkdtemp(join(tmpdir(), "forgerelay-conversation-health-clock-"));
  const stateDir = join(root, "state");
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "README.md"), "hello\n");
  await git(project, ["init"]);
  await git(project, ["config", "user.email", "forgerelay@example.com"]);
  await git(project, ["config", "user.name", "ForgeRelay Test"]);
  await git(project, ["add", "."]);
  await git(project, ["commit", "-m", "Initial commit"]);

  let instant = new Date("2026-12-17T10:00:00.000Z");
  const now = () => new Date(instant);
  let turnSequence = 0;
  const turns = new HostTurnStore(stateDir, { now, turnId: () => `turn_clock_${++turnSequence}` });
  const audit = new ActivityAuditStore(stateDir, { now });
  const outputs = new BashOutputStore(stateDir, { now });
  const activityQueries = new ActivityQueryService(turns, audit, outputs);
  const workspaceTasks = new WorkspaceTaskStore(stateDir);
  const checkpoints = new WorkspaceCheckpointStore(stateDir, {
    currentTurnSequence: () => activityQueries.currentTurnSequence(),
    now,
  });
  t.after(async () => {
    outputs.close();
    audit.close();
    turns.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    project,
    statePath: join(stateDir, "workspaces", workspaceId, "checkpoints.json"),
    turns,
    checkpoints,
    at: (value) => {
      instant = new Date(value);
    },
    inspect: () => inspectConversationHealth(
      { activityQueries, workspaceTasks, workspaceCheckpoints: checkpoints },
      { workspaceId, workspaceRoot: project, conversationScopeId: conversation },
    ),
  };
}
