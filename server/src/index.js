import { BACKUP_TABLES, backupFile } from "./backup.js";

const DAY = 24 * 60 * 60 * 1000;
const INVITE_LIFETIME = 2 * DAY; // Short, because removing someone from a group doesn't cancel its invites.
const PAGE_SIZE = 50;
const BACKUP_LINK_LIFETIME = 60 * 1000;
const ACTIVE_STEP = 60 * 60 * 1000; // Record activity at most hourly, to save writes.
const MAX_BODY = 32 * 1024;
const KEY = /^gm_[A-Za-z0-9_-]{43}$/;

// Any origin may call the API: access depends only on the bearer key, never on cookies.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (data, status = 200) =>
  Response.json(data, { status, headers: { ...CORS, "Cache-Control": "no-store" } });

const randomCode = () =>
  [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function text(value, label, max, required = true) {
  const s = typeof value === "string" ? value.trim() : "";
  if (required && !s) throw new HttpError(400, `${label} is required.`);
  if (s.length > max) throw new HttpError(400, `${label} is too long (${max} characters at most).`);
  return s;
}

function webUrl(value) {
  const s = text(value, "Link", 4000);
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new HttpError(400, "That isn't a valid link.");
  }
  // Blocks javascript:, data:, file: and browser-internal pages.
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpError(400, "Only web pages (http or https) can be saved.");
  }
  return url.href;
}

async function readBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, "Request is too large.");
  try {
    const body = JSON.parse(raw || "{}");
    if (body && typeof body === "object") return body;
  } catch {}
  throw new HttpError(400, "Request body must be JSON.");
}

async function keyHash(request) {
  const [scheme, key] = (request.headers.get("Authorization") ?? "").split(" ");
  if (scheme !== "Bearer" || !KEY.test(key)) throw new HttpError(401, "Missing or malformed key.");
  return sha256(key);
}

const findUser = (db, hash) =>
  db.prepare("SELECT id, name, is_admin, last_active FROM users WHERE key_hash = ?").bind(hash).first();

const keyChanged = () =>
  new HttpError(401, "Key changed, use recovery key to reconnect.", "key_changed");

const isReplaced = (db, hash) =>
  db.prepare("SELECT 1 AS found FROM replaced_keys WHERE key_hash = ?").bind(hash).first();

async function limit(env, request) {
  const { success } = await env.JOIN_LIMIT.limit({
    key: request.headers.get("CF-Connecting-IP") ?? "local",
  });
  if (!success) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
}

// Each lookup joins through members, so a non-member gets the same 404 as a missing record.
async function getGroup({ db, user }, id) {
  const group = await db
    .prepare(
      `SELECT g.id, g.name, g.owner_id FROM groups g
       JOIN members m ON m.group_id = g.id AND m.user_id = ? WHERE g.id = ?`,
    )
    .bind(user.id, id)
    .first();
  if (!group) throw new HttpError(404, "Group not found.");
  return group;
}

async function getOwnedGroup(ctx, id) {
  const group = await getGroup(ctx, id);
  if (group.owner_id !== ctx.user.id) throw new HttpError(403, "Only the group owner can do that.");
  return group;
}

async function getList({ db, user }, id) {
  const list = await db
    .prepare(
      `SELECT l.id, l.name, l.group_id, l.user_id, g.owner_id FROM lists l
       JOIN groups g ON g.id = l.group_id
       JOIN members m ON m.group_id = g.id AND m.user_id = ? WHERE l.id = ?`,
    )
    .bind(user.id, id)
    .first();
  if (!list) throw new HttpError(404, "List not found.");
  return list;
}

async function getBookmark({ db, user }, id) {
  const bookmark = await db
    .prepare(
      `SELECT b.id, b.user_id, g.owner_id FROM bookmarks b
       JOIN lists l ON l.id = b.list_id
       JOIN groups g ON g.id = l.group_id
       JOIN members m ON m.group_id = g.id AND m.user_id = ? WHERE b.id = ?`,
    )
    .bind(user.id, id)
    .first();
  if (!bookmark) throw new HttpError(404, "Bookmark not found.");
  return bookmark;
}

const badInvite = () => new HttpError(404, "That invite is wrong, expired, or already used.");
const badAdminCode = () => new HttpError(404, "That admin code is wrong, expired, or already used.");

// Who can create an account: "open" is anyone, "closed" is only people with an invite.
const JOINING = ["open", "closed"];
const joining = (db) => db.prepare("SELECT value FROM settings WHERE name = 'joining'").first("value");

const publicUser = ({ id, name, is_admin }) => ({ id, name, isAdmin: !!is_admin });

