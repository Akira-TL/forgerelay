import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { loadConfig, type ServerConfig } from "../runtime/config/config.js";
import { openDatabase } from "../runtime/state/db/client.js";
import { SqliteWorkspaceStore } from "./state/workspace-store.js";
import { WorkspaceRegistry } from "../workspaces.js";
import {
  checkoutTargetKey,
  fixture,
  git,
} from "./conversation-test-support.js";

test("a conversation reuses its checkout context", async (t) => {
  const { project, registry } = await fixture(t);

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const second = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });

  assert.equal(second.workspace.id, first.workspace.id);
  assert.deepEqual(second.agentsFiles, first.agentsFiles);
  assert.deepEqual(second.availableAgentsFiles, first.availableAgentsFiles);
  assert.deepEqual(second.workspace.skills, first.workspace.skills);
  assert.deepEqual(second.workspace.skillDiagnostics, first.workspace.skillDiagnostics);
  assert.deepEqual(second.workspace.agentProfiles, first.workspace.agentProfiles);
});

test("different conversations share one canonical workspace id for the same checkout", async (t) => {
  const { project, registry } = await fixture(t);

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const second = await registry.openWorkspace(project, { conversationScopeId: "chat-2" });
  const firstAgain = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const secondAgain = await registry.openWorkspace(project, { conversationScopeId: "chat-2" });

  assert.equal(second.workspace.id, first.workspace.id);
  assert.equal(second.workspace.root, first.workspace.root);
  assert.equal(firstAgain.workspace.id, first.workspace.id);
  assert.equal(secondAgain.workspace.id, first.workspace.id);
  assert.equal(first.includeBootstrapContext, true);
  assert.equal(second.includeBootstrapContext, true);
  assert.equal(firstAgain.includeBootstrapContext, false);
  assert.equal(secondAgain.includeBootstrapContext, false);
});

test("an explicit workspace id can be resumed by another conversation", async (t) => {
  const { project, registry } = await fixture(t);

  const original = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const automatic = await registry.openWorkspace(project, { conversationScopeId: "chat-2" });
  assert.equal(automatic.workspace.id, original.workspace.id);

  const resumed = await registry.openWorkspace(
    { workspaceId: original.workspace.id },
    { conversationScopeId: "chat-2" },
  );
  const repeated = await registry.openWorkspace(project, { conversationScopeId: "chat-2" });

  assert.equal(resumed.workspace.id, original.workspace.id);
  assert.equal(repeated.workspace.id, original.workspace.id);
  assert.equal(resumed.includeBootstrapContext, false);
});

test("newWorkspace compatibility no longer creates a duplicate checkout identity", async (t) => {
  const { project, registry } = await fixture(t);

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const compatible = await registry.openWorkspace(
    { path: project, newWorkspace: true },
    { conversationScopeId: "chat-1" },
  );
  const repeated = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });

  assert.equal(compatible.workspace.id, first.workspace.id);
  assert.equal(compatible.workspace.root, first.workspace.root);
  assert.equal(repeated.workspace.id, first.workspace.id);
});

test("newWorkspace compatibility suppresses unchanged bootstrap already delivered to the conversation", async (t) => {
  const { project, registry } = await fixture(t);

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const fresh = await registry.openWorkspace(
    { path: project, newWorkspace: true },
    { conversationScopeId: "chat-1" },
  );

  assert.equal(fresh.workspace.id, first.workspace.id);
  assert.equal(first.includeBootstrapContext, true);
  assert.equal(fresh.includeBootstrapContext, false);
});

test("closing the current checkout preserves identity and delivered project context", async (t) => {
  const { project, registry, store } = await fixture(t);

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const compatible = await registry.openWorkspace(
    { path: project, newWorkspace: true },
    { conversationScopeId: "chat-1" },
  );
  assert.equal(compatible.workspace.id, first.workspace.id);
  assert.equal(compatible.includeBootstrapContext, false);

  registry.closeWorkspace(compatible.workspace.id);
  assert.equal(store.getSession(first.workspace.id)?.status, "closed");
  assert.throws(() => registry.getWorkspace(first.workspace.id), /Unknown workspaceId/);

  const reopened = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  assert.equal(reopened.workspace.id, first.workspace.id);
  assert.equal(reopened.includeBootstrapContext, false);
  assert.equal(store.getSession(first.workspace.id)?.status, "active");
});

