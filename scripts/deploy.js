// Puts the server on your own Cloudflare account. Safe to run again: it also updates.
//   npm run deploy                                  -> https://groupmarks.<your-account>.workers.dev
//   npm run deploy -- --domain marks.example.com    -> your own address, if Cloudflare runs its DNS
//   npm run deploy -- --check                       -> only prints the settings, changes nothing
// Your settings are kept in server/wrangler.deploy.json, which git ignores.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CONFIG, connect, createAdminCode, DATABASE, fail, requireLogin, wrangler } from "./server.js";

const { domain: newDomain, check } = parseArgs({
  options: { domain: { type: "string" }, check: { type: "boolean" } },
}).values;

function databaseId() {
  const find = () =>
    JSON.parse(wrangler(["d1", "list", "--json"], true)).find((d) => d.name === DATABASE)?.uuid;
  const existing = find();
  if (existing) return existing;
  console.log("Creating the database...");
  wrangler(["d1", "create", DATABASE], true);
  return find() ?? fail("The database was created but can't be found. Run this again.");
}

if (newDomain && !/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(newDomain)) {
  fail(`"${newDomain}" should look like marks.example.com, without https:// or slashes.`);
}
const saved = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {};
const domain = newDomain ?? saved.routes?.[0].pattern;

// The shared settings, without comments, plus what is specific to this deployment.
const config = {
  ...JSON.parse(readFileSync("server/wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "")),
  workers_dev: !domain,
  preview_urls: false,
  ...(domain && { routes: [{ pattern: domain, custom_domain: true }] }),
};
if (check) {
  console.log(JSON.stringify(config, null, 2));
  process.exit();
}

requireLogin();
config.d1_databases[0].database_id = databaseId();
writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
wrangler(["d1", "migrations", "apply", DATABASE, "--remote", "--config", CONFIG]);
wrangler(["deploy", "--config", CONFIG]);
console.log(
  domain
    ? `\nDone. Your server address is ${domain} (a new address can take a few minutes to work).`
    : "\nDone. Your server address is the workers.dev one shown above.",
);

const database = connect();
if (!database.query("SELECT COUNT(*) AS n FROM users WHERE is_admin = 1")[0].n) createAdminCode(database);
