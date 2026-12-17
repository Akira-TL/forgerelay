import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalProviderSessionNotHeldError } from "../../external/external-sessions.js";
import { ClaudeExternalProviderSessions } from "./claude-external-sessions.js";
import { CLAUDE_INBOX_LINE_LIMIT, claudeInboxFrame } from "./claude-inbox-delivery.js";

const root = await mkdtemp(join(tmpdir(), "fr-claude-inbox-"));
const servers: Server[] = [];
try {
  const workspace = join(root, "work");
  const claudeConfig = join(root, "cfg");
  const agentsFile = join(root, "agents.json");
  const fakeClaude = join(root, "fake-claude.mjs");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(claudeConfig, "sessions"), { recursive: true });
  await writeFile(fakeClaude, [
    `#!${process.execPath}`,
    "import { readFileSync } from 'node:fs';",
    `process.stdout.write(readFileSync(${JSON.stringify(agentsFile)}, 'utf8'));`,
  ].join("\n"));
  await chmod(fakeClaude, 0o755);

  const sessionId = "11111111-1111-4111-8111-111111111111";
  const pid = 4242;
  const socketPath = join(root, "inbox.sock");
  const token = "token-that-must-never-be-sent";
  await writeFile(join(claudeConfig, "sessions", `${pid}.abc.key`), token);
  await writeAgents([{ pid, cwd: workspace, kind: "interactive", sessionId, status: "busy" }]);

  const env = {
    ...process.env,
    CLAUDE_COMMAND: fakeClaude,
    CLAUDE_CONFIG_DIR: claudeConfig,
    CLAUDE_CODE_MESSAGING_TOKEN: token,
  };
  const sessions = new ClaudeExternalProviderSessions(undefined, env, { settleMs: 100, platform: "linux" });

  const accepting = await inbox(socketPath, "accept");
  await writeRecord({ peerProtocol: 1, messagingSocketPath: socketPath });
  const message = "Please run the \"tests\"\nand report — ✓";
  const delivered = await sessions.deliver({ providerSessionId: sessionId, message });
  assert.deepEqual(delivered, {
    outcome: "delivered",
    observed: { held: true, status: "busy", providerStatus: "busy" },
  });
  await accepting.closed;
  const raw = accepting.received.join("");
  assert.equal(raw, `${claudeInboxFrame(sessionId, message)}\n`);
  const lines = raw.split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  const frame = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(frame), ["type", "session_id", "message"]);
  assert.deepEqual(frame, { type: "user", session_id: sessionId, message: { role: "user", content: message } });
  assert.doesNotMatch(raw, /"auth"|token|from_mode|fromMode/);
  assert.equal(raw.includes(token), false);
  await close(accepting.server);

  const refusing = await inbox(socketPath, "destroy");
  const refused = await sessions.deliver({ providerSessionId: sessionId, message: "hello" });
  assert.equal(refused.outcome, "refused");
  assert.match(refused.reason ?? "", /closed the connection|dropped the connection/);
  assert.equal(refusing.received.join(""), `${claudeInboxFrame(sessionId, "hello")}\n`);
  await close(refusing.server);

  const gated = await inbox(socketPath, "accept");
  for (const record of [
    { peerProtocol: 2, messagingSocketPath: socketPath },
    { messagingSocketPath: socketPath },
    { peerProtocol: "1", messagingSocketPath: socketPath },
    { peerProtocol: 1 },
    { peerProtocol: 1, messagingSocketPath: socketPath, sessionId: "22222222-2222-4222-8222-222222222222" },
  ]) {
    await writeRecord(record);
    const result = await sessions.deliver({ providerSessionId: sessionId, message: "gated" });
    assert.equal(result.outcome, "unsupported", JSON.stringify(record));
    assert.ok(result.reason);
  }
  await writeRecord({ peerProtocol: 2, messagingSocketPath: socketPath });
  assert.match((await sessions.deliver({ providerSessionId: sessionId, message: "x" })).reason ?? "", /peerProtocol 2/);

  await writeRecord({ peerProtocol: 1, messagingSocketPath: socketPath });
  const tooLong = await sessions.deliver({
    providerSessionId: sessionId,
    message: "\"".repeat(CLAUDE_INBOX_LINE_LIMIT / 2),
  });
  assert.equal(tooLong.outcome, "unsupported");
  assert.match(tooLong.reason ?? "", /line limit/);

  const windows = new ClaudeExternalProviderSessions(undefined, env, { settleMs: 100, platform: "win32" });
  assert.equal((await windows.deliver({ providerSessionId: sessionId, message: "x" })).outcome, "unsupported");
  assert.equal(gated.connections, 0);
  await close(gated.server);

  await writeRecord({ peerProtocol: 1, messagingSocketPath: join(root, "missing.sock") });
  const missingSocket = await sessions.deliver({ providerSessionId: sessionId, message: "x" });
  assert.equal(missingSocket.outcome, "unsupported");
  assert.match(missingSocket.reason ?? "", /socket is unavailable/);

  await rm(join(claudeConfig, "sessions", `${pid}.json`));
  assert.equal((await sessions.deliver({ providerSessionId: sessionId, message: "x" })).outcome, "unsupported");

  await writeAgents([{ cwd: workspace, kind: "interactive", sessionId, status: "idle" }]);
  assert.equal((await sessions.deliver({ providerSessionId: sessionId, message: "x" })).outcome, "unsupported");

  await writeAgents([]);
  await assert.rejects(
    sessions.deliver({ providerSessionId: sessionId, message: "x" }),
    ExternalProviderSessionNotHeldError,
  );

  async function writeAgents(entries: unknown[]): Promise<void> {
    await writeFile(agentsFile, JSON.stringify(entries));
  }

  async function writeRecord(fields: Record<string, unknown>): Promise<void> {
    await writeFile(join(claudeConfig, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, ...fields }));
  }
} finally {
  await Promise.all(servers.map((server) => close(server)));
  await rm(root, { recursive: true, force: true });
}

async function inbox(path: string, mode: "accept" | "destroy") {
  const received: string[] = [];
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const state = { received, closed, connections: 0, server: undefined as unknown as Server };
  const server = createServer((socket: Socket) => {
    state.connections += 1;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received.push(chunk);
      if (mode === "destroy") socket.destroy();
    });
    socket.on("end", () => socket.end());
    socket.on("close", () => resolveClosed());
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  servers.push(server);
  state.server = server;
  return state;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}