test("changed project instructions invalidate the delivered bootstrap fingerprint", async (t) => {
  const { project, registry } = await fixture(t);

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const fresh = await registry.openWorkspace(
    { path: project, newWorkspace: true },
    { conversationScopeId: "chat-1" },
  );
  assert.equal(fresh.workspace.id, first.workspace.id);
  assert.equal(fresh.includeBootstrapContext, false);

  await writeFile(join(project, "AGENTS.md"), "updated project instructions\n");
  const refreshed = await registry.openWorkspace(
    { workspaceId: fresh.workspace.id },
    { conversationScopeId: "chat-1" },
  );

  assert.notEqual(refreshed.contextFingerprint, first.contextFingerprint);
  assert.equal(refreshed.includeBootstrapContext, true);
  assert.equal(refreshed.agentsFiles.some((file) => file.content.includes("updated project instructions")), true);
});

test("project instructionNames replaces the AGENTS.md default and Project Local overrides Project scope", async (t) => {
  const { project, registry } = await fixture(t);
  await writeFile(join(project, "CLAUDE.md"), "claude project instructions\n");

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-context-sources" });
  assert.deepEqual(first.workspace.contextSources.instructionNames, ["AGENTS.md"]);
  assert.equal(first.agentsFiles.some((file) => file.path.endsWith("CLAUDE.md")), false);

  await writeFile(
    join(project, ".forgerelay", "config.json"),
    JSON.stringify({ instructionNames: ["AGENTS.md", "CLAUDE.md"] }) + "\n",
  );
  const projectConfigured = await registry.openWorkspace(
    { workspaceId: first.workspace.id },
    { conversationScopeId: "chat-context-sources" },
  );
  assert.deepEqual(projectConfigured.workspace.contextSources.instructionNames, ["AGENTS.md", "CLAUDE.md"]);
  assert.equal(projectConfigured.agentsFiles.some((file) => file.path.endsWith("CLAUDE.md")), true);
  assert.notEqual(projectConfigured.contextFingerprint, first.contextFingerprint);

  const localConfigDir = projectConfigured.workspace.project?.localConfigDir;
  assert.ok(localConfigDir);
  await mkdir(localConfigDir, { recursive: true });
  await writeFile(
    join(localConfigDir, "config.json"),
    JSON.stringify({ instructionNames: ["CLAUDE.md"] }) + "\n",
  );
  const localConfigured = await registry.openWorkspace(
    { workspaceId: first.workspace.id },
    { conversationScopeId: "chat-context-sources" },
  );
  assert.deepEqual(localConfigured.workspace.contextSources.instructionNames, ["CLAUDE.md"]);
  assert.equal(localConfigured.agentsFiles.some((file) => file.path.endsWith("AGENTS.md") && file.path.startsWith(project)), false);
  assert.equal(localConfigured.agentsFiles.some((file) => file.path.endsWith("CLAUDE.md")), true);
});

test("effective Skill source configuration participates in bootstrap fingerprinting", async (t) => {
  const { project, registry } = await fixture(t);
  const configPath = join(project, ".forgerelay", "config.json");
  await mkdir(join(project, ".empty-skills-a"), { recursive: true });
  await mkdir(join(project, ".empty-skills-b"), { recursive: true });
  await writeFile(configPath, JSON.stringify({ skillPaths: ["./.empty-skills-a"] }) + "\n");

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-skill-sources" });
  assert.deepEqual(first.workspace.contextSources.skillPaths, ["./.empty-skills-a"]);
  assert.deepEqual(first.workspace.skills, []);

  await writeFile(configPath, JSON.stringify({ skillPaths: ["./.empty-skills-b"] }) + "\n");
  const second = await registry.openWorkspace(
    { workspaceId: first.workspace.id },
    { conversationScopeId: "chat-skill-sources" },
  );
  assert.deepEqual(second.workspace.contextSources.skillPaths, ["./.empty-skills-b"]);
  assert.deepEqual(second.workspace.skills, []);
  assert.notEqual(second.contextFingerprint, first.contextFingerprint);
  assert.equal(second.includeBootstrapContext, true);
});

