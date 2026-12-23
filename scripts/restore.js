// Loads a backup into a new, empty server. Refuses if anyone has already joined it.
//   npm run restore -- groupmarks-backup-....json
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { restoreSql } from "../server/src/backup.js";
import { connect, fail } from "./server.js";

const { values, positionals } = parseArgs({
  options: { local: { type: "boolean" } },
  allowPositionals: true,
});
if (positionals.length !== 1) fail("Say which backup to restore: npm run restore -- FILE");

let sql;
try {
  sql = restoreSql(JSON.parse(readFileSync(positionals[0], "utf8")));
} catch (error) {
  fail(`Can't use ${positionals[0]}: ${error.message}`);
}

const database = connect(values.local);
if (database.query("SELECT COUNT(*) AS n FROM users")[0].n > 0) {
  fail("People have already joined this server, so nothing was changed. Restore only works on an empty one.");
}
const folder = mkdtempSync(join(tmpdir(), "groupmarks-"));
try {
  writeFileSync(join(folder, "restore.sql"), sql, { mode: 0o600 });
  database.runFile(join(folder, "restore.sql"));
} finally {
  rmSync(folder, { recursive: true });
}
const [{ people, links }] = database.query(
  "SELECT (SELECT COUNT(*) FROM users) AS people, (SELECT COUNT(*) FROM bookmarks) AS links",
);
console.log(`Restored ${people} people and ${links} links. Everyone's keys still work.`);
