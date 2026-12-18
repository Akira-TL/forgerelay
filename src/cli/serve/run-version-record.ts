import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";

export const RUN_VERSION_RECORD_FILE = "run-version.json";

export interface RunVersionRecord {
  lastRunVersion: string;
  highestRunVersion: string;
  updatedAt: string;
}

export type RunVersionRecordRead =
  | { state: "present"; record: RunVersionRecord }
  | { state: "absent" }
  | { state: "invalid"; reason: string };

export function runVersionRecordPath(stateDir: string): string {
  return join(stateDir, RUN_VERSION_RECORD_FILE);
}

export function readRunVersionRecord(stateDir: string): RunVersionRecordRead {
  let raw: string;
  try {
    raw = readFileSync(runVersionRecordPath(stateDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    return { state: "invalid", reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const lastRunVersion = semver.valid(typeof parsed.lastRunVersion === "string" ? parsed.lastRunVersion : null);
    const highest = semver.valid(typeof parsed.highestRunVersion === "string" ? parsed.highestRunVersion : null);
    if (parsed.schema !== 1 || !lastRunVersion) return { state: "invalid", reason: "unrecognized content" };
    return {
      state: "present",
      record: {
        lastRunVersion,
        highestRunVersion: highest && semver.gt(highest, lastRunVersion) ? highest : lastRunVersion,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      },
    };
  } catch (error) {
    return { state: "invalid", reason: error instanceof Error ? error.message : String(error) };
  }
}

export function writeRunVersionRecord(
  stateDir: string,
  version: string,
  previous: RunVersionRecordRead,
  now: Date = new Date(),
): RunVersionRecord {
  const previousHighest = previous.state === "present" ? previous.record.highestRunVersion : undefined;
  const record: RunVersionRecord = {
    lastRunVersion: version,
    highestRunVersion: previousHighest && semver.gt(previousHighest, version) ? previousHighest : version,
    updatedAt: now.toISOString(),
  };
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = runVersionRecordPath(stateDir);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ schema: 1, ...record }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return record;
}