test("a missing selected system instruction source is explicit but does not block Workspace open", async (t) => {
  const { project, registry } = await fixture(t);
  const missing = join(project, "missing-system-instructions.md");
  await writeFile(
    join(project, ".forgerelay", "config.json"),
    JSON.stringify({ systemInstructionsPath: "./missing-system-instructions.md" }) + "\n",
  );

  const opened = await registry.openWorkspace(project, { conversationScopeId: "chat-missing-system" });
  assert.equal(opened.workspace.contextSources.systemInstructionsPath, missing);
  assert.equal(opened.agentsFiles.some((file) => file.path === missing), false);
  assert.deepEqual(
    opened.workspace.workspaceInstructions.find((state) => state.path === missing),
    { path: missing, status: "unavailable" },
  );
});

test("changed project Skill metadata refreshes when the Workspace is reopened", async (t) => {
  const { project, registry } = await fixture(t);
  const skillDir = join(project, ".agents", "skills", "live-skill");
  const skillPath = join(skillDir, "SKILL.md");
  await mkdir(skillDir, { recursive: true });
  await writeFile(skillPath, "---\nname: live-skill\ndescription: first description\n---\nfirst body\n");

  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-skill-refresh" });
  assert.equal(first.workspace.skills.find((skill) => skill.name === "live-skill")?.description, "first description");

  await writeFile(skillPath, "---\nname: live-skill\ndescription: updated description\n---\nupdated body\n");
  const refreshed = await registry.openWorkspace(
    { workspaceId: first.workspace.id },
    { conversationScopeId: "chat-skill-refresh" },
  );

  assert.equal(
    refreshed.workspace.skills.find((skill) => skill.name === "live-skill")?.description,
    "updated description",
  );
});

test("bootstrap context policy can skip automatic delivery and force a refresh", async (t) => {
  const { project, registry } = await fixture(t);

  const skipped = await registry.openWorkspace(
    { path: project, context: "none" },
    { conversationScopeId: "chat-1" },
  );
  assert.equal(skipped.includeBootstrapContext, false);

  const automatic = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  assert.equal(automatic.workspace.id, skipped.workspace.id);
  assert.equal(automatic.includeBootstrapContext, true);

  const repeated = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  assert.equal(repeated.includeBootstrapContext, false);

  const forced = await registry.openWorkspace(
    { workspaceId: repeated.workspace.id, context: "full" },
    { conversationScopeId: "chat-1" },
  );
  assert.equal(forced.includeBootstrapContext, true);
});

test("reopening a stale checkout reuses its canonical Workspace instead of exposing a duplicate handle", async (t) => {
  const context = await fixture(t);
  const old = await context.registry.openWorkspace(context.project, { conversationScopeId: "chat-old" });
  const database = openDatabase(context.stateDir);
  try {
    database.sqlite
      .prepare("update workspace_sessions set last_used_at = ? where id = ?")
      .run(new Date(Date.now() - 3 * 24 * 60 * 60 * 1_000).toISOString(), old.workspace.id);
  } finally {
    database.close();
  }

  const current = await context.registry.openWorkspace(context.project, {
    conversationScopeId: "chat-current",
  });
  const stale = await context.registry.listStaleWorkspaces(current.workspace);

  assert.equal(current.workspace.id, old.workspace.id);
  assert.deepEqual(stale, []);
});

test("a bound workspace stays recoverable after thirty idle days", async (t) => {
  const context = await fixture(t);
  const old = await context.registry.openWorkspace(context.project, { conversationScopeId: "chat-old" });
  context.closeStore(context.store);

  const database = openDatabase(context.stateDir);
  try {
    database.sqlite
      .prepare("update workspace_sessions set last_used_at = ? where id = ?")
      .run(new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000).toISOString(), old.workspace.id);
  } finally {
    database.close();
  }

  const restoredStore = context.openStore();
  const restoredRegistry = new WorkspaceRegistry(context.config, restoredStore);
  const current = await restoredRegistry.openWorkspace(context.project, {
    conversationScopeId: "chat-current",
  });
  const stale = await restoredRegistry.listStaleWorkspaces(current.workspace);

  assert.equal(current.workspace.id, old.workspace.id);
  assert.ok(restoredStore.getSession(old.workspace.id));
  assert.deepEqual(stale, []);
});

