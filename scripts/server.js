// Shared by the scripts that manage a server: deploy, admin, backup and restore.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

export const CONFIG = "server/wrangler.deploy.json";
export const DATABASE = "groupmarks";

export function fail(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

export function wrangler(args, capture = false) {
  const output = capture ? "pipe" : "inherit";
  try {
    return execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args], {
      encoding: "utf8",
      maxBuffer: 1024 ** 3,
      stdio: ["inherit", output, output],
    });
  } catch (error) {
    if (capture) console.error(error.stdout, error.stderr);
    fail(`This step failed: wrangler ${args.slice(0, 3).join(" ")}\nFix the problem above, then run this again.`);
  }
}

export function requireLogin() {
  if (!JSON.parse(wrangler(["whoami", "--json"], true)).loggedIn) {
    fail("Sign in to Cloudflare first: npx wrangler login");
  }
}

// The live database, or with --local the one `npm run dev` uses.
export function connect(local) {
  if (!local) {
    if (!existsSync(CONFIG)) fail("Put the server online first: npm run deploy");
    requireLogin();
  }
  const execute = ["d1", "execute", DATABASE, "--yes"].concat(
    local ? ["--local", "--config", "server/wrangler.jsonc"] : ["--remote", "--config", CONFIG],
  );
  return {
    query: (sql) => JSON.parse(wrangler([...execute, "--json", "--command", sql], true))[0].results,
    runFile: (path) => wrangler([...execute, "--file", path], true),
  };
}

// Only the code's hash is stored, so the code can't be read back out of the database.
export function createAdminCode(database) {
  const code = randomBytes(16).toString("hex");
  const hash = createHash("sha256").update(code).digest("hex");
  const expires = Date.now() + 24 * 60 * 60 * 1000;
  database.query(`INSERT INTO admin_codes VALUES ('${hash}', ${expires})`);
  console.log(`
Your admin code: ${code}

In the extension, connect to your server and enter the code when it asks. If you're already
connected, open Settings and choose "I have an admin code". It works once, within 24 hours. Don't share it: it gives control of the server.`);
}
