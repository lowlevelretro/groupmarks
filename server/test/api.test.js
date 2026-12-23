// Runs the real Worker and a throwaway local database through wrangler.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}/api`;
const state = mkdtempSync(join(tmpdir(), "groupmarks-test-"));
const common = ["--config", "server/wrangler.jsonc", "--persist-to", state];
const wrangler = "node_modules/.bin/wrangler";
let server;

const newKey = () => `gm_${randomBytes(32).toString("base64url")}`;

async function call(key, method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(key && { Authorization: `Bearer ${key}` }), "Content-Type": "application/json" },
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

let ann, bob, eve, group, list;

before(async () => {
  execFileSync(wrangler, ["d1", "migrations", "apply", "groupmarks", "--local", ...common], {
    env: { ...process.env, CI: "1" },
  });
  server = spawn(wrangler, ["dev", "--port", String(PORT), ...common], { stdio: "ignore" });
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
  assert.deepEqual(again, { id: ann.id, name: "Ann" });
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