test("an unbound checkout Workspace identity survives thirty idle days", async (t) => {
  const context = await fixture(t);
  const orphan = await context.registry.openWorkspace(context.project);
  context.closeStore(context.store);

  const database = openDatabase(context.stateDir);
  try {
    database.sqlite
      .prepare("update workspace_sessions set last_used_at = ? where id = ?")
      .run(new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000).toISOString(), orphan.workspace.id);
  } finally {
    database.close();
  }

  const restoredStore = context.openStore();
  const restoredRegistry = new WorkspaceRegistry(context.config, restoredStore);
  const reopened = await restoredRegistry.openWorkspace(context.project);
  assert.equal(reopened.workspace.id, orphan.workspace.id);
  assert.ok(restoredStore.getSession(orphan.workspace.id));
});

test("closing the canonical checkout keeps one closed Workspace that can reopen by id or path", async (t) => {
  const { project, registry, store } = await fixture(t);
  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const second = await registry.openWorkspace(project, { conversationScopeId: "chat-2" });
  assert.equal(second.workspace.id, first.workspace.id);

  registry.closeWorkspace(first.workspace.id);

  assert.equal(store.getSession(first.workspace.id)?.status, "closed");
  assert.throws(() => registry.getWorkspace(first.workspace.id), /Unknown workspaceId/);
  const closedInventory = await registry.listWorkspaces({ workspaceId: first.workspace.id });
  assert.equal(closedInventory.workspaces[0]?.state, "closed");
  assert.equal(closedInventory.workspaces[0]?.workspaceId, first.workspace.id);

  const reopenedById = await registry.openWorkspace(
    { workspaceId: first.workspace.id },
    { conversationScopeId: "chat-2" },
  );
  assert.equal(reopenedById.workspace.id, first.workspace.id);
  registry.closeWorkspace(first.workspace.id);

  const reopenedByPath = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  assert.equal(reopenedByPath.workspace.id, first.workspace.id);
});

test("deleting a closed checkout removes ForgeRelay identity without touching project files", async (t) => {
  const { project, registry, store } = await fixture(t);
  const sentinel = join(project, "keep-me.txt");
  await writeFile(sentinel, "preserve checkout\n");
  const opened = await registry.openWorkspace(project, { conversationScopeId: "chat-delete" });

  registry.closeWorkspace(opened.workspace.id);
  registry.deleteWorkspace(opened.workspace.id);

  assert.equal(store.getSession(opened.workspace.id), undefined);
  assert.equal((await stat(project)).isDirectory(), true);
  assert.equal((await stat(sentinel)).isFile(), true);
  const reopened = await registry.openWorkspace(project, { conversationScopeId: "chat-delete" });
  assert.notEqual(reopened.workspace.id, opened.workspace.id);
});

test("conversation bindings distinguish canonical projects", async (t) => {
  const { root, project, registry } = await fixture(t);
  const otherProject = join(root, "other-project");
  await mkdir(otherProject);
  await writeFile(join(otherProject, "AGENTS.md"), "other project instructions\n");

  const firstProjectOpen = await registry.openWorkspace(project, {
    conversationScopeId: "chat-1",
  });
  const otherProjectOpen = await registry.openWorkspace(otherProject, {
    conversationScopeId: "chat-1",
  });
  const repeatedProjectOpen = await registry.openWorkspace(project, {
    conversationScopeId: "chat-1",
  });
  const repeatedOtherProjectOpen = await registry.openWorkspace(otherProject, {
    conversationScopeId: "chat-1",
  });

  assert.equal(repeatedProjectOpen.workspace.id, firstProjectOpen.workspace.id);
  assert.equal(repeatedOtherProjectOpen.workspace.id, otherProjectOpen.workspace.id);
  assert.notEqual(otherProjectOpen.workspace.id, firstProjectOpen.workspace.id);
});

