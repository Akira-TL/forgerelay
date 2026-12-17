import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface FakeCodexThread {
  id: string;
  cwd: string;
  status: { type: string; activeFlags?: string[] };
  source?: string;
  name?: string | null;
  createdAt?: number;
  ephemeral?: boolean;
}

export interface FakeCodexState {
  threads: FakeCodexThread[];
  loaded: string[];
  proxyError?: string;
  readError?: boolean;
  queue?: { exitCode: number; stdout?: string; stderr?: string };
  exec?: { exitCode: number; stdout?: string; stderr?: string };
}

export interface FakeCodexCall {
  argv: string[];
  codexHome?: string;
  request?: { method: string; params: unknown };
}

export interface FakeCodex {
  command: string;
  env: NodeJS.ProcessEnv;
  setState(state: FakeCodexState): Promise<void>;
  calls(): Promise<FakeCodexCall[]>;
  clearCalls(): Promise<void>;
}

export async function createFakeCodex(directory: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<FakeCodex> {
  const command = join(directory, "fake-codex.mjs");
  const statePath = join(directory, "fake-codex-state.json");
  const logPath = join(directory, "fake-codex-log.jsonl");
  await writeFile(command, `#!${process.execPath}\n${FAKE_CODEX_SOURCE}`);
  await chmod(command, 0o755);
  await writeFile(logPath, "");
  const fake: FakeCodex = {
    command,
    env: { ...process.env, ...extraEnv, CODEX_COMMAND: command, FAKE_CODEX_STATE: statePath, FAKE_CODEX_LOG: logPath },
    setState: (state) => writeFile(statePath, JSON.stringify(state)),
    calls: async () => (await readFile(logPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeCodexCall),
    clearCalls: () => writeFile(logPath, ""),
  };
  await fake.setState({ threads: [], loaded: [] });
  return fake;
}

const FAKE_CODEX_SOURCE = String.raw`
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const state = JSON.parse(readFileSync(process.env.FAKE_CODEX_STATE, "utf8"));
const log = (entry) => appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({
  argv, codexHome: process.env.CODEX_HOME, ...entry,
}) + "\n");

if (argv[0] === "--version") {
  process.stdout.write("codex-cli 0.177.3\n");
} else if (argv[0] === "queue") {
  log({});
  const queue = state.queue ?? { exitCode: 0, stdout: "Queued message.\n" };
  if (queue.stdout) process.stdout.write(queue.stdout);
  if (queue.stderr) process.stderr.write(queue.stderr);
  process.exitCode = queue.exitCode;
} else if (argv[0] === "exec") {
  log({});
  const resumeIndex = argv.indexOf("resume");
  const threadId = resumeIndex >= 0 ? argv[resumeIndex + 1] : "019a0000-0000-7000-8000-00000000ffff";
  const exec = state.exec ?? { exitCode: 0, stdout: [
    JSON.stringify({ type: "thread.started", thread_id: threadId }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "fake codex done" } }),
    JSON.stringify({ type: "turn.completed", usage: {} }),
  ].join("\n") + "\n" };
  if (exec.stdout) process.stdout.write(exec.stdout);
  if (exec.stderr) process.stderr.write(exec.stderr);
  process.exitCode = exec.exitCode;
} else if (argv[0] === "app-server" && argv[1] === "proxy") {
  log({});
  if (state.proxyError) {
    process.stderr.write(state.proxyError);
    process.exit(1);
  }
  serveProxy();
} else {
  process.stderr.write("unexpected fake codex invocation: " + argv.join(" "));
  process.exit(64);
}

function serveProxy() {
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!upgraded) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buffer.subarray(0, end).toString("latin1");
      buffer = buffer.subarray(end + 4);
      const key = /sec-websocket-key: *(\S+)/i.exec(head)[1];
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      process.stdout.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n" +
        "sec-websocket-accept: " + accept + "\r\n\r\n");
      upgraded = true;
    }
    for (;;) {
      if (buffer.length < 2) return;
      if ((buffer[1] & 0x80) === 0) throw new Error("client frame is not masked");
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
      const opcode = buffer[0] & 0x0f;
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 1) handle(JSON.parse(payload.toString("utf8")));
    }
  });
}

function send(message) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  let header;
  if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) { header = Buffer.from([0x81, 126, 0, 0]); header.writeUInt16BE(payload.length, 2); }
  else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  process.stdout.write(Buffer.concat([header, payload]));
}

function handle(message) {
  log({ request: { method: message.method, params: message.params } });
  if (message.id === undefined) return;
  send({ method: "configWarning", params: { summary: "ignored notification" } });
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      return send({ id: message.id, result: { userAgent: "fake-codex" } });
    case "thread/loaded/list":
      return send({ id: message.id, result: { data: state.loaded, nextCursor: null } });
    case "thread/list": {
      const kinds = params.sourceKinds;
      const matching = state.threads.filter((thread) => !kinds?.length || kinds.includes(thread.source ?? "cli"));
      const start = params.cursor ? Number(params.cursor) : 0;
      const end = start + (params.limit ?? 25);
      return send({ id: message.id, result: {
        data: matching.slice(start, end).map(asThread),
        nextCursor: end < matching.length ? String(end) : null,
      } });
    }
    case "thread/read": {
      const thread = state.threads.find((entry) => entry.id === params.threadId);
      if (!thread || state.readError) {
        return send({ id: message.id, error: { code: -32603, message: "no rollout found for thread id" } });
      }
      return send({ id: message.id, result: { thread: asThread(thread) } });
    }
    default:
      return send({ id: message.id, error: { code: -32601, message: "method not found" } });
  }
}

function asThread(thread) {
  return {
    id: thread.id,
    sessionId: thread.id,
    cwd: thread.cwd,
    status: { activeFlags: [], ...thread.status },
    source: thread.source ?? "cli",
    name: thread.name ?? null,
    createdAt: thread.createdAt ?? 1765000000,
    updatedAt: thread.createdAt ?? 1765000000,
    ephemeral: thread.ephemeral ?? false,
    preview: "",
    turns: [],
  };
}
`;
