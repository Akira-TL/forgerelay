import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface ClaudeSessionFixtureMessage {
  role: "user" | "assistant";
  content: unknown;
}

export interface ClaudeSessionFixture {
  sessionId: string;
  cwd: string;
  customTitle?: string;
  startedAt?: number;
  projectDirectoryName?: string;
  messages?: ClaudeSessionFixtureMessage[];
}

export async function writeClaudeSessionFixture(configDir: string, fixture: ClaudeSessionFixture): Promise<string> {
  const directory = join(
    configDir,
    "projects",
    fixture.projectDirectoryName ?? fixture.cwd.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  await mkdir(directory, { recursive: true });
  const startedAt = fixture.startedAt ?? 1_765_000_000_000;
  const messages = fixture.messages ?? [{ role: "user", content: "fixture prompt" }];
  let parentUuid: string | null = null;
  const lines = messages.map((message, index) => {
    const uuid = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    const line = {
      type: message.role,
      uuid,
      parentUuid,
      sessionId: fixture.sessionId,
      cwd: fixture.cwd,
      timestamp: new Date(startedAt + index * 1000).toISOString(),
      isSidechain: false,
      userType: "external",
      message: { role: message.role, content: message.content },
    };
    parentUuid = uuid;
    return JSON.stringify(line);
  });
  if (fixture.customTitle) {
    const { customTitle, sessionId } = fixture;
    lines.push(JSON.stringify({ type: "custom-title", customTitle, sessionId }));
  }
  const path = join(directory, `${fixture.sessionId}.jsonl`);
  await writeFile(path, `${lines.join("\n")}\n`);
  return path;
}