async function register({ env, db, request, body }) {
  await limit(env, request);
  const hash = await keyHash(request);
  const name = text(body.name, "Name", 40);
  if (await isReplaced(db, hash)) throw keyChanged();
  const existing = await findUser(db, hash);
  if (existing) return publicUser(existing);
  if (body.invite) return registerWithInvite(db, hash, name, body.invite);
  if (body.adminCode) return registerAdmin(db, hash, name, body.adminCode);
  if ((await joining(db)) !== "open") {
    // Extensions before 0.1.5 don't send the invite here, so this also has to make sense to them.
    throw new HttpError(
      403,
      "This server is closed, so you need an invite to join. If you have one, update GroupMarks to version 0.1.5 or later and try again.",
      "closed",
    );
  }
  await db
    .prepare("INSERT INTO users (key_hash, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(hash, name, Date.now())
    .run();
  return publicUser(await findUser(db, hash));
}

// Uses up the invite, creates the account and joins the group in one transaction, so one invite
// can't make several accounts and a bad one makes none.
async function registerWithInvite(db, keyHash, name, invite) {
  const codeHash = await sha256(text(invite, "Invite code", 100).toLowerCase());
  const claim = crypto.randomUUID();
  const now = Date.now();
  const claimed = "FROM invites WHERE code_hash = ? AND claim = ?";
  const [, , , group] = await db.batch([
    db
      .prepare("UPDATE invites SET claim = ? WHERE code_hash = ? AND claim IS NULL AND expires_at > ?")
      .bind(claim, codeHash, now),
    db
      .prepare(`INSERT INTO users (key_hash, name, created_at) SELECT ?, ?, ? ${claimed}`)
      .bind(keyHash, name, now, codeHash, claim),
    db
      .prepare(`INSERT INTO members SELECT group_id, (SELECT id FROM users WHERE key_hash = ?), ? ${claimed}`)
      .bind(keyHash, now, codeHash, claim),
    db
      .prepare(`SELECT id, name FROM groups WHERE id = (SELECT group_id ${claimed})`)
      .bind(codeHash, claim),
  ]);
  if (!group.results.length) throw badInvite();
  return { ...publicUser(await findUser(db, keyHash)), group: group.results[0] };
}

// How the person who set up a closed server gets in, the first time or after losing their key.
async function registerAdmin(db, keyHash, name, adminCode) {
  const codeHash = await sha256(text(adminCode, "Admin code", 100).toLowerCase());
  const now = Date.now();
  const [added] = await db.batch([
    db
      .prepare(
        `INSERT INTO users (key_hash, name, created_at, is_admin)
         SELECT ?, ?, ?, 1 FROM admin_codes WHERE code_hash = ? AND expires_at > ?`,
      )
      .bind(keyHash, name, now, codeHash, now),
    db.prepare("DELETE FROM admin_codes WHERE code_hash = ?").bind(codeHash),
  ]);
  if (!added.meta.changes) throw badAdminCode();
  return publicUser(await findUser(db, keyHash));
}

async function replaceKey({ db, user, request, body }) {
  if (!KEY.test(body.key)) throw new HttpError(400, "The new key is malformed.");
  const [oldHash, newHash] = [await keyHash(request), await sha256(body.key)];
  if ((await findUser(db, newHash)) || (await isReplaced(db, newHash))) {
    throw new HttpError(400, "The new key has already been used.");
  }
  const [, updated] = await db.batch([
    db.prepare("INSERT OR IGNORE INTO replaced_keys VALUES (?, ?)").bind(oldHash, Date.now()),
    // Matching the old key means that if two browsers do this at once, only one succeeds.
    db
      .prepare("UPDATE users SET key_hash = ? WHERE id = ? AND key_hash = ?")
      .bind(newHash, user.id, oldHash),
  ]);
  if (!updated.meta.changes) throw keyChanged();
  return { ok: true };
}

async function renameUser({ db, user, body }) {
  const name = text(body.name, "Name", 40);
  await db.prepare("UPDATE users SET name = ? WHERE id = ?").bind(name, user.id).run();
  return { ok: true };
}

// What deleting the account would remove, so the panel can spell it out first.
async function accountSummary({ db, user }) {
  const [groups, lists, bookmarks, comments] = await db.batch([
    db.prepare("SELECT name FROM groups WHERE owner_id = ? ORDER BY id").bind(user.id),
    db
      .prepare(
        `SELECT l.name, g.name AS group_name FROM lists l JOIN groups g ON g.id = l.group_id
         WHERE l.user_id = ?1 AND g.owner_id != ?1 ORDER BY l.id`,
      )
      .bind(user.id),
    db.prepare("SELECT COUNT(*) AS n FROM bookmarks WHERE user_id = ?").bind(user.id),
    db.prepare("SELECT COUNT(*) AS n FROM comments WHERE user_id = ?").bind(user.id),
  ]);
  return {
    groups: groups.results.map((g) => g.name),
    lists: lists.results.map((l) => ({ name: l.name, group: l.group_name })),
    bookmarks: bookmarks.results[0].n,
    comments: comments.results[0].n,
  };
}

// One transaction. Foreign keys remove whatever hangs off each row: a group's lists, a list's
// links, a link's comments, and this person's memberships, thumbs up, archive and read markers.
async function deleteUser(db, id) {
  await db.batch(
    [
      "DELETE FROM groups WHERE owner_id = ?",
      "DELETE FROM lists WHERE user_id = ?",
      "DELETE FROM bookmarks WHERE user_id = ?",
      "DELETE FROM comments WHERE user_id = ?",
      "DELETE FROM users WHERE id = ?",
    ].map((sql) => db.prepare(sql).bind(id)),
  );
  return { ok: true };
}

const deleteAccount = ({ db, user }) => deleteUser(db, user.id);

// ---- Admin ----
// Admins see who is on the server and how much they've added, but not the links and comments.

const adminOnly =
  (handler) =>
  (ctx, ...args) => {
    if (!ctx.user.is_admin) throw new HttpError(403, "Only a server admin can do that.");
    return handler(ctx, ...args);
  };

async function claimAdmin({ env, db, user, request, body }) {
  await limit(env, request);
  const hash = await sha256(text(body.code, "Admin code", 100).toLowerCase());
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE users SET is_admin = 1 WHERE id = ?
         AND EXISTS (SELECT 1 FROM admin_codes WHERE code_hash = ? AND expires_at > ?)`,
      )
      .bind(user.id, hash, Date.now()),
    db.prepare("DELETE FROM admin_codes WHERE code_hash = ?").bind(hash),
  ]);
  if (!updated.meta.changes) throw badAdminCode();
  return { ok: true };
}

async function serverSummary({ db }) {
  const [people, groups, lists] = await db.batch([
    db.prepare(
      `SELECT u.id, u.name, u.is_admin, u.created_at, u.last_active,
         (SELECT COUNT(*) FROM bookmarks WHERE user_id = u.id) AS links,
         (SELECT COUNT(*) FROM comments WHERE user_id = u.id) AS comments
       FROM users u ORDER BY u.id`,
    ),
    db.prepare(
      `SELECT g.id, g.name, u.name AS owner,
         (SELECT COUNT(*) FROM members WHERE group_id = g.id) AS members
       FROM groups g JOIN users u ON u.id = g.owner_id ORDER BY g.id`,
    ),
    db.prepare(
      `SELECT l.id, l.group_id, l.name,
         (SELECT COUNT(*) FROM bookmarks WHERE list_id = l.id) AS links
       FROM lists l ORDER BY l.id`,
    ),
  ]);
  return {
    joining: await joining(db),
    people: people.results.map((p) => ({
      id: p.id,
      name: p.name,
      isAdmin: !!p.is_admin,
      joinedAt: p.created_at,
      lastActive: p.last_active,
      links: p.links,
      comments: p.comments,
    })),
    groups: groups.results.map((g) => ({
      ...g,
      lists: lists.results
        .filter((l) => l.group_id === g.id)
        .map(({ id, name, links }) => ({ id, name, links })),
    })),
  };
}

async function changeServer({ db, body }) {
  if (!JOINING.includes(body.joining)) throw new HttpError(400, "A server is either open or closed.");
  await db.prepare("INSERT OR REPLACE INTO settings VALUES ('joining', ?)").bind(body.joining).run();
  return { ok: true };
}

async function findPerson(db, id) {
  const person = await db.prepare("SELECT id, is_admin FROM users WHERE id = ?").bind(id).first();
  if (!person) throw new HttpError(404, "Person not found.");
  return person;
}

async function adminDeletePerson({ db }, id) {
  if ((await findPerson(db, id)).is_admin) {
    throw new HttpError(400, "Admins can't be deleted here. Remove them as an admin first.");
  }
  return deleteUser(db, id);
}

async function addAdmin({ db }, id) {
  await findPerson(db, id);
  await db.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(id).run();
  return { ok: true };
}

async function removeAdmin({ db }, id) {
  // Checked and changed in one statement, so two admins can't remove each other at once.
  const { meta } = await db
    .prepare(
      `UPDATE users SET is_admin = 0 WHERE id = ? AND is_admin = 1
       AND (SELECT COUNT(*) FROM users WHERE is_admin = 1) > 1`,
    )
    .bind(id)
    .run();
  if (!meta.changes) throw new HttpError(400, "A server needs at least one admin.");
  return { ok: true };
}

const adminDelete = (table) => async ({ db }, id) => {
  await db.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
  return { ok: true };
};

async function backup({ db }) {
  const results = await db.batch(BACKUP_TABLES.map((table) => db.prepare(`SELECT * FROM ${table}`)));
  return backupFile(results.map((r) => r.results));
}

// Safari can't save a file from an extension's popup, so the panel opens a link to it instead.
async function createBackupLink({ db, user }) {
  const token = randomCode();
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM backup_links WHERE expires_at < ?").bind(now),
    db
      .prepare("INSERT INTO backup_links VALUES (?, ?, ?)")
      .bind(await sha256(token), user.id, now + BACKUP_LINK_LIFETIME),
  ]);
  return { path: `/backup?token=${token}` };
}

async function downloadBackup(request, env) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const link = await env.DB.prepare("DELETE FROM backup_links WHERE token_hash = ? RETURNING user_id, expires_at")
    .bind(await sha256(token))
    .first();
  const admin =
    link?.expires_at > Date.now() &&
    (await env.DB.prepare("SELECT 1 FROM users WHERE id = ? AND is_admin = 1").bind(link.user_id).first());
  if (!admin) throw new HttpError(404, "This download link has expired. Use Download backup again for a new one.");
  const day = new Date().toISOString().slice(0, 10);
  return new Response(JSON.stringify(await backup({ db: env.DB })), {
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="groupmarks-backup-${day}.json"`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

// Everything the panel needs to draw its menus, with unread counts per list.
async function overview({ db, user }) {
  const [groups, lists] = await db.batch([
    db
      .prepare(
        `SELECT g.id, g.name, g.owner_id = ?1 AS is_owner FROM groups g
         JOIN members m ON m.group_id = g.id WHERE m.user_id = ?1 ORDER BY g.id`,
      )
      .bind(user.id),
    db
      .prepare(
        // newLinks counts what this person hasn't opened. The other two count what others added
        // since this person last looked at the list.
        `SELECT l.id, l.group_id, l.name, l.user_id,
           (SELECT COUNT(*) FROM bookmarks b WHERE b.list_id = l.id
              AND NOT EXISTS (SELECT 1 FROM opened o WHERE o.bookmark_id = b.id AND o.user_id = ?1)
              AND NOT EXISTS (SELECT 1 FROM archived a WHERE a.bookmark_id = b.id AND a.user_id = ?1)
           ) AS newLinks,
           (SELECT COUNT(*) FROM bookmarks b WHERE b.list_id = l.id AND b.user_id != ?1
              AND NOT EXISTS (SELECT 1 FROM archived a WHERE a.bookmark_id = b.id AND a.user_id = ?1)
              AND b.created_at > COALESCE(s.seen_at, m.joined_at)) AS unseenLinks,
           (SELECT COUNT(*) FROM comments c JOIN bookmarks b ON b.id = c.bookmark_id
              WHERE b.list_id = l.id AND c.user_id != ?1
              AND NOT EXISTS (SELECT 1 FROM archived a WHERE a.bookmark_id = b.id AND a.user_id = ?1)
              AND c.created_at > COALESCE(s.seen_at, m.joined_at)) AS newComments
         FROM lists l
         JOIN members m ON m.group_id = l.group_id AND m.user_id = ?1
         LEFT JOIN list_seen s ON s.list_id = l.id AND s.user_id = ?1
         ORDER BY l.id`,
      )
      .bind(user.id),
  ]);
  return {
    user: publicUser(user),
    groups: groups.results.map((g) => ({
      id: g.id,
      name: g.name,
      isOwner: !!g.is_owner,
      lists: lists.results
        .filter((l) => l.group_id === g.id)
        .map((l) => ({
          id: l.id,
          name: l.name,
          unread: l.unseenLinks + l.newComments,
          newLinks: l.newLinks,
          newComments: l.newComments,
          canRename: !!g.is_owner || l.user_id === user.id,
        })),
    })),
  };
}

async function createGroup({ db, user, body }) {
  const name = text(body.name, "Group name", 60);
  const now = Date.now();
  const group = await db
    .prepare("INSERT INTO groups (name, owner_id, created_at) VALUES (?, ?, ?) RETURNING id, name")
    .bind(name, user.id, now)
    .first();
  await db.batch([
    db.prepare("INSERT INTO members VALUES (?, ?, ?)").bind(group.id, user.id, now),
    db
      .prepare("INSERT INTO lists (group_id, user_id, name, created_at) VALUES (?, ?, 'General', ?)")
      .bind(group.id, user.id, now),
  ]);
  return group;
}

async function renameGroup(ctx, id) {
  await getOwnedGroup(ctx, id);
  const name = text(ctx.body.name, "Group name", 60);
  await ctx.db.prepare("UPDATE groups SET name = ? WHERE id = ?").bind(name, id).run();
  return { ok: true };
}

async function deleteGroup(ctx, id) {
  await getOwnedGroup(ctx, id);
  await ctx.db.prepare("DELETE FROM groups WHERE id = ?").bind(id).run();
  return { ok: true };
}

async function listMembers(ctx, id) {
  const group = await getGroup(ctx, id);
  const { results } = await ctx.db
    .prepare(
      `SELECT u.id, u.name FROM members m JOIN users u ON u.id = m.user_id
       WHERE m.group_id = ? ORDER BY m.joined_at, u.id`,
    )
    .bind(id)
    .all();
  return results.map((u) => ({ ...u, isOwner: u.id === group.owner_id }));
}

async function removeMember(ctx, id, userId) {
  const group = await getGroup(ctx, id);
  if (userId !== ctx.user.id && group.owner_id !== ctx.user.id) {
    throw new HttpError(403, "Only the group owner can remove people.");
  }
  if (userId === group.owner_id) {
    throw new HttpError(400, "The owner can't leave. Delete the group instead.");
  }
  await ctx.db
    .prepare("DELETE FROM members WHERE group_id = ? AND user_id = ?")
    .bind(id, userId)
    .run();
  return { ok: true };
}

async function createInvite(ctx, id) {
  await getOwnedGroup(ctx, id);
  const code = randomCode();
  const now = Date.now();
  const expiresAt = now + INVITE_LIFETIME;
  await ctx.db.batch([
    ctx.db.prepare("DELETE FROM invites WHERE expires_at < ?").bind(now),
    ctx.db
      .prepare("INSERT INTO invites (code_hash, group_id, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256(code), id, expiresAt),
  ]);
  return { code, expiresAt };
}

async function join({ env, db, user, request, body }) {
  await limit(env, request);
  const hash = await sha256(text(body.code, "Invite code", 100).toLowerCase());
  const now = Date.now();
  const group = await db
    .prepare(
      `SELECT g.id, g.name, m.user_id AS member FROM invites i JOIN groups g ON g.id = i.group_id
       LEFT JOIN members m ON m.group_id = g.id AND m.user_id = ?
       WHERE i.code_hash = ? AND i.claim IS NULL AND i.expires_at > ?`,
    )
    .bind(user.id, hash, now)
    .first();
  if (!group) throw badInvite();
  const result = { id: group.id, name: group.name };
  if (group.member) return result; // Already in: leave the code for someone else.

  // Claim and join in one transaction. If two people race, only one claim matches.
  const claim = crypto.randomUUID();
  const [, joined] = await db.batch([
    db
      .prepare("UPDATE invites SET claim = ? WHERE code_hash = ? AND claim IS NULL AND expires_at > ?")
      .bind(claim, hash, now),
    db
      .prepare(
        "INSERT OR IGNORE INTO members SELECT group_id, ?, ? FROM invites WHERE code_hash = ? AND claim = ?",
      )
      .bind(user.id, now, hash, claim),
  ]);
  if (!joined.meta.changes) throw new HttpError(404, "That invite was already used.");
  return result;
}

async function createList(ctx, groupId) {
  await getGroup(ctx, groupId);
  return ctx.db
    .prepare(
      "INSERT INTO lists (group_id, user_id, name, created_at) VALUES (?, ?, ?, ?) RETURNING id, name",
    )
    .bind(groupId, ctx.user.id, text(ctx.body.name, "List name", 60), Date.now())
    .first();
}

async function renameList(ctx, id) {
  const list = await getList(ctx, id);
  if (list.user_id !== ctx.user.id && list.owner_id !== ctx.user.id) {
    throw new HttpError(403, "Only the person who made this list, or the group owner, can rename it.");
  }
  const name = text(ctx.body.name, "List name", 60);
  await ctx.db.prepare("UPDATE lists SET name = ? WHERE id = ?").bind(name, id).run();
  return { ok: true };
}

async function deleteList(ctx, id) {
  const list = await getList(ctx, id);
  if (list.owner_id !== ctx.user.id) throw new HttpError(403, "Only the group owner can delete lists.");
  await ctx.db.prepare("DELETE FROM lists WHERE id = ?").bind(id).run();
  return { ok: true };
}

const commentView = (ctx, c, ownerId) => ({
  id: c.id,
  body: c.body,
  createdAt: c.created_at,
  author: c.author,
  editedAt: c.edited_at,
  canEdit: c.user_id === ctx.user.id,
  canDelete: c.user_id === ctx.user.id || ownerId === ctx.user.id,
});

// Returns a lookup from bookmark id to who liked it, earliest first.
async function likesFor({ db, user }, bookmarkIds) {
  const { results } = await db
    .prepare(
      `SELECT k.bookmark_id, k.user_id, u.name FROM likes k JOIN users u ON u.id = k.user_id
       WHERE k.bookmark_id IN (SELECT value FROM json_each(?)) ORDER BY k.created_at, u.id`,
    )
    .bind(JSON.stringify(bookmarkIds))
    .all();
  return (id) => {
    const mine = results.filter((k) => k.bookmark_id === id);
    return { likes: mine.map((k) => k.name), liked: mine.some((k) => k.user_id === user.id) };
  };
}

async function like(ctx, id) {
  await getBookmark(ctx, id);
  await ctx.db
    .prepare("INSERT OR IGNORE INTO likes VALUES (?, ?, ?)")
    .bind(id, ctx.user.id, Date.now())
    .run();
  return (await likesFor(ctx, [id]))(id);
}

async function unlike(ctx, id) {
  await getBookmark(ctx, id);
  await ctx.db
    .prepare("DELETE FROM likes WHERE bookmark_id = ? AND user_id = ?")
    .bind(id, ctx.user.id)
    .run();
  return (await likesFor(ctx, [id]))(id);
}

async function listBookmarks(ctx, id) {
  const list = await getList(ctx, id);
  const before = Number(ctx.url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
  const wantArchived = ctx.url.searchParams.has("archived") ? 1 : 0;
  const now = Date.now();
  const counts = await ctx.db
    .prepare(
      `SELECT COUNT(*) AS everything, COUNT(a.bookmark_id) AS archived FROM bookmarks b
       LEFT JOIN archived a ON a.bookmark_id = b.id AND a.user_id = ? WHERE b.list_id = ?`,
    )
    .bind(ctx.user.id, id)
    .first();
  const { results } = await ctx.db
    .prepare(
      `SELECT b.id, b.url, b.title, b.note, b.created_at, b.user_id, u.name AS author,
         (SELECT COUNT(*) FROM comments c WHERE c.bookmark_id = b.id) AS comments,
         NOT EXISTS (SELECT 1 FROM opened o WHERE o.bookmark_id = b.id AND o.user_id = ?) AS is_new
       FROM bookmarks b JOIN users u ON u.id = b.user_id
       WHERE b.list_id = ? AND b.id < ?
         AND EXISTS (SELECT 1 FROM archived a WHERE a.bookmark_id = b.id AND a.user_id = ?) = ?
       ORDER BY b.id DESC LIMIT ?`,
    )
    .bind(ctx.user.id, id, before, ctx.user.id, wantArchived, PAGE_SIZE + 1)
    .all();
  const page = results.slice(0, PAGE_SIZE);
  const likes = await likesFor(ctx, page.map((b) => b.id));
  return {
    // The panel sends this back to mark the list as read up to what it has actually shown.
    asOf: now,
    archivedCount: counts.archived,
    total: counts.everything - counts.archived,
    more: results.length > PAGE_SIZE,
    bookmarks: page.map((b) => ({
      id: b.id,
      url: b.url,
      title: b.title,
      note: b.note,
      createdAt: b.created_at,
      author: b.author,
      comments: b.comments,
      isNew: !!b.is_new,
      ...likes(b.id),
      canDelete: b.user_id === ctx.user.id || list.owner_id === ctx.user.id,
    })),
  };
}

async function markSeen(ctx, id) {
  await getList(ctx, id);
  const at = Math.min(Number(ctx.body.at) || 0, Date.now());
  await ctx.db
    .prepare(
      `INSERT INTO list_seen (list_id, user_id, seen_at) VALUES (?, ?, ?)
       ON CONFLICT DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)`,
    )
    .bind(id, ctx.user.id, at)
    .run();
  return { ok: true };
}

async function addBookmark(ctx, listId) {
  await getList(ctx, listId);
  const url = webUrl(ctx.body.url);
  const title = text(ctx.body.title, "Title", 300, false) || url.slice(0, 300);
  const note = text(ctx.body.note, "Note", 1000, false);
  const bookmark = await ctx.db
    .prepare(
      `INSERT INTO bookmarks (list_id, user_id, url, title, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(listId, ctx.user.id, url, title, note, Date.now())
    .first();
  await markOpened(ctx, bookmark.id); // They were just on the page.
  return bookmark;
}

async function deleteBookmark(ctx, id) {
  const bookmark = await getBookmark(ctx, id);
  if (bookmark.user_id !== ctx.user.id && bookmark.owner_id !== ctx.user.id) {
    throw new HttpError(403, "Only the person who added this, or the group owner, can delete it.");
  }
  await ctx.db.prepare("DELETE FROM bookmarks WHERE id = ?").bind(id).run();
  return { ok: true };
}

async function listComments(ctx, bookmarkId) {
  const bookmark = await getBookmark(ctx, bookmarkId);
  const { results } = await ctx.db
    .prepare(
      `SELECT c.id, c.body, c.created_at, c.edited_at, c.user_id, u.name AS author FROM comments c
       JOIN users u ON u.id = c.user_id WHERE c.bookmark_id = ? ORDER BY c.id`,
    )
    .bind(bookmarkId)
    .all();
  return results.map((c) => commentView(ctx, c, bookmark.owner_id));
}

async function addComment(ctx, bookmarkId) {
  await getBookmark(ctx, bookmarkId);
  return ctx.db
    .prepare(
      "INSERT INTO comments (bookmark_id, user_id, body, created_at) VALUES (?, ?, ?, ?) RETURNING id",
    )
    .bind(bookmarkId, ctx.user.id, text(ctx.body.body, "Comment", 2000), Date.now())
    .first();
}

const markOpened = ({ db, user }, id) =>
  db.prepare("INSERT OR IGNORE INTO opened VALUES (?, ?)").bind(user.id, id).run();

async function open(ctx, id) {
  await getBookmark(ctx, id);
  await markOpened(ctx, id);
  return { ok: true };
}

async function openAll(ctx, listId) {
  await getList(ctx, listId);
  await ctx.db
    .prepare("INSERT OR IGNORE INTO opened SELECT ?, id FROM bookmarks WHERE list_id = ?")
    .bind(ctx.user.id, listId)
    .run();
  return { ok: true };
}

async function archive(ctx, id) {
  await getBookmark(ctx, id);
  await ctx.db
    .prepare("INSERT OR IGNORE INTO archived VALUES (?, ?, ?)")
    .bind(ctx.user.id, id, Date.now())
    .run();
  return { ok: true };
}

async function unarchive(ctx, id) {
  await getBookmark(ctx, id);
  await ctx.db
    .prepare("DELETE FROM archived WHERE user_id = ? AND bookmark_id = ?")
    .bind(ctx.user.id, id)
    .run();
  return { ok: true };
}

async function findComment(ctx, id) {
  const comment = await ctx.db
    .prepare("SELECT bookmark_id, user_id FROM comments WHERE id = ?")
    .bind(id)
    .first();
  if (!comment) throw new HttpError(404, "Comment not found.");
  const bookmark = await getBookmark(ctx, comment.bookmark_id);
  return { ...comment, owner_id: bookmark.owner_id };
}

async function editComment(ctx, id) {
  const comment = await findComment(ctx, id);
  if (comment.user_id !== ctx.user.id) {
    throw new HttpError(403, "Only the author can edit a comment.");
  }
  await ctx.db
    .prepare("UPDATE comments SET body = ?, edited_at = ? WHERE id = ?")
    .bind(text(ctx.body.body, "Comment", 2000), Date.now(), id)
    .run();
  return { ok: true };
}

async function deleteComment(ctx, id) {
  const comment = await findComment(ctx, id);
  if (comment.user_id !== ctx.user.id && comment.owner_id !== ctx.user.id) {
    throw new HttpError(403, "Only the author, or the group owner, can delete a comment.");
  }
  await ctx.db.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
  return { ok: true };
}

const routes = [
  ["GET", /^\/api\/overview$/, overview],
  ["POST", /^\/api\/key$/, replaceKey],
  ["GET", /^\/api\/account$/, accountSummary],
  ["PATCH", /^\/api\/account$/, renameUser],
  ["DELETE", /^\/api\/account$/, deleteAccount],
  ["POST", /^\/api\/admin\/claim$/, claimAdmin],
  ["GET", /^\/api\/admin\/server$/, adminOnly(serverSummary)],
  ["PATCH", /^\/api\/admin\/server$/, adminOnly(changeServer)],
  ["GET", /^\/api\/admin\/backup$/, adminOnly(backup)],
  ["POST", /^\/api\/admin\/backup-link$/, adminOnly(createBackupLink)],
  ["DELETE", /^\/api\/admin\/people\/(\d+)$/, adminOnly(adminDeletePerson)],
  ["POST", /^\/api\/admin\/people\/(\d+)\/admin$/, adminOnly(addAdmin)],
  ["DELETE", /^\/api\/admin\/people\/(\d+)\/admin$/, adminOnly(removeAdmin)],
  ["DELETE", /^\/api\/admin\/groups\/(\d+)$/, adminOnly(adminDelete("groups"))],
  ["DELETE", /^\/api\/admin\/lists\/(\d+)$/, adminOnly(adminDelete("lists"))],
  ["POST", /^\/api\/join$/, join],
  ["POST", /^\/api\/groups$/, createGroup],
  ["PATCH", /^\/api\/groups\/(\d+)$/, renameGroup],
  ["DELETE", /^\/api\/groups\/(\d+)$/, deleteGroup],
  ["GET", /^\/api\/groups\/(\d+)\/members$/, listMembers],
  ["DELETE", /^\/api\/groups\/(\d+)\/members\/(\d+)$/, removeMember],
  ["POST", /^\/api\/groups\/(\d+)\/invites$/, createInvite],
  ["POST", /^\/api\/groups\/(\d+)\/lists$/, createList],
  ["PATCH", /^\/api\/lists\/(\d+)$/, renameList],
  ["DELETE", /^\/api\/lists\/(\d+)$/, deleteList],
  ["GET", /^\/api\/lists\/(\d+)\/bookmarks$/, listBookmarks],
  ["POST", /^\/api\/lists\/(\d+)\/bookmarks$/, addBookmark],
  ["POST", /^\/api\/lists\/(\d+)\/seen$/, markSeen],
  ["POST", /^\/api\/lists\/(\d+)\/open-all$/, openAll],
  ["POST", /^\/api\/bookmarks\/(\d+)\/open$/, open],
  ["DELETE", /^\/api\/bookmarks\/(\d+)$/, deleteBookmark],
  ["POST", /^\/api\/bookmarks\/(\d+)\/like$/, like],
  ["DELETE", /^\/api\/bookmarks\/(\d+)\/like$/, unlike],
  ["POST", /^\/api\/bookmarks\/(\d+)\/archive$/, archive],
  ["DELETE", /^\/api\/bookmarks\/(\d+)\/archive$/, unarchive],
  ["GET", /^\/api\/bookmarks\/(\d+)\/comments$/, listComments],
  ["POST", /^\/api\/bookmarks\/(\d+)\/comments$/, addComment],
  ["PATCH", /^\/api\/comments\/(\d+)$/, editComment],
  ["DELETE", /^\/api\/comments\/(\d+)$/, deleteComment],
];

// Shown to someone who clicks an invite link instead of pasting it. The code is in the part
// after "#", which browsers never send, so it doesn't reach the server or its logs.
const JOIN_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>GroupMarks invite</title>
<body style="font:16px/1.5 system-ui;max-width:32em;margin:15vh auto;padding:0 1em">
<h1>You're invited to GroupMarks</h1>
<p>Copy this page's full address, open the GroupMarks extension in your browser, and paste it
where it asks for an invite.</p>`;

async function handle(request, env) {
  const url = new URL(request.url);
  // Lets the extension check an address before sending a key to it.
  if (request.method === "GET" && url.pathname === "/api/info") return { app: "groupmarks" };
  const ctx = { env, db: env.DB, request, url, body: {} };
  if (request.method === "POST" || request.method === "PATCH") ctx.body = await readBody(request);
  if (request.method === "POST" && url.pathname === "/api/register") return register(ctx);

  for (const [method, pattern, handler] of routes) {
    const match = method === request.method && pattern.exec(url.pathname);
    if (!match) continue;
    const hash = await keyHash(request);
    ctx.user = await findUser(ctx.db, hash);
    if (!ctx.user) {
      throw (await isReplaced(ctx.db, hash))
        ? keyChanged()
        : new HttpError(401, "This key isn't recognised.");
    }
    if (Date.now() - (ctx.user.last_active ?? 0) > ACTIVE_STEP) {
      await ctx.db.prepare("UPDATE users SET last_active = ? WHERE id = ?").bind(Date.now(), ctx.user.id).run();
    }
    return handler(ctx, ...match.slice(1).map(Number));
  }
  throw new HttpError(404, "Not found.");
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method === "GET" && new URL(request.url).pathname === "/join") {
      return new Response(JOIN_PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer" },
      });
    }
    try {
      if (request.method === "GET" && new URL(request.url).pathname === "/backup") {
        return await downloadBackup(request, env);
      }
      return json(await handle(request, env));
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message, code: error.code }, error.status);
      console.error(error);
      return json({ error: "Something went wrong on the server." }, 500);
    }
  },
};
