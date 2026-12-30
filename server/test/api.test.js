// Runs the real Worker and a throwaway local database through wrangler.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKUP_TABLES, restoreSql } from "../src/backup.js";

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}/api`;
const state = mkdtempSync(join(tmpdir(), "groupmarks-test-"));
const common = ["--config", "server/wrangler.jsonc", "--persist-to", state];
const wrangler = "node_modules/.bin/wrangler";
let server;

const newKey = () => `gm_${randomBytes(32).toString("base64url")}`;

// Each request comes from its own address, so the tests don't run into the limit on joining.
let requests = 0;
async function call(key, method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(key && { Authorization: `Bearer ${key}` }),
      "Content-Type": "application/json",
      "CF-Connecting-IP": `10.0.${requests >> 8}.${requests++ & 255}`,
    },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
async function ok(...args) {
  const { status, data } = await call(...args);
  assert.equal(status, 200, JSON.stringify(data));
  return data;
}
async function fails(expected, ...args) {
  const { status, data } = await call(...args);
  assert.equal(status, expected, JSON.stringify(data));
}
async function person(name) {
  const key = newKey();
  const { id } = await ok(key, "POST", "/register", { name });
  return { key, id };
}

const execute = (sql, dir = state) =>
  JSON.parse(
    execFileSync(wrangler, ["d1", "execute", "groupmarks", "--local", "--json", "--command", sql,
      "--config", "server/wrangler.jsonc", "--persist-to", dir], { encoding: "utf8" }),
  )[0].results;

let ann, bob, eve, group, list;

before(async () => {
  execFileSync(wrangler, ["d1", "migrations", "apply", "groupmarks", "--local", ...common], {
    env: { ...process.env, CI: "1" },
  });
  assert.equal(execute("SELECT value FROM settings WHERE name = 'joining'")[0].value, "closed");
  execute("UPDATE settings SET value = 'open' WHERE name = 'joining'");
  // Any free inspector port, because two servers starting together can pick the same one and fail.
  server = spawn(wrangler, ["dev", "--port", String(PORT), "--inspector-port", "0", ...common], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      await fetch(BASE);
      break;
    } catch {
      if (i > 100) throw new Error("wrangler dev did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  [ann, bob, eve] = [await person("Ann"), await person("Bob"), await person("Eve")];
  group = await ok(ann.key, "POST", "/groups", { name: "Team" });
  list = (await ok(ann.key, "GET", "/overview")).groups[0].lists[0];
});

after(async () => {
  if (server) {
    const exited = new Promise((r) => server.once("exit", r));
    server.kill();
    await exited;
  }
  rmSync(state, { recursive: true, force: true });
});

test("rejects missing, malformed and unknown keys", async () => {
  await fails(401, null, "GET", "/overview");
  await fails(401, "gm_short", "GET", "/overview");
  await fails(401, newKey(), "GET", "/overview");
});

test("the server identifies itself and explains invite links", async () => {
  assert.deepEqual(await ok(null, "GET", "/info"), { app: "groupmarks" });
  const page = await fetch(BASE.replace("/api", "/join"));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /invite/);
});

test("registering the same key twice keeps one identity", async () => {
  const again = await ok(ann.key, "POST", "/register", { name: "Someone else" });
  assert.deepEqual(again, { id: ann.id, name: "Ann", isAdmin: false });
});

test("an invite admits exactly one person", async () => {
  const { code } = await ok(ann.key, "POST", `/groups/${group.id}/invites`);
  await ok(ann.key, "POST", "/join", { code }); // Existing members don't use it up.
  const results = await Promise.all(
    [bob, eve].map((p) => call(p.key, "POST", "/join", { code })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 404]);
  if (results[1].status === 200) [bob, eve] = [eve, bob]; // Whoever won is "bob" from here on.
  assert.equal((await ok(ann.key, "GET", `/groups/${group.id}/members`)).length, 2);
  await fails(403, bob.key, "POST", `/groups/${group.id}/invites`);
});

test("an invite lasts 48 hours", async () => {
  const { expiresAt } = await ok(ann.key, "POST", `/groups/${group.id}/invites`);
  const hours = (expiresAt - Date.now()) / 3_600_000;
  assert.ok(hours > 47.9 && hours <= 48, `${hours} hours`);
});

test("bookmarks and comments show their author and count as unread for others", async () => {
  const { id } = await ok(bob.key, "POST", `/lists/${list.id}/bookmarks`, {
    url: "https://example.com/a",
    title: "Example",
    note: "worth a look",
  });
  await ok(bob.key, "POST", `/bookmarks/${id}/comments`, { body: "Thoughts?" });
  const unread = async (p) => (await ok(p.key, "GET", "/overview")).groups[0].lists[0].unread;
  assert.equal(await unread(ann), 2);
  assert.equal(await unread(bob), 0);

  const page = await ok(ann.key, "GET", `/lists/${list.id}/bookmarks`);
  const names = await ok(ann.key, "GET", `/groups/${group.id}/members`);
  const bobName = names.find((m) => m.id === bob.id).name;
  assert.equal(page.bookmarks[0].author, bobName);
  assert.equal(page.bookmarks[0].comments, 1);
  assert.equal((await ok(ann.key, "GET", `/bookmarks/${id}/comments`))[0].author, bobName);
  await ok(ann.key, "POST", `/lists/${list.id}/seen`, { at: page.asOf });
  assert.equal(await unread(ann), 0);
});

test("each person counts once in thumbs up, and can take it back", async () => {
  const { id } = await ok(ann.key, "POST", `/lists/${list.id}/bookmarks`, { url: "https://d.test" });
  await ok(ann.key, "POST", `/bookmarks/${id}/like`);
  await ok(ann.key, "POST", `/bookmarks/${id}/like`);
  const both = await ok(bob.key, "POST", `/bookmarks/${id}/like`);
  assert.equal(both.likes.length, 2);
  assert.equal(both.likes[0], "Ann");
  const after = await ok(bob.key, "DELETE", `/bookmarks/${id}/like`);
  assert.deepEqual(after, { likes: ["Ann"], liked: false });
  const { bookmarks } = await ok(ann.key, "GET", `/lists/${list.id}/bookmarks`);
  assert.deepEqual([bookmarks[0].likes, bookmarks[0].liked], [["Ann"], true]);
  assert.deepEqual([bookmarks[1].likes, bookmarks[1].liked], [[], false]);
});

test("only the author can edit a comment, and edits are marked", async () => {
  const { id } = await ok(ann.key, "POST", `/lists/${list.id}/bookmarks`, { url: "https://e.test" });
  const { id: comment } = await ok(bob.key, "POST", `/bookmarks/${id}/comments`, { body: "tpyo" });
  await fails(403, ann.key, "PATCH", `/comments/${comment}`, { body: "not mine" }); // Even the owner.
  await fails(400, bob.key, "PATCH", `/comments/${comment}`, { body: "  " });
  const read = async () => (await ok(bob.key, "GET", `/bookmarks/${id}/comments`))[0];
  assert.equal((await read()).editedAt, null);
  await ok(bob.key, "PATCH", `/comments/${comment}`, { body: "typo" });
  const edited = await read();
  assert.equal(edited.body, "typo");
  assert.ok(edited.editedAt);
  assert.equal((await ok(ann.key, "GET", `/bookmarks/${id}/comments`))[0].canEdit, false);
});

test("archiving hides a link and its unread count for one person only, and can be undone", async () => {
  const { id } = await ok(ann.key, "POST", `/lists/${list.id}/bookmarks`, { url: "https://f.test" });
  const page = (p, query = "") => ok(p.key, "GET", `/lists/${list.id}/bookmarks${query}`);
  const has = (result) => result.bookmarks.some((b) => b.id === id);
  const unread = async () => (await ok(bob.key, "GET", "/overview")).groups[0].lists[0].unread;
  const before = await unread();
  await ok(bob.key, "POST", `/bookmarks/${id}/archive`);
  await ok(bob.key, "POST", `/bookmarks/${id}/archive`);
  await ok(ann.key, "POST", `/bookmarks/${id}/comments`, { body: "still talking" });
  assert.equal(await unread(), before - 1);
  assert.deepEqual([has(await page(bob)), has(await page(ann))], [false, true]);
  const archived = await page(bob, "?archived=1");
  assert.deepEqual(archived.bookmarks.map((b) => b.id), [id]);
  assert.equal(archived.archivedCount, 1);
  assert.equal((await page(ann)).archivedCount, 0);
  await ok(bob.key, "DELETE", `/bookmarks/${id}/archive`);
  assert.equal(has(await page(bob)), true);
});

test("a link is new for each person until they open it", async () => {
  const fresh = await ok(ann.key, "POST", `/groups/${group.id}/lists`, { name: "Fresh" });
  const ids = [];
  for (const n of [1, 2, 3]) {
    ids.push((await ok(ann.key, "POST", `/lists/${fresh.id}/bookmarks`, { url: `https://n.test/${n}` })).id);
  }
  const newLinks = async (p) =>
    (await ok(p.key, "GET", "/overview")).groups[0].lists.find((l) => l.id === fresh.id).newLinks;
  const page = () => ok(bob.key, "GET", `/lists/${fresh.id}/bookmarks`);
  assert.deepEqual([await newLinks(ann), await newLinks(bob)], [0, 3]); // Not new to whoever saved it.

  await ok(bob.key, "POST", `/lists/${fresh.id}/seen`, { at: Date.now() });
  assert.equal(await newLinks(bob), 3); // Looking at the list isn't opening the links.
  await ok(bob.key, "POST", `/bookmarks/${ids[0]}/open`);
  await ok(bob.key, "POST", `/bookmarks/${ids[0]}/open`);
  assert.equal(await newLinks(bob), 2);
  assert.deepEqual((await page()).bookmarks.map((b) => b.isNew), [true, true, false]);

  await ok(bob.key, "POST", `/bookmarks/${ids[1]}/archive`);
  assert.deepEqual([await newLinks(bob), (await page()).total], [1, 2]);
  await ok(bob.key, "POST", `/lists/${fresh.id}/open-all`);
  assert.equal(await newLinks(bob), 0);
  await ok(ann.key, "DELETE", `/lists/${fresh.id}`);
});

