import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { databasePath, inspectPendingMigrations, prepareStateDatabase } from "../../runtime/state/db/client.js";
import {
  readRunVersionRecord,
  runVersionRecordPath,
  writeRunVersionRecord,
  type RunVersionRecordRead,
} from "./run-version-record.js";
import {
  claudeAgentSdkNotice,
  inspectClaudeAgentSdk,
  inspectInitNotices,
  inspectServeStartup,
} from "./startup-notices.js";
import {
  applicableUpgradeNotes,
  classifyVersionTransition,
  formatVersionRanges,
  migrationNotice,
  UPGRADE_NOTES,
  versionTransitionNotices,
  type UpgradeNote,
} from "./upgrade-notes.js";

const packageVersion = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
  version: string;
}).version;

const notes: UpgradeNote[] = [
  { introducedIn: "1.4.0-beta.1", text: "beta note" },
  { introducedIn: "1.5.0", text: "minor note" },
];

function present(lastRunVersion: string, highestRunVersion = lastRunVersion): RunVersionRecordRead {
  return { state: "present", record: { lastRunVersion, highestRunVersion, updatedAt: "" } };
}

const sdkInstalled = async () => ({}) as never;
const sdkMissing = async () => undefined;
const enabledClaude = { subagents: true, externalProviderSessions: { claude: "read" as const } };
const disabledFeatures = { subagents: false, externalProviderSessions: {} };

assert.deepEqual(classifyVersionTransition({ state: "absent" }, false, "1.4.0"), { kind: "fresh-install" });
assert.deepEqual(versionTransitionNotices({ kind: "fresh-install" }, "1.4.0", notes), []);
assert.deepEqual(classifyVersionTransition(present("1.4.0"), true, "1.4.0"), { kind: "unchanged" });
assert.deepEqual(versionTransitionNotices({ kind: "unchanged" }, "1.4.0", notes), []);

{
  const transition = classifyVersionTransition(present("1.3.6-beta.2"), true, "1.4.0-beta.1");
  assert.deepEqual(transition, { kind: "upgrade", from: "1.3.6-beta.2", seen: "1.3.6-beta.2" });
  assert.deepEqual(applicableUpgradeNotes(transition, "1.4.0-beta.1", notes).map((note) => note.text), ["beta note"]);
  const [notice] = versionTransitionNotices(transition, "1.4.0-beta.1", notes);
  assert.equal(notice?.level, "notice");
  assert.equal(notice?.text, "Upgraded from 1.3.6-beta.2 to 1.4.0-beta.1. Upgrade notes:");
  assert.deepEqual(notice?.items, ["[1.4.0-beta.1] beta note"]);
  assert.equal(
    applicableUpgradeNotes(transition, "1.4.0-beta.1").length,
    UPGRADE_NOTES.filter((note) => note.introducedIn === "1.4.0-beta.1").length,
  );
}

{
  const transition = classifyVersionTransition(present("1.4.0-beta.1"), true, "1.5.0");
  assert.deepEqual(applicableUpgradeNotes(transition, "1.5.0", notes).map((note) => note.text), ["minor note"]);
  const patch = classifyVersionTransition(present("1.4.0-beta.1"), true, "1.4.0-beta.2");
  assert.equal(patch.kind, "upgrade");
  assert.deepEqual(versionTransitionNotices(patch, "1.4.0-beta.2", notes), []);
  const crossing = classifyVersionTransition(present("1.3.0"), true, "1.5.0");
  assert.equal(versionTransitionNotices(crossing, "1.5.0", notes)[0]?.items?.length, 2);
}

{
  const transition = classifyVersionTransition(present("1.5.0"), true, "1.4.0");
  assert.deepEqual(transition, { kind: "downgrade", from: "1.5.0", highest: "1.5.0" });
  const [warning] = versionTransitionNotices(transition, "1.4.0", notes);
  assert.equal(warning?.level, "warning");
  assert.match(warning?.text ?? "", /^Downgrade detected: ForgeRelay 1\.4\.0 is older than 1\.5\.0/);
  assert.match(warning?.text ?? "", /may not be readable/);
  const backAndForth = classifyVersionTransition(present("1.4.0", "1.5.0"), true, "1.4.0");
  assert.equal(backAndForth.kind, "downgrade");
  assert.match(versionTransitionNotices(backAndForth, "1.4.0", notes)[0]?.text ?? "", /1\.5\.0 \(last run: 1\.4\.0\)/);
  const returned = classifyVersionTransition(present("1.4.0", "1.5.0"), true, "1.5.0");
  assert.deepEqual(returned, { kind: "unchanged" });
}

{
  const transition = classifyVersionTransition({ state: "absent" }, true, "1.5.0");
  assert.equal(transition.kind, "untracked-upgrade");
  const [notice] = versionTransitionNotices(transition, "1.5.0", notes);
  assert.equal(notice?.text, "Upgraded to 1.5.0; the previous version was not recorded. Upgrade notes:");
  assert.equal(notice?.items?.length, 2);
  const invalid = classifyVersionTransition({ state: "invalid", reason: "bad json" }, true, "1.5.0");
  assert.match(versionTransitionNotices(invalid, "1.5.0", notes)[0]?.text ?? "", /record is unreadable \(bad json\)/);
  assert.deepEqual(
    classifyVersionTransition({ state: "invalid", reason: "x" }, false, "1.5.0"),
    { kind: "fresh-install" },
  );
}

