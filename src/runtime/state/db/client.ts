import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";
import { migrateDatabase, pendingMigrationVersions } from "./migrations.js";

export type SqliteDatabase = Database.Database;
export type AppDatabase = ReturnType<typeof createDrizzleDatabase>;

export interface DatabaseHandle {
  sqlite: SqliteDatabase;
  db: AppDatabase;
  executedMigrations: number[];
  close(): void;
}

export interface StateDatabasePreparation {
  existedBefore: boolean;
  executedMigrations: number[];
}

export function databasePath(stateDir: string): string {
  return join(stateDir, "forgerelay.sqlite");
}

export function openDatabase(stateDir: string): DatabaseHandle {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const path = databasePath(stateDir);
  const sqlite = new Database(path);
  chmodSync(path, 0o600);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("foreign_keys = ON");
  const executedMigrations = migrateDatabase(sqlite);

  return {
    sqlite,
    db: createDrizzleDatabase(sqlite),
    executedMigrations,
    close: () => sqlite.close(),
  };
}

export function prepareStateDatabase(stateDir: string): StateDatabasePreparation {
  const existedBefore = existsSync(databasePath(stateDir));
  const handle = openDatabase(stateDir);
  handle.close();
  return { existedBefore, executedMigrations: handle.executedMigrations };
}

export function inspectPendingMigrations(stateDir: string): number[] | undefined {
  const path = databasePath(stateDir);
  if (!existsSync(path)) return undefined;
  let sqlite: SqliteDatabase | undefined;
  try {
    sqlite = new Database(path, { readonly: true, fileMustExist: true });
    return pendingMigrationVersions(sqlite);
  } catch {
    return undefined;
  } finally {
    sqlite?.close();
  }
}

function createDrizzleDatabase(sqlite: SqliteDatabase) {
  return drizzle(sqlite, { schema });
}