test("groups are renamed by their owner, and lists by their maker or the owner", async () => {
  const bobs = await ok(bob.key, "POST", `/groups/${group.id}/lists`, { name: "Bob's" });
  const lists = async (p) => (await ok(p.key, "GET", "/overview")).groups[0].lists;
  assert.deepEqual((await lists(bob)).map((l) => l.canRename), [false, true]);
  assert.deepEqual((await lists(ann)).map((l) => l.canRename), [true, true]);

  await ok(bob.key, "PATCH", `/lists/${bobs.id}`, { name: "  Bob's picks " });
  assert.equal((await lists(ann))[1].name, "Bob's picks");
  await ok(ann.key, "PATCH", `/lists/${bobs.id}`, { name: "Picks" });
  await fails(403, bob.key, "PATCH", `/lists/${list.id}`, { name: "Mine now" });
  await fails(403, bob.key, "PATCH", `/groups/${group.id}`, { name: "Mine now" });
  await fails(400, ann.key, "PATCH", `/groups/${group.id}`, { name: " " });

  await ok(ann.key, "PATCH", `/groups/${group.id}`, { name: "Renamed" });
  assert.equal((await ok(bob.key, "GET", "/overview")).groups[0].name, "Renamed");
  await ok(ann.key, "PATCH", `/groups/${group.id}`, { name: "Team" });
  await ok(ann.key, "DELETE", `/lists/${bobs.id}`);
});

