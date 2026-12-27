// Saves everything on your server to a file, in the same format as the button in the extension.
//   npm run backup
//   npm run backup -- --out my-backup.json
import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BACKUP_TABLES, backupFile } from "../server/src/backup.js";
import { connect, fail } from "./server.js";

const { local, out } = parseArgs({
  options: { local: { type: "boolean" }, out: { type: "string" } },
}).values;
const path = out ?? `groupmarks-backup-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.json`;
if (existsSync(path)) fail(`${path} already exists.`);

const database = connect(local);
// A server that hasn't been updated yet can lack the newest tables, and is worth backing up first.
const existing = database.query("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
const rows = BACKUP_TABLES.map((table) =>
  existing.includes(table) ? database.query(`SELECT * FROM ${table}`) : [],
);
// Only you can read the file: it holds everyone's links and comments.
writeFileSync(path, JSON.stringify(backupFile(rows)), { mode: 0o600 });
const count = (table) => rows[BACKUP_TABLES.indexOf(table)].length;
console.log(`Saved ${count("users")} people, ${count("groups")} groups and ${count("bookmarks")} links to ${path}`);
console.log("It contains everyone's links and comments, so keep it somewhere private.");