assert.equal(formatVersionRanges([20, 21, 22, 23]), "20-23");
assert.equal(formatVersionRanges([5, 7, 8, 9, 12]), "5, 7-9, 12");
assert.equal(formatVersionRanges([3]), "3");
assert.equal(migrationNotice([], "executed"), undefined);
assert.equal(
  migrationNotice([21, 20, 23, 22], "executed")?.text,
  "Applied local state database migrations 20-23 during this start.",
);
assert.equal(
  migrationNotice([24], "pending")?.text,
  "The next `forgerelay serve` applies local state database migration 24.",
);

assert.equal(await inspectClaudeAgentSdk(disabledFeatures, sdkMissing), undefined);
const claudeOff = { subagents: true, externalProviderSessions: { claude: "off" as const } };
assert.equal(await inspectClaudeAgentSdk(claudeOff, sdkMissing), undefined);
assert.deepEqual(
  await inspectClaudeAgentSdk({ subagents: false, externalProviderSessions: { claude: "write" } }, sdkMissing),
  { state: "not-checked", reason: "subagents are disabled" },
);
assert.deepEqual(await inspectClaudeAgentSdk(enabledClaude, sdkInstalled), { state: "installed" });
assert.deepEqual(await inspectClaudeAgentSdk(enabledClaude, sdkMissing), { state: "missing" });
assert.deepEqual(
  await inspectClaudeAgentSdk(enabledClaude, async () => { throw new Error("broken install"); }),
  { state: "error", message: "broken install" },
);
assert.equal(claudeAgentSdkNotice(enabledClaude, { state: "installed" }), undefined);
{
  const notice = claudeAgentSdkNotice(enabledClaude, { state: "missing" });
  assert.equal(notice?.level, "warning");
  assert.match(notice?.text ?? "", /^externalProviderSessions\.claude is "read", but the optional package/);
  assert.match(notice?.text ?? "", /cannot read Claude session records/);
  assert.match(notice?.text ?? "", /npm install -g @anthropic-ai\/claude-agent-sdk/);
}