test("changing your name changes it on everything you've added, and nobody else's", async () => {
  const { id } = await ok(bob.key, "POST", `/lists/${list.id}/bookmarks`, { url: "https://name.test" });
  const { name: before } = (await ok(bob.key, "GET", "/overview")).user;
  await ok(bob.key, "PATCH", "/account", { name: " Robert " });
  await fails(400, bob.key, "PATCH", "/account", { name: "" });
  await fails(400, bob.key, "PATCH", "/account", { name: "x".repeat(41) });
  await fails(401, newKey(), "PATCH", "/account", { name: "Nobody" });
  const { bookmarks } = await ok(ann.key, "GET", `/lists/${list.id}/bookmarks`);
  assert.equal(bookmarks.find((b) => b.id === id).author, "Robert");
  const members = await ok(ann.key, "GET", `/groups/${group.id}/members`);
  assert.deepEqual(members.map((m) => m.name), ["Ann", "Robert"]);
  await ok(bob.key, "PATCH", "/account", { name: before });
  await ok(bob.key, "DELETE", `/bookmarks/${id}`);
});

test("only web links are accepted", async () => {
  for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "nope"]) {
    await fails(400, ann.key, "POST", `/lists/${list.id}/bookmarks`, { url });
  }
});

test("outsiders can't read or change anything", async () => {
  const { id } = await ok(ann.key, "POST", `/lists/${list.id}/bookmarks`, { url: "https://a.test" });
  const comment = await ok(ann.key, "POST", `/bookmarks/${id}/comments`, { body: "hi" });
  for (const [method, path, body] of [
    ["GET", `/groups/${group.id}/members`],
    ["PATCH", `/groups/${group.id}`, { name: "x" }],
    ["PATCH", `/lists/${list.id}`, { name: "x" }],
    ["DELETE", `/groups/${group.id}`],
    ["DELETE", `/groups/${group.id}/members/${bob.id}`],
    ["POST", `/groups/${group.id}/invites`],
    ["POST", `/groups/${group.id}/lists`, { name: "x" }],
    ["GET", `/lists/${list.id}/bookmarks`],
    ["POST", `/lists/${list.id}/bookmarks`, { url: "https://a.test" }],
    ["POST", `/lists/${list.id}/seen`, { at: 1 }],
    ["DELETE", `/lists/${list.id}`],
    ["DELETE", `/bookmarks/${id}`],
    ["GET", `/bookmarks/${id}/comments`],
    ["POST", `/bookmarks/${id}/comments`, { body: "x" }],
    ["POST", `/bookmarks/${id}/like`],
    ["DELETE", `/bookmarks/${id}/like`],
    ["POST", `/bookmarks/${id}/archive`],
    ["POST", `/bookmarks/${id}/open`],
    ["POST", `/lists/${list.id}/open-all`],
    ["DELETE", `/bookmarks/${id}/archive`],
    ["PATCH", `/comments/${comment.id}`, { body: "x" }],
    ["DELETE", `/comments/${comment.id}`],
  ]) {
    await fails(404, eve.key, method, path, body);
  }
  assert.deepEqual((await ok(eve.key, "GET", "/overview")).groups, []);
});

