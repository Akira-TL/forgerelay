import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isPathInsideRoot } from "../../../mcp/filesystem/roots.js";

export async function isInsideWorkspace(path: string, workspaceRoot: string): Promise<boolean> {
  return isPathInsideRoot(await canonicalPath(path), await canonicalPath(workspaceRoot));
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}