const root = mkdtempSync(join(tmpdir(), "forgerelay-upgrade-notes-"));
try {
  {
    const stateDir = join(root, "record");
    assert.deepEqual(readRunVersionRecord(stateDir), { state: "absent" });
    const first = writeRunVersionRecord(stateDir, "1.5.0", { state: "absent" }, new Date("2026-01-01T00:00:00Z"));
    assert.deepEqual(first, {
      lastRunVersion: "1.5.0",
      highestRunVersion: "1.5.0",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const stored = JSON.parse(readFileSync(runVersionRecordPath(stateDir), "utf8")) as Record<string, unknown>;
    assert.deepEqual(stored, { schema: 1, ...first });
    const downgraded = writeRunVersionRecord(stateDir, "1.4.0", readRunVersionRecord(stateDir));
    assert.equal(downgraded.lastRunVersion, "1.4.0");
    assert.equal(downgraded.highestRunVersion, "1.5.0");
    writeFileSync(runVersionRecordPath(stateDir), "{not json");
    assert.equal(readRunVersionRecord(stateDir).state, "invalid");
    writeFileSync(runVersionRecordPath(stateDir), JSON.stringify({ schema: 1, lastRunVersion: "nope" }));
    assert.equal(readRunVersionRecord(stateDir).state, "invalid");
  }

  {
    const stateDir = join(root, "migrations");
    const fresh = prepareStateDatabase(stateDir);
    assert.equal(fresh.existedBefore, false);
    assert.ok(fresh.executedMigrations.length >= 23);
    assert.deepEqual(fresh.executedMigrations.slice(0, 3), [1, 2, 3]);
    assert.deepEqual(prepareStateDatabase(stateDir), { existedBefore: true, executedMigrations: [] });
    assert.deepEqual(inspectPendingMigrations(stateDir), []);
    assert.equal(inspectPendingMigrations(join(root, "missing")), undefined);
    const sqlite = new Database(databasePath(stateDir));
    sqlite.prepare("delete from forgerelay_schema_migrations where version >= 20 and version <= 23").run();
    sqlite.close();
    assert.deepEqual(inspectPendingMigrations(stateDir), [20, 21, 22, 23]);
    const initNotices = await inspectInitNotices(stateDir, "9.0.0", disabledFeatures);
    const texts = initNotices.map((notice) => notice.text);
    assert.ok(texts.includes("The next `forgerelay serve` applies local state database migrations 20-23."));
    assert.ok(texts.some((text) => text.startsWith("Upgraded to 9.0.0; the previous version was not recorded.")));
  }

  {
    const stateDir = join(root, "serve-inspection");
    writeRunVersionRecord(stateDir, "1.3.6-beta.2", { state: "absent" });
    const inspection = await inspectServeStartup(
      stateDir,
      "1.4.0-beta.1",
      { existedBefore: true, executedMigrations: [20, 21, 22, 23] },
      enabledClaude,
      sdkMissing,
    );
    assert.equal(inspection.record.state, "present");
    assert.deepEqual(inspection.claudeAgentSdk, { state: "missing" });
    assert.deepEqual(inspection.notices.map((notice) => notice.level), ["warning", "notice", "notice"]);
    assert.equal(inspection.notices[1]?.text, "Upgraded from 1.3.6-beta.2 to 1.4.0-beta.1. Upgrade notes:");
    assert.equal(inspection.notices[2]?.text, "Applied local state database migrations 20-23 during this start.");
    const freshInstall = await inspectServeStartup(
      join(root, "serve-fresh"),
      "1.4.0-beta.1",
      { existedBefore: false, executedMigrations: [1, 2, 3] },
      disabledFeatures,
    );
    assert.deepEqual(freshInstall.notices, []);
    const unchanged = await inspectServeStartup(
      stateDir,
      "1.3.6-beta.2",
      { existedBefore: true, executedMigrations: [] },
      { subagents: true, externalProviderSessions: { claude: "write" } },
      sdkMissing,
    );
    assert.deepEqual(unchanged.notices.map((notice) => notice.level), ["warning"]);
  }

  {
    const stateDir = join(root, "init-config");
    const notices = await inspectInitNotices(stateDir, "1.4.0-beta.1", enabledClaude, sdkMissing);
    assert.deepEqual(notices.map((notice) => notice.level), ["warning"]);
    assert.deepEqual(await inspectInitNotices(stateDir, "1.4.0-beta.1", disabledFeatures), []);
  }

  await verifyServeRecordsOnlyAfterListening(join(root, "serve"));
  verifyInitShowsUpgradeNotes(join(root, "init"));
} finally {
  rmSync(root, { recursive: true, force: true });
}

async function verifyServeRecordsOnlyAfterListening(base: string): Promise<void> {
  const configDir = join(base, "config");
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(configDir, "config.json"), `${JSON.stringify({ allowedRoots: [projectRoot], stateDir })}\n`);
  writeFileSync(join(configDir, "auth.json"), `${JSON.stringify({
    ownerToken: "upgrade-notes-test-owner-token-0123456789",
    instanceId: "fr_upgrade_notes_test",
  })}\n`);
  writeRunVersionRecord(stateDir, "1.3.6-beta.2", { state: "absent" });

  const blocker = createNetServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const busyPort = (blocker.address() as AddressInfo).port;
  try {
    const failed = await runServe(configDir, busyPort, false);
    assert.notEqual(failed.code, 0, failed.output);
    assert.doesNotMatch(failed.output, /forgerelay listening on/);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
  const afterFailure = readRunVersionRecord(stateDir);
  assert.equal(afterFailure.state === "present" && afterFailure.record.lastRunVersion, "1.3.6-beta.2");

  const started = await runServe(configDir, busyPort, true);
  assert.match(started.output, new RegExp(`forgerelay listening on http://127\\.0\\.0\\.1:${busyPort}/mcp`));
  assert.ok(started.output.includes(`Upgraded from 1.3.6-beta.2 to ${packageVersion}.`));
  assert.doesNotMatch(started.output, /upgrade-notes-test-owner-token/);
  const afterStart = readRunVersionRecord(stateDir);
  assert.equal(afterStart.state === "present" && afterStart.record.lastRunVersion, packageVersion);
}

function verifyInitShowsUpgradeNotes(base: string): void {
  const configDir = join(base, "config");
  const stateDir = join(base, "state");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), `${JSON.stringify({ allowedRoots: [base], stateDir })}\n`);
  writeFileSync(join(configDir, "auth.json"), `${JSON.stringify({
    ownerToken: "upgrade-notes-init-owner-token-0123456789",
    instanceId: "fr_upgrade_notes_init",
  })}\n`);
  writeRunVersionRecord(stateDir, "1.3.6-beta.2", { state: "absent" });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FORGERELAY_")));
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "init"], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 20_000,
    env: { ...env, FORGERELAY_CONFIG_DIR: configDir },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already configured/);
  assert.ok(result.stdout.includes(`Upgraded from 1.3.6-beta.2 to ${packageVersion}.`));
  assert.doesNotMatch(result.stdout, /upgrade-notes-init-owner-token/);
  const record = readRunVersionRecord(stateDir);
  assert.equal(record.state === "present" && record.record.lastRunVersion, "1.3.6-beta.2");
}

function runServe(
  configDir: string,
  port: number,
  stopWhenReady: boolean,
): Promise<{ code: number | null; output: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FORGERELAY_")));
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "serve", "--port", String(port)], {
    cwd: process.cwd(),
    env: { ...env, FORGERELAY_CONFIG_DIR: configDir, NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const onData = (chunk: Buffer) => {
    output += chunk.toString();
    if (stopWhenReady && output.includes("forgerelay listening on")) {
      setTimeout(() => child.kill("SIGTERM"), 300);
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  return new Promise((resolve) => {
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