test("concurrent checkout opens across conversations coalesce to one Workspace identity", async (t) => {
  const { project, registry } = await fixture(t);

  const opens = await Promise.all([
    registry.openWorkspace(project, { conversationScopeId: "chat-1" }),
    registry.openWorkspace(project, { conversationScopeId: "chat-2" }),
  ]);

  assert.equal(new Set(opens.map((open) => open.workspace.id)).size, 1);
  assert.deepEqual(opens[0].agentsFiles, opens[1].agentsFiles);
  assert.deepEqual(opens[0].availableAgentsFiles, opens[1].availableAgentsFiles);
  assert.deepEqual(opens.map((open) => open.includeBootstrapContext), [true, true]);
});

test("a checkout without a conversation scope still reuses the directory workspace", async (t) => {
  const { project, registry } = await fixture(t);

  const first = await registry.openWorkspace(project);
  const second = await registry.openWorkspace(project);

  assert.equal(second.workspace.id, first.workspace.id);
  assert.equal(first.includeBootstrapContext, true);
  assert.equal(second.includeBootstrapContext, true);
});

test("checkout reuse survives a registry restart", async (t) => {
  const context = await fixture(t);
  const first = await context.registry.openWorkspace(context.project, {
    conversationScopeId: "chat-1",
  });
  context.closeStore(context.store);

  const restoredStore = context.openStore();
  const restoredRegistry = new WorkspaceRegistry(context.config, restoredStore);
  const restored = await restoredRegistry.openWorkspace(context.project, {
    conversationScopeId: "chat-1",
  });

  assert.equal(restored.workspace.id, first.workspace.id);
});

test("legacy duplicate checkout records fold to one canonical Workspace with alias compatibility", async (t) => {
  const context = await fixture(t);
  const original = await context.registry.openWorkspace(context.project);
  const canonicalId = original.workspace.id;
  const legacyAliasId = "ws_aaaaaaaaaa";
  const targetKey = checkoutTargetKey(await realpath(context.project));
  context.closeStore(context.store);

  const database = openDatabase(context.stateDir);
  try {
    database.sqlite.prepare(`
      update workspace_sessions
         set status = 'inactive', created_at = ?, last_used_at = ?
       where id = ?
    `).run("2026-08-20T00:00:00.000Z", "2026-08-21T00:00:00.000Z", canonicalId);
    database.sqlite.prepare(`
      insert into workspace_sessions (
        id, root, status, mode, managed, created_at, last_used_at
      ) values (?, ?, 'active', 'checkout', 'false', ?, ?)
    `).run(
      legacyAliasId,
      context.project,
      "2026-08-22T00:00:00.000Z",
      "2026-08-25T00:00:00.000Z",
    );
    database.sqlite.prepare(`
      insert into workspace_conversation_bindings (
        conversation_scope_id, target_key, workspace_session_id, created_at, last_used_at
      ) values (?, ?, ?, ?, ?)
    `).run(
      "chat-legacy-alias",
      targetKey,
      legacyAliasId,
      "2026-08-22T00:00:00.000Z",
      "2026-08-25T00:00:00.000Z",
    );
  } finally {
    database.close();
  }

  const restoredStore = context.openStore();
  const restoredRegistry = new WorkspaceRegistry(context.config, restoredStore);
  const sessions = restoredStore.listSessions({ mode: "checkout" })
    .filter((session) => session.root === context.project);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.id, canonicalId);
  assert.equal(sessions[0]?.createdAt, "2026-08-20T00:00:00.000Z");
  assert.equal(sessions[0]?.lastUsedAt, "2026-08-25T00:00:00.000Z");
  assert.equal(sessions[0]?.status, "active");
  assert.equal(restoredStore.getSession(legacyAliasId)?.id, canonicalId);
  assert.equal(
    restoredStore.getConversationBinding("chat-legacy-alias", targetKey)?.workspaceSessionId,
    canonicalId,
  );

  const reopenedAlias = await restoredRegistry.openWorkspace(
    { workspaceId: legacyAliasId },
    { conversationScopeId: "chat-reopen-legacy-alias" },
  );
  assert.equal(reopenedAlias.workspace.id, canonicalId);

  restoredRegistry.closeWorkspace(legacyAliasId);
  assert.throws(() => restoredRegistry.getWorkspace(canonicalId), /Unknown workspaceId/);
  assert.throws(() => restoredRegistry.getWorkspace(legacyAliasId), /Unknown workspaceId/);
});