test("members can't delete other people's things, but the owner can", async () => {
  const mine = await ok(ann.key, "POST", `/lists/${list.id}/bookmarks`, { url: "https://b.test" });
  const comment = await ok(ann.key, "POST", `/bookmarks/${mine.id}/comments`, { body: "hi" });
  await fails(403, bob.key, "DELETE", `/bookmarks/${mine.id}`);
  await fails(403, bob.key, "DELETE", `/comments/${comment.id}`);
  await fails(403, bob.key, "DELETE", `/lists/${list.id}`);
  await fails(403, bob.key, "DELETE", `/groups/${group.id}`);
  const his = await ok(bob.key, "POST", `/lists/${list.id}/bookmarks`, { url: "https://c.test" });
  await ok(ann.key, "DELETE", `/bookmarks/${his.id}`);
});

test("long lists are paged without gaps", async () => {
  const long = await ok(ann.key, "POST", `/groups/${group.id}/lists`, { name: "Long" });
  for (let i = 0; i < 55; i++) {
    await ok(ann.key, "POST", `/lists/${long.id}/bookmarks`, { url: `https://a.test/${i}` });
  }
  const first = await ok(ann.key, "GET", `/lists/${long.id}/bookmarks`);
  const last = first.bookmarks.at(-1).id;
  const second = await ok(ann.key, "GET", `/lists/${long.id}/bookmarks?before=${last}`);
  assert.deepEqual([first.bookmarks.length, first.more], [50, true]);
  assert.deepEqual([second.bookmarks.length, second.more], [5, false]);
});

test("a removed member loses access, can't reuse a code, and stays credited", async () => {
  const { code } = await ok(ann.key, "POST", `/groups/${group.id}/invites`);
  await ok(eve.key, "POST", "/join", { code });
  await ok(eve.key, "POST", `/lists/${list.id}/bookmarks`, { url: "https://eve.test", title: "E" });
  await ok(ann.key, "DELETE", `/groups/${group.id}/members/${eve.id}`);
  await fails(404, eve.key, "GET", `/lists/${list.id}/bookmarks`);
  await fails(404, eve.key, "POST", "/join", { code });
  const { bookmarks } = await ok(ann.key, "GET", `/lists/${list.id}/bookmarks`);
  assert.ok(bookmarks.find((b) => b.title === "E").author);
  await fails(400, ann.key, "DELETE", `/groups/${group.id}/members/${ann.id}`);
});

