import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));

test("the Claude Agent SDK is imported only by the Claude adapter", async () => {
  const importers: string[] = [];
  for (const file of await sourceFiles(sourceRoot)) {
    const text = await readFile(file, "utf8");
    if (/["']@anthropic-ai\/claude-agent-sdk["']/.test(text)) importers.push(portable(relative(sourceRoot, file)));
  }
  assert.ok(importers.length > 0);
  const outsideAdapter = importers.filter((file) =>
    !/^subagents\/providers\/adapters\/claude[^/]*\.ts$/.test(file) || file.endsWith(".test.ts")
  );
  assert.deepEqual(outsideAdapter, []);
});

test("core External Provider Session modules contain no provider names or provider mechanics", async () => {
  const sessionsRoot = join(sourceRoot, "subagents", "sessions");
  const coreFiles = [
    join(sessionsRoot, "external-sessions.ts"),
    join(sessionsRoot, "external-session-schema.ts"),
    ...(await sourceFiles(join(sessionsRoot, "external"))).filter((file) => !file.endsWith(".test.ts")),
  ];
  const offenders: string[] = [];
  for (const file of coreFiles) {
    const text = await readFile(file, "utf8");
    if (/\b(claude|codex|opencode|copilot|anthropic)\b|\.jsonl\b|agents --json/i.test(text)) {
      offenders.push(portable(relative(sourceRoot, file)));
    }
  }
  assert.deepEqual(offenders, []);
});

async function sourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) files.push(path);
  }
  return files;
}

function portable(path: string): string {
  return path.split(sep).join("/");
}