test("a failed first context load does not consume bootstrap", async (t) => {
  const { project, config, store, registry } = await fixture(t);
  const projectConfigPath = join(project, ".forgerelay", "config.json");
  await writeFile(projectConfigPath, JSON.stringify({ systemInstructionsPath: "." }) + "\n");
  const failingRegistry = new WorkspaceRegistry(config, store);

  await assert.rejects(
    () => failingRegistry.openWorkspace(project, { conversationScopeId: "chat-1" }),
    /EISDIR|directory/i,
  );

  await writeFile(projectConfigPath, "{}\n");
  const successfulOpen = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  assert.equal(successfulOpen.includeBootstrapContext, true);
});

test("a context-loading failure preserves a valid checkout binding", async (t) => {
  const { project, config, store, registry } = await fixture(t);
  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const projectConfigPath = join(project, ".forgerelay", "config.json");
  await writeFile(projectConfigPath, JSON.stringify({ systemInstructionsPath: "." }) + "\n");
  const failingRegistry = new WorkspaceRegistry(config, store);

  await assert.rejects(
    () => failingRegistry.openWorkspace(project, { conversationScopeId: "chat-1" }),
    /EISDIR|directory/i,
  );

  await writeFile(projectConfigPath, "{}\n");
  const recovered = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  assert.equal(recovered.workspace.id, first.workspace.id);
});

test("a deleted checkout is replaced with a new workspace", async (t) => {
  const { project, registry } = await fixture(t);
  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });

  await rm(project, { recursive: true, force: true });
  const replacement = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });

  assert.notEqual(replacement.workspace.id, first.workspace.id);
  assert.equal((await stat(project)).isDirectory(), true);
});

test("canonical checkout identity remains stable when the requested target starts missing", async (t) => {
  const { project, registry } = await fixture(t);
  const missingTarget = join(project, "generated", "checkout");

  const first = await registry.openWorkspace(missingTarget, { conversationScopeId: "chat-1" });
  const second = await registry.openWorkspace(missingTarget, { conversationScopeId: "chat-1" });

  assert.equal(first.workspace.root, missingTarget);
  assert.equal(second.workspace.id, first.workspace.id);
});

test("canonical checkout identity survives equivalent path and symlink aliases", async (t) => {
  const { root, project, registry } = await fixture(t);

  const direct = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const equivalent = await registry.openWorkspace(join(project, "..", "project"), {
    conversationScopeId: "chat-1",
  });

  assert.equal(equivalent.workspace.id, direct.workspace.id);

  if (platform() === "win32") return;

  const alias = join(root, "project-alias");
  await symlink(project, alias, "dir");
  const aliased = await registry.openWorkspace(alias, { conversationScopeId: "chat-1" });

  assert.equal(aliased.workspace.id, direct.workspace.id);
});

test("canonical checkout identity survives macOS var path aliases", { skip: platform() !== "darwin" }, async (t) => {
  const context = await fixture(t);
  const macAlias = context.root.startsWith("/private/var/")
    ? `/var/${context.root.slice("/private/var/".length)}`
    : context.root.startsWith("/var/")
      ? `/private/var/${context.root.slice("/var/".length)}`
      : undefined;
  if (!macAlias) {
    t.skip("temporary directory is not under /var");
    return;
  }

  const aliasConfig = loadConfig({
    FORGERELAY_CONFIG_DIR: join(context.root, ".alias-config"),
    FORGERELAY_ALLOWED_ROOTS: `${context.root},${macAlias}`,
    FORGERELAY_WORKTREE_ROOT: join(context.root, ".worktrees"),
    FORGERELAY_AGENT_DIR: join(context.root, "agent"),
    FORGERELAY_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    PORT: "1",
  });
  const aliasRegistry = new WorkspaceRegistry(aliasConfig, context.store);

  const direct = await context.registry.openWorkspace(context.project, {
    conversationScopeId: "chat-1",
  });
  const aliased = await aliasRegistry.openWorkspace(
    `${macAlias}/${context.project.slice(context.root.length + 1)}`,
    { conversationScopeId: "chat-1" },
  );

  assert.equal(aliased.workspace.id, direct.workspace.id);
});

