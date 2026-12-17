import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { assertPipedChild, asRecord, directString, errorMessage } from "../../shared.js";

export interface CodexAppServerOptions {
  command: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CodexAppServerClient {
  request(method: string, params: unknown): Promise<unknown>;
}

export class CodexAppServerRequestError extends Error {
  constructor(
    readonly method: string,
    message: string,
    readonly code?: number,
  ) {
    super(`Codex app-server ${method} failed: ${message}${code === undefined ? "" : ` (code ${code})`}`);
    this.name = "CodexAppServerRequestError";
  }
}

export const CODEX_APP_SERVER_DEFAULT_TIMEOUT_MS = 15_000;

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export async function withCodexAppServer<T>(
  options: CodexAppServerOptions,
  use: (client: CodexAppServerClient) => Promise<T>,
): Promise<T> {
  options.signal?.throwIfAborted();
  const connection = new CodexAppServerConnection(options);
  try {
    await connection.request("initialize", {
      clientInfo: { name: "forgerelay", title: "ForgeRelay", version: "1" },
    });
    connection.notify("initialized");
    return await use(connection);
  } finally {
    connection.close();
  }
}

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

class CodexAppServerConnection implements CodexAppServerClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly key = randomBytes(16).toString("base64");
  private readonly pending = new Map<number, PendingRequest>();
  private readonly ready: Promise<void>;
  private readonly timer: NodeJS.Timeout;
  private readonly detachAbort: () => void;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private buffer = Buffer.alloc(0);
  private upgraded = false;
  private fragments: Buffer[] = [];
  private stderr = "";
  private failure?: Error;
  private nextId = 1;

