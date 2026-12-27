import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { localDate } from "../time.js";
import type { Db } from "./db.js";

const KEEP = 7;

/** Copies the database once per day and keeps the newest copies. Does nothing if today's exists. */
export async function backUpDaily(db: Db, folder: string, now: number): Promise<void> {
  const target = join(folder, `bellhop-${localDate(now)}.db`);
  if (existsSync(target)) return;
  mkdirSync(folder, { recursive: true });
  const partial = `${target}.partial`;
  await db.backup(partial);
  renameSync(partial, target);
  const copies = readdirSync(folder)
    .filter((name) => /^bellhop-\d{4}-\d\d-\d\d\.db$/.test(name))
    .sort();
  for (const old of copies.slice(0, -KEEP)) rmSync(join(folder, old));
}