test("an invalid persisted checkout binding is not reused", async (t) => {
  const context = await fixture(t);
  const first = await context.registry.openWorkspace(context.project, {
    conversationScopeId: "chat-1",
  });
  context.closeStore(context.store);

  const database = openDatabase(context.stateDir);
  try {
    database.sqlite
      .prepare("update workspace_sessions set mode = 'worktree' where id = ?")
      .run(first.workspace.id);
  } finally {
    database.close();
  }

  const restoredStore = context.openStore();
  const restoredRegistry = new WorkspaceRegistry(context.config, restoredStore);
  const replacement = await restoredRegistry.openWorkspace(context.project, {
    conversationScopeId: "chat-1",
  });

  assert.notEqual(replacement.workspace.id, first.workspace.id);
});

test("an inactive persisted checkout binding is not reused", async (t) => {
  const context = await fixture(t);
  const first = await context.registry.openWorkspace(context.project, {
    conversationScopeId: "chat-1",
  });
  context.closeStore(context.store);

  const database = openDatabase(context.stateDir);
  try {
    database.sqlite
      .prepare("update workspace_sessions set status = 'inactive' where id = ?")
      .run(first.workspace.id);
  } finally {
    database.close();
  }

  const restoredRegistry = new WorkspaceRegistry(context.config, context.openStore());
  const replacement = await restoredRegistry.openWorkspace(context.project, {
    conversationScopeId: "chat-1",
  });

  assert.notEqual(replacement.workspace.id, first.workspace.id);
});

test("a checkout replaced by a file reports the filesystem error", async (t) => {
  const context = await fixture(t);
  const target = join(context.root, "file-target");
  await context.registry.openWorkspace(target, { conversationScopeId: "chat-1" });
  await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  await writeFile(target, "not a directory\n");

  await assert.rejects(
    () => context.registry.openWorkspace(target, { conversationScopeId: "chat-1" }),
    /Workspace root must be a directory/,
  );
});

test("unexpected storage errors are not mistaken for stale bindings", async (t) => {
  const context = await fixture(t);
  const first = await context.registry.openWorkspace(context.project, { conversationScopeId: "chat-1" });
  const targetKey = checkoutTargetKey(await realpath(context.project));
  context.closeStore(context.store);

  await assert.rejects(
    () => context.registry.openWorkspace(context.project, { conversationScopeId: "chat-1" }),
  );

  const restoredStore = context.openStore();
  assert.equal(
    restoredStore.getConversationBinding("chat-1", targetKey)?.workspaceSessionId,
    first.workspace.id,
  );
});

test("unexpected filesystem errors are propagated without replacing the binding", {
  skip: platform() === "win32",
}, async (t) => {
  const context = await fixture(t);
  const first = await context.registry.openWorkspace(context.project, { conversationScopeId: "chat-1" });
  const targetKey = checkoutTargetKey(await realpath(context.project));
  const loopA = join(context.root, "loop-a");
  const loopB = join(context.root, "loop-b");

  await symlink(loopB, loopA, "dir");
  await symlink(loopA, loopB, "dir");
  context.closeStore(context.store);

  const database = openDatabase(context.stateDir);
  try {
    database.sqlite
      .prepare("update workspace_sessions set root = ? where id = ?")
      .run(loopA, first.workspace.id);
  } finally {
    database.close();
  }

  const restoredStore = context.openStore();
  const restoredRegistry = new WorkspaceRegistry(context.config, restoredStore);
  await assert.rejects(
    () => restoredRegistry.openWorkspace(context.project, { conversationScopeId: "chat-1" }),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ELOOP",
  );

  const binding = restoredStore.getConversationBinding("chat-1", targetKey);
  assert.equal(binding?.workspaceSessionId, first.workspace.id);
  assert.equal(restoredStore.getSession(first.workspace.id)?.root, loopA);
});