test("replacing a key keeps the person and retires the old key for good", async () => {
  const oldKey = bob.key;
  const attempts = [newKey(), newKey()];
  await fails(400, oldKey, "POST", "/key", { key: "gm_short" });
  await fails(400, oldKey, "POST", "/key", { key: ann.key });
  const results = await Promise.all(attempts.map((key) => call(oldKey, "POST", "/key", { key })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]); // Only one can win.
  bob.key = attempts[results.findIndex((r) => r.status === 200)];

  const { user, groups } = await ok(bob.key, "GET", "/overview");
  assert.deepEqual([user.id, groups.length], [bob.id, 1]);
  const rejected = await call(oldKey, "GET", "/overview");
  assert.deepEqual([rejected.status, rejected.data.code], [401, "key_changed"]);
  await fails(401, oldKey, "POST", "/register", { name: "Thief" });
  await fails(400, bob.key, "POST", "/key", { key: oldKey }); // Can't go back to it either.
});

function adminCode(expires = Date.now() + 60_000) {
  const code = randomBytes(16).toString("hex");
  const hash = createHash("sha256").update(code).digest("hex");
  execute(`INSERT INTO admin_codes VALUES ('${hash}', ${expires})`);
  return code;
}

test("an admin code works once, and only admins can manage the server", async () => {
  const mod = await person("Mod");
  const routes = [
    ["GET", "/admin/server"],
    ["PATCH", "/admin/server", { joining: "closed" }],
    ["GET", "/admin/backup"],
    ["POST", "/admin/backup-link"],
    ["DELETE", `/admin/people/${mod.id}`],
    ["POST", `/admin/people/${mod.id}/admin`],
    ["DELETE", `/admin/people/${ann.id}/admin`],
    ["DELETE", `/admin/groups/${group.id}`],
    ["DELETE", `/admin/lists/${list.id}`],
  ];
  for (const route of routes) await fails(403, mod.key, ...route);

  await fails(404, mod.key, "POST", "/admin/claim", { code: adminCode(Date.now() - 1) });
  const code = adminCode();
  await fails(404, mod.key, "POST", "/admin/claim", { code: code.replace(/./, (c) => (c === "0" ? "1" : "0")) });
  const claims = await Promise.all([ann, mod].map((p) => call(p.key, "POST", "/admin/claim", { code })));
  assert.deepEqual(claims.map((r) => r.status).sort(), [200, 404]);
  const [admin, other] = claims[0].status === 200 ? [ann, mod] : [mod, ann];
  assert.equal((await ok(admin.key, "GET", "/overview")).user.isAdmin, true);
  await fails(403, other.key, "GET", "/admin/server");

  const { people, groups } = await ok(admin.key, "GET", "/admin/server");
  assert.ok(people.find((p) => p.id === bob.id).lastActive);
  const team = groups.find((g) => g.id === group.id);
  assert.deepEqual([team.owner, team.members], ["Ann", 2]);
  assert.ok(team.lists.find((l) => l.id === list.id).links > 0);
  assert.ok(!JSON.stringify({ people, groups }).includes("https://")); // Counts only, no links.

  await fails(400, admin.key, "DELETE", `/admin/people/${admin.id}/admin`); // The last admin stays.
  await ok(admin.key, "POST", `/admin/people/${other.id}/admin`);
  await fails(400, admin.key, "DELETE", `/admin/people/${other.id}`);
  await ok(admin.key, "DELETE", `/admin/people/${mod.id}/admin`).catch(() => {});
  if (admin === mod) await fails(403, mod.key, "GET", "/admin/server");
  await ok(ann.key, "DELETE", `/admin/people/${mod.id}`);
  await fails(401, mod.key, "GET", "/overview");

  const temp = await person("Temp");
  const theirs = await ok(temp.key, "POST", "/groups", { name: "Temp group" });
  const [first] = (await ok(temp.key, "GET", "/overview")).groups[0].lists;
  await ok(ann.key, "DELETE", `/admin/lists/${first.id}`);
  assert.equal((await ok(temp.key, "GET", "/overview")).groups[0].lists.length, 0);
  await ok(ann.key, "DELETE", `/admin/groups/${theirs.id}`);
  assert.equal((await ok(temp.key, "GET", "/overview")).groups.length, 0);
  await ok(ann.key, "DELETE", `/admin/people/${temp.id}`);
});

