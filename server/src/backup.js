// The backup format, shared by the server and by scripts/backup.js and scripts/restore.js.

// Parents come before the rows that refer to them. Unused invites and admin codes are left out.
export const BACKUP_TABLES = [
  "users",
  "replaced_keys",
  "groups",
  "members",
  "lists",
  "bookmarks",
  "comments",
  "likes",
  "archived",
  "list_seen",
  "opened",
  "settings",
];

export const backupFile = (rows) => ({
  app: "groupmarks",
  format: 1,
  createdAt: new Date().toISOString(),
  tables: Object.fromEntries(BACKUP_TABLES.map((table, i) => [table, rows[i]])),
});

function sqlValue(value) {
  if (value === null) return "NULL";
  if (Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && !value.includes("\0")) return `'${value.replaceAll("'", "''")}'`;
  throw new Error("it contains a value that isn't text or a number.");
}

export function restoreSql(backup) {
  if (backup?.app !== "groupmarks" || backup.format !== 1) throw new Error("it isn't a GroupMarks backup.");
  const statements = [];
  for (const table of BACKUP_TABLES) {
    // A table can be missing if the backup is from before that feature existed.
    for (const row of backup.tables[table] ?? []) {
      const columns = Object.keys(row);
      if (!columns.every((c) => /^[a-z_]+$/.test(c))) throw new Error("it has an unexpected column name.");
      statements.push(
        // A new server already has its own settings, which the backup's replace.
        `INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => sqlValue(row[c])).join(", ")});`,
      );
    }
  }
  return `${statements.join("\n")}\n`;
}