  constructor(options: CodexAppServerOptions) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => undefined);
    const child = spawn(options.command, ["app-server", "proxy"], {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    assertPipedChild(child);
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      if (this.stderr.length < 8192) this.stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", () => undefined);
    child.once("error", (error) => this.fail(new Error(`Codex app-server proxy could not start: ${error.message}`)));
    child.once("exit", (code, signal) => {
      const detail = this.stderr.trim();
      const how = signal ? `terminated by ${signal}` : `exited with code ${code ?? 0}`;
      this.fail(new Error(`Codex app-server proxy ${how}${detail ? `: ${detail}` : ""}`));
    });
    const timeoutMs = options.timeoutMs ?? CODEX_APP_SERVER_DEFAULT_TIMEOUT_MS;
    this.timer = setTimeout(
      () => this.fail(new Error(`Codex app-server did not answer within ${timeoutMs} ms.`)),
      timeoutMs,
    );
    const signal = options.signal;
    const abort = () => {
      const aborted = new Error("Codex app-server request cancelled.");
      aborted.name = "AbortError";
      this.fail(aborted);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.detachAbort = () => signal?.removeEventListener("abort", abort);
    child.stdin.write([
      "GET / HTTP/1.1",
      "Host: localhost",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${this.key}`,
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n"));
  }

  async request(method: string, params: unknown): Promise<unknown> {
    await this.ready.catch(() => undefined);
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.send(OPCODE_TEXT, Buffer.from(JSON.stringify({ id, method, params }), "utf8"));
    });
  }

  notify(method: string): void {
    if (!this.failure) this.send(OPCODE_TEXT, Buffer.from(JSON.stringify({ method }), "utf8"));
  }

  close(): void {
    clearTimeout(this.timer);
    this.detachAbort();
    if (!this.failure) this.failure = new Error("Codex app-server connection closed.");
    this.rejectPending(this.failure);
    this.child.stdin.end();
    if (this.child.exitCode === null && !this.child.killed) this.child.kill();
  }

  private send(opcode: number, payload: Buffer): void {
    if (this.child.stdin.writable) this.child.stdin.write(encodeClientFrame(opcode, payload));
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    clearTimeout(this.timer);
    this.rejectReady(error);
    this.rejectPending(error);
    if (this.child.exitCode === null && !this.child.killed) this.child.kill();
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private receive(chunk: Buffer): void {
    if (this.failure) return;
    this.timer.refresh();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    try {
      if (!this.upgraded && !this.readUpgrade()) return;
      this.readFrames();
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(errorMessage(error)));
    }
  }

  private readUpgrade(): boolean {
    const end = this.buffer.indexOf("\r\n\r\n");
    if (end < 0) {
      if (this.buffer.length > 16384) throw new Error("Codex app-server sent an oversized handshake.");
      return false;
    }
    const lines = this.buffer.subarray(0, end).toString("latin1").split("\r\n");
    this.buffer = this.buffer.subarray(end + 4);
    if (!/^HTTP\/1\.1 101\b/.test(lines[0] ?? "")) {
      throw new Error(`Codex app-server refused the connection: ${lines[0] ?? "no status line"}`);
    }
    const expected = createHash("sha1").update(this.key + WEBSOCKET_GUID).digest("base64");
    const accept = lines.find((line) => /^sec-websocket-accept:/i.test(line))?.split(":")[1]?.trim();
    if (accept !== expected) throw new Error("Codex app-server returned an invalid WebSocket handshake.");
    this.upgraded = true;
    this.resolveReady();
    return true;
  }

  private readFrames(): void {
    for (;;) {
      const frame = decodeFrame(this.buffer);
      if (!frame) return;
      this.buffer = this.buffer.subarray(frame.length);
      if (frame.opcode === OPCODE_PING) {
        this.send(OPCODE_PONG, frame.payload);
      } else if (frame.opcode === OPCODE_CLOSE) {
        throw new Error("Codex app-server closed the connection.");
      } else if (frame.opcode === OPCODE_TEXT || frame.opcode === OPCODE_CONTINUATION) {
        this.fragments.push(frame.payload);
        if (this.fragments.reduce((total, part) => total + part.length, 0) > MAX_MESSAGE_BYTES) {
          throw new Error("Codex app-server message exceeds the size limit.");
        }
        if (!frame.fin) continue;
        const text = Buffer.concat(this.fragments).toString("utf8");
        this.fragments = [];
        this.dispatch(text);
      }
    }
  }

  private dispatch(text: string): void {
    let message: Record<string, unknown> | undefined;
    try {
      message = asRecord(JSON.parse(text));
    } catch {
      return;
    }
    if (!message || typeof message.id !== "number") return;
    if (typeof message.method === "string") {
      this.send(OPCODE_TEXT, Buffer.from(JSON.stringify({
        id: message.id,
        error: { code: -32601, message: "ForgeRelay does not handle app-server requests." },
      }), "utf8"));
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    const error = asRecord(message.error);
    if (error) {
      const code = typeof error.code === "number" ? error.code : undefined;
      pending.reject(new CodexAppServerRequestError(pending.method, directString(error.message) ?? "error", code));
    } else {
      pending.resolve(message.result);
    }
  }
}

interface DecodedFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  length: number;
}

function decodeFrame(buffer: Buffer): DecodedFrame | undefined {
  if (buffer.length < 2) return undefined;
  const fin = (buffer[0]! & 0x80) !== 0;
  const opcode = buffer[0]! & 0x0f;
  const masked = (buffer[1]! & 0x80) !== 0;
  let payloadLength = buffer[1]! & 0x7f;
  let offset = 2;
  if (payloadLength === 126) {
    if (buffer.length < 4) return undefined;
    payloadLength = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLength === 127) {
    if (buffer.length < 10) return undefined;
    const length = buffer.readBigUInt64BE(2);
    if (length > BigInt(MAX_MESSAGE_BYTES)) throw new Error("Codex app-server frame exceeds the size limit.");
    payloadLength = Number(length);
    offset = 10;
  }
  const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
  if (masked) offset += 4;
  if (buffer.length < offset + payloadLength) return undefined;
  const payload = Buffer.from(buffer.subarray(offset, offset + payloadLength));
  if (mask) for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]!;
  return { fin, opcode, payload, length: offset + payloadLength };
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const mask = randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index++) masked[index] = payload[index]! ^ mask[index % 4]!;
  return Buffer.concat([header, mask, masked]);
}