test("a closed server only admits people with an invite or an admin code", async () => {
  const join = (proof, key = newKey()) => call(key, "POST", "/register", { name: "New", ...proof });
  const people = async () => (await ok(ann.key, "GET", "/admin/server")).people.length;
  const invite = async () => (await ok(ann.key, "POST", `/groups/${group.id}/invites`)).code;
  await fails(400, ann.key, "PATCH", "/admin/server", { joining: "ajar" });
  await ok(ann.key, "PATCH", "/admin/server", { joining: "closed" });
  assert.equal((await ok(ann.key, "GET", "/admin/server")).joining, "closed");

  const before = await people();
  const refused = await join();
  assert.deepEqual([refused.status, refused.data.code], [403, "closed"]);
  for (const proof of [{ invite: "0".repeat(32) }, { adminCode: "0".repeat(32) }, { adminCode: adminCode(1) }]) {
    assert.equal((await join(proof)).status, 404);
  }
  const expired = await invite();
  execute("UPDATE invites SET expires_at = 1 WHERE claim IS NULL");
  assert.equal((await join({ invite: expired })).status, 404);
  assert.equal(await people(), before); // Nobody who was turned away left an account behind.

  // One invite makes one account, however many try at once.
  const code = await invite();
  const keys = [newKey(), newKey(), newKey()];
  const tries = await Promise.all(keys.map((key) => join({ invite: code }, key)));
  assert.deepEqual(tries.map((r) => r.status).sort(), [200, 404, 404]);
  const at = tries.findIndex((r) => r.status === 200);
  assert.deepEqual([tries[at].data.group, tries[at].data.isAdmin], [{ id: group.id, name: "Team" }, false]);
  assert.equal((await ok(keys[at], "GET", "/overview")).groups[0].id, group.id);
  assert.equal(await people(), before + 1);
  assert.equal((await join({}, keys[at])).status, 200); // Already joined, so no invite is needed.

  const admin = adminCode();
  const admins = await Promise.all([join({ adminCode: admin }), join({ adminCode: admin })]);
  assert.deepEqual(admins.map((r) => r.status).sort(), [200, 404]);
  const added = admins.find((r) => r.status === 200).data;
  assert.equal(added.isAdmin, true);

  await ok(ann.key, "DELETE", `/admin/people/${tries[at].data.id}`);
  await ok(ann.key, "DELETE", `/admin/people/${added.id}/admin`);
  await ok(ann.key, "DELETE", `/admin/people/${added.id}`);
  await ok(ann.key, "PATCH", "/admin/server", { joining: "open" });
  assert.equal((await join()).status, 200);
});

