import { gt, lte } from "semver";
import type { RunVersionRecordRead } from "./run-version-record.js";
import type { StartupNotice } from "./startup-output.js";

export interface UpgradeNote {
  introducedIn: string;
  text: string;
}

export const UPGRADE_NOTES: readonly UpgradeNote[] = [
  {
    introducedIn: "1.4.0-beta.1",
    text: "Reading Claude session records, and listing or binding Claude sessions that no running process holds, "
      + "need the optional package @anthropic-ai/claude-agent-sdk. Install it into the same node_modules as "
      + "ForgeRelay (global install: npm install -g @anthropic-ai/claude-agent-sdk) and restart ForgeRelay.",
  },
  {
    introducedIn: "1.4.0-beta.1",
    text: "Checkpoint state is upgraded to version 2. After this version writes it, earlier ForgeRelay versions "
      + "cannot read checkpoint state, so downgrading is not supported.",
  },
  {
    introducedIn: "1.4.0-beta.1",
    text: "After updating the package, restart every ForgeRelay instance that runs from it; a running process "
      + "keeps the old version until it restarts.",
  },
];

export type VersionTransition =
  | { kind: "fresh-install" }
  | { kind: "unchanged" }
  | { kind: "upgrade"; from: string; seen: string }
  | { kind: "untracked-upgrade"; reason: string }
  | { kind: "downgrade"; from: string; highest: string };

export function classifyVersionTransition(
  record: RunVersionRecordRead,
  stateExisted: boolean,
  current: string,
): VersionTransition {
  if (record.state !== "present") {
    if (!stateExisted) return { kind: "fresh-install" };
    return {
      kind: "untracked-upgrade",
      reason: record.state === "invalid"
        ? `the previous version record is unreadable (${record.reason})`
        : "the previous version was not recorded",
    };
  }
  const { lastRunVersion, highestRunVersion } = record.record;
  if (gt(highestRunVersion, current)) return { kind: "downgrade", from: lastRunVersion, highest: highestRunVersion };
  if (gt(current, highestRunVersion)) return { kind: "upgrade", from: lastRunVersion, seen: highestRunVersion };
  return { kind: "unchanged" };
}

export function applicableUpgradeNotes(
  transition: VersionTransition,
  current: string,
  notes: readonly UpgradeNote[] = UPGRADE_NOTES,
): UpgradeNote[] {
  if (transition.kind === "upgrade") {
    return notes.filter((note) => gt(note.introducedIn, transition.seen) && lte(note.introducedIn, current));
  }
  if (transition.kind === "untracked-upgrade") return notes.filter((note) => lte(note.introducedIn, current));
  return [];
}

export function versionTransitionNotices(
  transition: VersionTransition,
  current: string,
  notes: readonly UpgradeNote[] = UPGRADE_NOTES,
): StartupNotice[] {
  if (transition.kind === "downgrade") {
    const previous = transition.from === transition.highest
      ? transition.highest
      : `${transition.highest} (last run: ${transition.from})`;
    return [{
      level: "warning",
      text: `Downgrade detected: ForgeRelay ${current} is older than ${previous}, which already ran with this `
        + "state directory. State written by newer versions, such as a newer checkpoint state version, may not "
        + `be readable by this version. Reinstall ${transition.highest} or newer if workspaces or checkpoints `
        + "fail to load.",
    }];
  }
  const applicable = applicableUpgradeNotes(transition, current, notes);
  if (applicable.length === 0) return [];
  const heading = transition.kind === "upgrade"
    ? `Upgraded from ${transition.from} to ${current}. Upgrade notes:`
    : `Upgraded to ${current}; ${transition.kind === "untracked-upgrade" ? transition.reason : "unknown"}. `
      + "Upgrade notes:";
  return [{
    level: "notice",
    text: heading,
    items: applicable.map((note) => `[${note.introducedIn}] ${note.text}`),
  }];
}

export function migrationNotice(
  versions: readonly number[],
  timing: "executed" | "pending",
): StartupNotice | undefined {
  if (versions.length === 0) return undefined;
  const noun = versions.length === 1 ? "migration" : "migrations";
  const range = formatVersionRanges(versions);
  return {
    level: "notice",
    text: timing === "executed"
      ? `Applied local state database ${noun} ${range} during this start.`
      : `The next \`forgerelay serve\` applies local state database ${noun} ${range}.`,
  };
}

export function formatVersionRanges(versions: readonly number[]): string {
  const sorted = [...new Set(versions)].sort((left, right) => left - right);
  const ranges: string[] = [];
  let start = sorted[0];
  let end = start;
  for (const version of sorted.slice(1)) {
    if (end !== undefined && version === end + 1) {
      end = version;
      continue;
    }
    if (start !== undefined) ranges.push(start === end ? `${start}` : `${start}-${end}`);
    start = version;
    end = version;
  }
  if (start !== undefined) ranges.push(start === end ? `${start}` : `${start}-${end}`);
  return ranges.join(", ");
}