test("a backup restores to an identical server", async () => {
  await ok(bob.key, "POST", `/lists/${list.id}/bookmarks`, {
    url: "https://quote.test",
    title: "It's; a \"test\" -- 日本語 🎉",
    note: "line one\nline two;",
  });
  const saved = await ok(ann.key, "GET", "/admin/backup");
  assert.deepEqual(Object.keys(saved.tables), BACKUP_TABLES);
  // Every table is either in the backup or left out on purpose, so a new one can't be forgotten.
  const tables = execute("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
  const skipped = ["invites", "admin_codes", "backup_links", "d1_migrations"];
  assert.deepEqual(
    tables.filter((t) => !/^(sqlite_|_cf_)/.test(t) && !skipped.includes(t)).sort(),
    [...BACKUP_TABLES].sort(),
  );

  const copy = mkdtempSync(join(tmpdir(), "groupmarks-restore-"));
  try {
    const to = ["--local", "--config", "server/wrangler.jsonc", "--persist-to", copy];
    execFileSync(wrangler, ["d1", "migrations", "apply", "groupmarks", ...to], { env: { ...process.env, CI: "1" } });
    writeFileSync(join(copy, "restore.sql"), restoreSql(saved));
    execFileSync(wrangler, ["d1", "execute", "groupmarks", "--yes", "--file", join(copy, "restore.sql"), ...to]);
    for (const table of ["users", "members", "bookmarks", "comments", "opened", "settings"]) {
      assert.deepEqual(execute(`SELECT * FROM ${table}`, copy), saved.tables[table], table);
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  assert.throws(() => restoreSql({ app: "other" }), /isn't a GroupMarks backup/);
  assert.throws(() => restoreSql({ ...saved, tables: { users: [{ "id) --": 1 }] } }), /column/);
});

test("a backup link works once, briefly, and only while its maker is an admin", async () => {
  const site = BASE.replace("/api", "");
  const link = async () => site + (await ok(ann.key, "POST", "/admin/backup-link")).path;
  const url = await link();
  const responses = await Promise.all([fetch(url), fetch(url)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 404]);
  const file = responses.find((r) => r.status === 200);
  assert.match(file.headers.get("Content-Disposition"), /^attachment; filename="groupmarks-backup-[\d-]+\.json"$/);
  assert.equal(file.headers.get("Access-Control-Allow-Origin"), null); // Other sites can't read it.
  assert.deepEqual((await file.json()).tables.users.length, execute("SELECT id FROM users").length);

  const expired = await link();
  execute("UPDATE backup_links SET expires_at = 1");
  assert.equal((await fetch(expired)).status, 404);
  const demoted = await link();
  execute(`UPDATE users SET is_admin = 0 WHERE id = ${ann.id}`);
  assert.equal((await fetch(demoted)).status, 404);
  execute(`UPDATE users SET is_admin = 1 WHERE id = ${ann.id}`);
  assert.equal((await fetch(`${site}/backup`)).status, 404);
});

test("deleting an account removes that person's things everywhere, and nobody else's", async () => {
  const zoe = await person("Zoe");
  const join = async (owner, groupId, who) => {
    const { code } = await ok(owner.key, "POST", `/groups/${groupId}/invites`);
    await ok(who.key, "POST", "/join", { code });
  };
  const add = (who, listId, url) => ok(who.key, "POST", `/lists/${listId}/bookmarks`, { url });
  const page = async (listId) => (await ok(ann.key, "GET", `/lists/${listId}/bookmarks`)).bookmarks;

  // Her own group, which Ann has joined; and a list, link, comment and thumbs up in Ann's group.
  const own = await ok(zoe.key, "POST", "/groups", { name: "Zoe's" });
  await join(zoe, own.id, ann);
  await join(ann, group.id, zoe);
  const zoesList = await ok(zoe.key, "POST", `/groups/${group.id}/lists`, { name: "Zoe's list" });
  await add(ann, zoesList.id, "https://ann-in-zoes-list.test");
  const annsLink = await add(ann, list.id, "https://ann-keeps.test");
  const zoesLink = await add(zoe, list.id, "https://zoe-loses.test");
  await ok(zoe.key, "POST", `/bookmarks/${annsLink.id}/comments`, { body: "from Zoe" });
  await ok(ann.key, "POST", `/bookmarks/${annsLink.id}/comments`, { body: "from Ann" });
  await ok(ann.key, "POST", `/bookmarks/${zoesLink.id}/comments`, { body: "on Zoe's link" });
  await ok(zoe.key, "POST", `/bookmarks/${annsLink.id}/like`);
  await ok(ann.key, "DELETE", `/groups/${group.id}/members/${zoe.id}`); // Even after leaving.

  assert.deepEqual(await ok(zoe.key, "GET", "/account"), {
    groups: ["Zoe's"],
    lists: [{ name: "Zoe's list", group: "Team" }],
    bookmarks: 1,
    comments: 1,
  });
  await ok(zoe.key, "DELETE", "/account");

  await fails(401, zoe.key, "GET", "/overview");
  const { groups } = await ok(ann.key, "GET", "/overview");
  assert.deepEqual(groups.map((g) => g.name), ["Team"]);
  assert.ok(!groups[0].lists.some((l) => l.id === zoesList.id));
  const left = await page(list.id);
  assert.ok(!left.some((b) => b.id === zoesLink.id));
  assert.deepEqual(left.find((b) => b.id === annsLink.id).likes, []);
  const comments = await ok(ann.key, "GET", `/bookmarks/${annsLink.id}/comments`);
  assert.deepEqual(comments.map((c) => c.body), ["from Ann"]);
  assert.ok((await ok(bob.key, "GET", "/overview")).groups.length); // Others are untouched.
});

test("deleting a group removes everything in it", async () => {
  await ok(ann.key, "DELETE", `/groups/${group.id}`);
  await fails(404, bob.key, "GET", `/lists/${list.id}/bookmarks`);
  assert.deepEqual((await ok(bob.key, "GET", "/overview")).groups, []);
});
