import {
  addAccount,
  api,
  checkServer,
  ext,
  generateKey,
  getAccounts,
  hostOf,
  INVITE,
  inviteLink,
  KEY,
  parseLink,
  parseServer,
  recoveryKey,
  removeAccount,
  replaceKey,
  request,
  resumeKeyChange,
  setBadge,
  updateAccount,
} from "./api.js";
import { DOWNLOAD_PAGE, findUpdate } from "./update.js";

const app = document.getElementById("app");
const notice = document.getElementById("notice");
const details = document.getElementById("details");
const detailsNotice = h("p", { className: "notice", role: "alert", hidden: true });
const REFRESH_MS = 60_000;

const SLOW_MS = 2500;
const SERVER_GUIDE = "https://github.com/lowlevelretro/groupmarks#run-your-own-server";

let servers = []; // One per account: { server, overview, error }. The overview lists its groups.
let selected = {}; // The open list: { server, groupId, listId }. Ids are only unique per server.
let showArchived = false;
let oldestLoaded; // Id of the last link loaded by scrolling, so a refresh can load as far again.
let screen = "main"; // "welcome", "reconnect", "main", "settings" or "manage"
let screenServer; // Which server the "reconnect" and "manage" screens are about.
let keyReplacedOn; // Set just after replacing a key, to show what to do next.

// ---- Helpers ----

// Builds elements from text only, so nothing typed by a group member can become HTML.
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (name in el) el[name] = value;
    else el.setAttribute(name, value);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

function showError(error) {
  if (error.code === "key_changed" && screen !== "reconnect") {
    // Loading everything again sorts it out, or explains what to do.
    details.close();
    screen = "main";
    refresh().catch(showError);
    return;
  }
  // The open details cover the page, so the message has to appear inside them.
  const target = details.open ? detailsNotice : notice;
  target.textContent = error.message;
  target.hidden = false;
}

// Runs an action with its button disabled, and shows any failure at the top.
async function run(button, action) {
  notice.hidden = detailsNotice.hidden = true;
  if (button) button.disabled = true;
  try {
    await action();
  } catch (error) {
    showError(error);
  } finally {
    if (button) button.disabled = false;
  }
}

const btn = (label, action, className = "") =>
  h("button", { type: "button", className, onclick: (e) => run(e.currentTarget, action) }, label);

// The first click asks, the second acts.
function confirmBtn(label, question, action, className = "link danger") {
  const button = btn(label, async () => {
    if (button.textContent !== question) {
      const name = button.getAttribute("aria-label");
      button.textContent = question;
      button.className = "link danger";
      button.removeAttribute("aria-label");
      setTimeout(() => {
        button.textContent = label;
        button.className = className;
        if (name) button.setAttribute("aria-label", name);
      }, 4000);
      return;
    }
    await action();
  }, className);
  return button;
}

// A link that opens something in its place. The content gets a button for closing it again.
function expandBox(label, content, className = "link") {
  const box = h("div", {});
  const open = btn(label, async () => {
    box.replaceChildren(await content(btn("Cancel", async () => box.replaceChildren(open))));
    box.querySelector("input")?.select();
  }, className);
  box.append(open);
  return box;
}

const renameBox = (label, current, rename, maxLength = 60) =>
  expandBox(label, (cancel) => {
    const name = field("New name", { maxLength, value: current });
    return form(
      async () => {
        await rename(name.value);
        await refresh();
      },
      h("div", { className: "row" }, name, submit("Save"), cancel),
    );
  });

// For anything that deletes other people's things too: the name has to be typed first.
function typeToDelete(name, warning, action, cancel) {
  const plain = (text) => text.trim().replace(/\s+/g, " ").toLowerCase();
  const typed = field("Type the name to confirm", { autocomplete: "off", placeholder: name });
  return form(
    async () => {
      if (plain(typed.value) !== plain(name)) throw new Error(`Type "${name}" exactly to delete it.`);
      await action();
    },
    h("p", {}, warning, " This can't be undone. To confirm, type ", h("strong", {}, name), "."),
    typed,
    h("div", { className: "row" }, h("button", { type: "submit", className: "danger" }, "Delete"), cancel),
  );
}

const deleteBox = (label, name, warning, action) =>
  expandBox(label, (cancel) => typeToDelete(name, warning, action, cancel), "link danger");

function form(action, ...children) {
  return h(
    "form",
    {
      onsubmit: (e) => {
        e.preventDefault();
        run(e.submitter, action);
      },
    },
    ...children,
  );
}

const submit = (label) => h("button", { type: "submit", className: "primary" }, label);

const field = (label, props) => h("input", { "aria-label": label, placeholder: label, required: true, ...props });

function copyBtn(label, text) {
  const button = btn(label, async () => {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = label), 2000);
  });
  return button;
}

function when(ms) {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });
}

// Short date for the list: the year appears only when it isn't this year.
function dateOf(ms) {
  const date = new Date(ms);
  const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year });
}

function siteOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---- Loading ----

// Every group on every server, each knowing its server and who you are there.
const allGroups = () =>
  servers.flatMap(({ server, overview }) =>
    (overview?.groups ?? []).map((g) => ({ ...g, server, me: overview.user })),
  );

// The selection is left alone when its server is down, so it comes back when the server does.
function currentGroup() {
  const groups = allGroups();
  return (
    groups.find((g) => g.server === selected.server && g.id === selected.groupId) ??
    groups.find((g) => g.server === selected.server) ??
    groups[0]
  );
}

async function loadServer(entry) {
  const load = () => api(entry.server, "GET", "/overview");
  try {
    entry.overview = await load().catch(async (error) => {
      if (error.code === "key_changed" && (await resumeKeyChange(entry.server))) return load();
      throw error;
    });
    entry.error = undefined;
    for (const { lists } of entry.overview.groups) {
      lists.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    }
  } catch (error) {
    entry.error = error;
    if (error.status === 401) entry.overview = undefined;
  }
}

const updateBadge = () =>
  setBadge(
    servers.flatMap((s) => s.overview ?? []),
    servers.some((s) => s.error?.code === "key_changed"),
  );

async function loadServers() {
  const accounts = await getAccounts();
  if (!selected.server) selected = (await ext.storage.local.get("selected")).selected ?? {};
  // What was known before stays usable if a server can't be reached this time.
  const entries = accounts.map(({ server }) => ({ ...servers.find((s) => s.server === server), server }));
  servers = entries;
  const loads = entries.map(loadServer);
  const all = Promise.all(loads).then(() => "all");
  const open = loads[entries.findIndex((s) => s.server === selected.server)];
  const slow = new Promise((resolve) => setTimeout(resolve, SLOW_MS));
  // Don't let one slow server hold up the others: show what's there, and add the rest later.
  if ((await Promise.race([all, Promise.all([open, slow])])) !== "all") {
    all.then(() => {
      if (servers !== entries) return;
      updateBadge();
      if (!isTyping()) render().catch(showError);
    });
  }
  updateBadge();
}

async function refresh() {
  await loadServers();
  if (!servers.length) {
    screen = "welcome";
  } else if (servers.length === 1 && servers[0].error?.code === "key_changed") {
    screen = "reconnect";
    screenServer = servers[0].server;
  }
  await render();
}

async function select(server, groupId, listId) {
  selected = { server, groupId, listId };
  showArchived = false;
  oldestLoaded = undefined;
  await ext.storage.local.set({ selected });
  await refresh();
}

async function openGroup(server, groupId) {
  screen = "main";
  await select(server, groupId);
}

let renderCount = 0;
async function render() {
  const current = ++renderCount;
  const views = { welcome: welcomeView, reconnect: reconnectView, main: mainView, settings: settingsView, manage: manageView };
  const content = await views[screen]();
  // A slower, older render must not replace a newer one.
  if (current === renderCount) app.replaceChildren(...content.filter(Boolean));
}

async function show(name, server) {
  screen = name;
  screenServer = server;
  keyReplacedOn = undefined;
  await render();
}

// ---- Joining and connecting ----

const isConnected = async (server) => (await getAccounts()).some((a) => a.server === server);
const myName = () => servers.find((s) => s.overview)?.overview.user.name ?? "";

const nameField = () => field("Your name", { maxLength: 40, autocomplete: "nickname", value: myName() });
const serverField = () =>
  field("Server address", { placeholder: "groupmarks.example.com", autocapitalize: "off", spellcheck: false });
const inviteField = () => field("Invite", { autocomplete: "off", placeholder: "Paste an invite" });

// One new key per server for each visit to a form: trying again doesn't leave extra users behind,
// and a server that turns someone away never sees the key they go on to use elsewhere.
function newKeys() {
  const keys = new Map();
  return (server) => keys.get(server) ?? keys.set(server, generateKey()).get(server);
}

// "proof" is what gets someone into a closed server: { invite } or { adminCode }.
async function register(server, name, key, proof) {
  await checkServer(server);
  return request({ server, key }, "POST", "/register", { name, ...proof });
}

// Works for an invite from any server. A new server gets its own new key.
async function join(invite, name, keyFor) {
  const { server, secret: code } = parseLink(invite, INVITE, "invite");
  if (await isConnected(server)) {
    const group = await api(server, "POST", "/join", { code });
    return openGroup(server, group.id);
  }
  if (!name) throw new Error('Choose "Add a server" to join a group on a new server.');
  const account = { server, key: keyFor(server) };
  const { group: joined } = await register(server, name, account.key, { invite: code });
  // Servers before 0.1.5 only create the account, so joining is a second step there.
  const group = joined ?? (await request(account, "POST", "/join", { code }));
  await addAccount(account);
  await openGroup(server, group.id);
}

async function signIn(account) {
  const isFirst = !(await getAccounts()).length;
  await addAccount(account);
  if (isFirst || screen === "reconnect") return openGroup(account.server);
  screen = "settings";
  await refresh();
}

// The first screen, and also "Add a server".
function welcomeView() {
  const keyFor = newKeys();
  const invite = inviteField();
  const inviteName = nameField();
  const server = serverField();
  const serverName = nameField();
  const adminCode = field("Admin code", { autocomplete: "off", required: false });
  const closed = h("div", { className: "stack", hidden: true },
    h("p", {}, "This server is closed, so you need an invite to join. Ask someone who has a group there, then paste it under \"I have an invite\"."),
    h("p", {}, "If you run this server, enter the admin code from setup instead (npm run admin makes a new one)."),
    adminCode);
  // An admin code is only for the server it was made on.
  server.addEventListener("input", () => {
    closed.hidden = true;
    adminCode.value = "";
  });
  const isFirst = !servers.length;

  return [
    h("div", { className: "row spread" },
      h("h1", {}, isFirst ? "GroupMarks" : "Add a server"),
      !isFirst && btn("Back", () => show("settings"))),
    isFirst && h("p", {}, "Bookmarks you share with a group. Your own bookmarks are never touched."),
    form(
      () => join(invite.value, inviteName.value, keyFor),
      h("h2", {}, "I have an invite"),
      invite,
      inviteName,
      submit("Join"),
    ),
    form(
      async () => {
        const address = parseServer(server.value);
        if (await isConnected(address)) throw new Error(`You're already connected to ${hostOf(address)}.`);
        const account = { server: address, key: keyFor(address) };
        const code = adminCode.value.trim();
        try {
          await register(address, serverName.value, account.key, code && { adminCode: code });
        } catch (error) {
          if (error.code !== "closed") throw error;
          closed.hidden = false;
          return;
        }
        await signIn(account);
      },
      h("h2", {}, "Connect to a server"),
      server,
      serverName,
      closed,
      h("button", { type: "submit" }, "Connect"),
      h("p", { className: "help" },
        h("a", { href: SERVER_GUIDE, target: "_blank", rel: "noopener noreferrer" }, "How do I get a server?")),
    ),
    recoveryForm("I already use GroupMarks in another browser"),
  ];
}

function recoveryForm(heading) {
  const recovery = field("Recovery key", { autocomplete: "off", type: "password" });
  return form(
    async () => {
      const { server, secret: key } = parseLink(recovery.value, KEY, "recovery key");
      if (server !== screenServer && (await isConnected(server))) {
        throw new Error(`You're already connected to ${hostOf(server)}. Sign out of it first to use another key.`);
      }
      await checkServer(server);
      await request({ server, key }, "GET", "/overview");
      await signIn({ server, key });
    },
    h("h2", {}, heading),
    recovery,
    h("button", { type: "submit" }, "Use this key"),
  );
}

const reconnectView = () => [
  h("h1", {}, "Key changed, use recovery key to reconnect"),
  h("p", {}, `Your key for ${hostOf(screenServer)} was replaced from another browser. There, open Settings, look under "Your account here" and choose Copy recovery key, then paste it here.`),
  recoveryForm("New recovery key"),
  servers.length > 1 && h("div", {}, btn("Back", () => show("main"))),
  h("div", {}, signOutBtn(screenServer)),
];

// Servers that couldn't be loaded, with what to do about each.
const problems = () =>
  servers
    .filter((s) => s.error)
    .map(({ server, error }) =>
      h("div", { className: "problem" },
        h("span", {}, error.status === 401 ? `${hostOf(server)}: ${error.message}` : error.message),
        error.code === "key_changed" && btn("Reconnect", () => show("reconnect", server))));

// ---- Bookmarks ----

async function mainView() {
  const group = currentGroup();
  const groups = allGroups();
  const option = (g) => {
    const isOpen = g.server === group.server && g.id === group.id;
    const fresh = g.lists.reduce((sum, l) => sum + (l.newLinks ?? 0), 0);
    return h("option", { value: groups.indexOf(g), selected: isOpen },
      !isOpen && fresh ? `${g.name} (${fresh} new)` : g.name);
  };
  const header = h(
    "div",
    { className: "row spread" },
    group
      ? h(
          "select",
          {
            "aria-label": "Group",
            onchange: (e) => {
              const { server, id } = groups[e.target.value];
              run(null, () => select(server, id));
            },
          },
          servers
            .map(({ server }) => [server, groups.filter((g) => g.server === server)])
            .filter(([, its]) => its.length)
            .map(([server, its]) => h("optgroup", { label: hostOf(server) }, its.map(option))),
        )
      : h("h1", {}, "GroupMarks"),
    btn("Settings", () => show("settings")),
  );
  if (!group) {
    const isBroken = servers.some((s) => s.error);
    return [
      header,
      ...problems(),
      isBroken ? h("div", {}, btn("Try again", refresh)) : h("p", {}, "You're not in a group yet."),
      joinForm(),
      createGroupForm(),
    ];
  }

  const { server } = group;
  const list = group.lists.find((l) => l.id === selected.listId) ?? group.lists[0];
  let newCount = countTag(list?.newLinks);
  const listBar = h(
    "div",
    { className: "lists" },
    group.lists.map((l) =>
      h(
        "button",
        {
          type: "button",
          "aria-pressed": String(l === list),
          onclick: (e) => run(e.currentTarget, () => select(server, group.id, l.id)),
        },
        l.name,
        l === list ? newCount : countTag(l.newLinks),
        l.newComments > 0 &&
          h("span", { className: "count", title: `${count(l.newComments, "new comment")}` }, `💬${l.newComments}`),
      ),
    ),
    btn("+ List", async () => {
      newList.hidden = false;
      newList.querySelector("input").focus();
    }),
  );
  const listName = field("New list name", { maxLength: 60 });
  const newList = form(
    async () => {
      const added = await api(server, "POST", `/groups/${group.id}/lists`, { name: listName.value });
      await select(server, group.id, added.id);
    },
    h("div", { className: "row" }, listName, submit("Add")),
  );
  newList.hidden = true;

  if (!list) return [header, ...problems(), listBar, newList, h("p", {}, "This group has no lists. Add one to start.")];

  const path = `/lists/${list.id}/bookmarks?${showArchived ? "archived=1&" : ""}`;
  const page = await api(server, "GET", path);
  const toItem = (b) => bookmarkItem({ ...b, server }, onOpened);
  rows.clear();
  const summary = h("span", {});
  // Called when a link is opened, so the counts drop without waiting for a refresh.
  const onOpened = () => {
    list.newLinks = Math.max(0, list.newLinks - 1);
    newCount.replaceWith((newCount = countTag(list.newLinks)));
    drawSummary();
  };
  const drawSummary = () => {
    summary.textContent = [
      page.total !== undefined && count(page.total, "link"),
      list.newLinks > 0 && `${list.newLinks} new`,
      servers.length > 1 && `on ${hostOf(server)}`,
    ].filter(Boolean).join(", ");
    markAll.hidden = !list.newLinks;
  };
  const markAll = confirmBtn("Mark all as opened", "Mark every link as opened?", async () => {
    await api(server, "POST", `/lists/${list.id}/open-all`);
    await refresh();
  });
  markAll.classList.remove("danger");
  drawSummary();
  const items = h("ul", { className: "bookmarks" }, page.bookmarks.map(toItem));
  if (list.unread && !showArchived) {
    await api(server, "POST", `/lists/${list.id}/seen`, { at: page.asOf });
    list.unread = 0; // The number stays visible until the next refresh.
    updateBadge();
  }

  // Loads the next page when the end of the list scrolls into view. It stays a real button, so
  // it can also be pressed, for example to try again after an error.
  let last = page.bookmarks.at(-1)?.id;
  let more = page.more;
  const loadNext = async () => {
    const next = await api(server, "GET", `${path}before=${last}`);
    items.append(...next.bookmarks.map(toItem));
    last = next.bookmarks.at(-1)?.id ?? last;
    more = next.more;
    older.hidden = !more;
  };
  const older = btn("Show more", async () => {
    await loadNext();
    oldestLoaded = last;
    // Observing again reports the button's position, in case it is still in view.
    endWatcher.unobserve(older);
    endWatcher.observe(older);
  });
  older.hidden = !more;
  while (more && oldestLoaded && last > oldestLoaded) await loadNext();
  endWatcher.disconnect();
  endWatcher.observe(older);

  return [
    header,
    ...problems(),
    listBar,
    newList,
    showArchived
      ? h("p", { className: "muted" }, "Links you archived. Only you stopped seeing them.")
      : saveForm(list, server),
    !showArchived && page.bookmarks.length > 0 &&
      h("div", { className: "row spread muted" }, summary, markAll),
    page.bookmarks.length ? items : h("p", { className: "muted" },
          showArchived || page.archivedCount ? "Nothing here." : "Nothing here yet. Save the first page."),
    older,
    (showArchived || page.archivedCount > 0) &&
      h("div", {}, btn(showArchived ? "Back to list" : `Archived (${page.archivedCount})`, async () => {
        showArchived = !showArchived;
        oldestLoaded = undefined;
        await render();
      }, "link")),
    list.canRename && !showArchived &&
      renameBox("Rename this list", list.name, (name) => api(server, "PATCH", `/lists/${list.id}`, { name })),
    group.isOwner && !showArchived &&
      deleteBox("Delete this list", list.name, "This deletes the list and its links for everyone.", async () => {
        await api(server, "DELETE", `/lists/${list.id}`);
        await select(server, group.id);
      }),
  ];
}

const endWatcher = new IntersectionObserver(
  (entries) => {
    const end = entries.at(-1);
    if (end.isIntersecting && !end.target.disabled) end.target.click();
  },
  { rootMargin: "300px" },
);

const countTag = (n) =>
  h("span", { className: "count", hidden: !n, title: `${n} not opened yet` }, String(n ?? ""));

function saveForm(list, server) {
  const box = h("div", {});
  const open = btn(
    `Save this page to ${list.name}`,
    async () => {
      const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
      const isWeb = /^https?:/.test(tab?.url ?? "");
      const url = field("Link", { type: "url", value: isWeb ? tab.url : "" });
      const title = field("Title", { maxLength: 300, required: false, value: isWeb ? tab.title.slice(0, 300) : "" });
      const note = field("Note (optional)", { maxLength: 1000, required: false });
      box.replaceChildren(
        form(
          async () => {
            await api(server, "POST", `/lists/${list.id}/bookmarks`, {
              url: url.value,
              title: title.value,
              note: note.value,
            });
            await refresh();
          },
          h("div", { className: "card stack" }, title, url, note,
            h("div", { className: "row" }, submit("Save"), btn("Cancel", async () => box.replaceChildren(open)))),
        ),
      );
      note.focus();
    },
    "primary",
  );
  box.append(open);
  return box;
}

// Applies new values to a bookmark and redraws its row, if the row is on screen.
const rows = new Map();
function patch(b, values) {
  Object.assign(b, values);
  rows.get(b.id)?.(values);
}

function likeButton(b, onChange) {
  const names = b.likes.join(", ");
  return h(
    "button",
    {
      type: "button",
      className: b.likes.length ? "pill like" : "pill like none",
      "aria-pressed": String(b.liked),
      "aria-label": `Thumbs up, ${b.likes.length}${names && `: ${names}`}`,
      onclick: (e) =>
        run(e.currentTarget, async () => {
          onChange(await api(b.server, b.liked ? "DELETE" : "POST", `/bookmarks/${b.id}/like`));
        }),
    },
    "👍",
    b.likes.length > 0 && ` ${b.likes.length}`,
    h("span", { className: "tip" }, names || "No thumbs up yet"),
  );
}

// Spread onto a link to a bookmark. Covers normal, keyboard and middle clicks.
function opens(b) {
  const opened = (e) => {
    if (!b.isNew || (e.type === "auxclick" && e.button !== 1)) return;
    ext.runtime.sendMessage({ opened: b.id, server: b.server });
    patch(b, { isNew: false });
  };
  return { href: b.url, target: "_blank", rel: "noopener noreferrer", onclick: opened, onauxclick: opened };
}

function bookmarkItem(bookmark, onOpened) {
  const b = { ...bookmark };
  const li = h("li", {
    onclick: (e) => {
      if (!li.classList.contains("gone") && !e.target.closest("a, button")) run(null, () => openDetails(b));
    },
  });
  const draw = () =>
    li.replaceChildren(
      h("div", { className: "summary" },
        h("div", { className: "headline" },
          b.isNew && h("span", { className: "new" }, "New"),
          h("a", { className: "title", title: b.title, ...opens(b) }, b.title)),
        h("p", { className: "muted" },
          h("span", { title: new Date(b.createdAt).toLocaleString() }, `Added ${dateOf(b.createdAt)}`),
          ` by ${b.author}, ${siteOf(b.url)}`)),
      h("button", {
        type: "button",
        className: "pill",
        title: "Details and comments",
        "aria-label": `Details and comments, ${b.comments}`,
        onclick: () => run(null, () => openDetails(b)),
      }, "💬", b.comments > 0 && ` ${b.comments}`),
      likeButton(b, (values) => patch(b, values)),
      archiveButton(),
    );
  // Swaps the row for a short message with an undo, until the list next refreshes.
  function archiveButton() {
    const label = showArchived ? "Put back in the list" : "Archive, for you only";
    const [act, undo] = showArchived ? ["DELETE", "POST"] : ["POST", "DELETE"];
    const button = btn(showArchived ? "↩" : "×", async () => {
      await api(b.server, act, `/bookmarks/${b.id}/archive`);
      rows.delete(b.id);
      li.classList.add("gone");
      li.replaceChildren(
        h("p", { className: "muted summary" }, `${showArchived ? "Put back" : "Archived"}: ${b.title}`),
        btn("Undo", async () => {
          await api(b.server, undo, `/bookmarks/${b.id}/archive`);
          await refresh();
        }, "link"),
      );
    }, "pill dismiss");
    button.title = label;
    button.setAttribute("aria-label", label);
    return button;
  }
  rows.set(b.id, (values) => {
    if (values.isNew === false && !showArchived) onOpened();
    Object.assign(b, values);
    draw();
  });
  draw();
  return li;
}

// ---- Slide-out details ----

let reloadDetails; // Set while the details are open.

async function openDetails(bookmark) {
  const b = { ...bookmark };
  const thread = h("div", { className: "comments" });
  const heading = h("h2", {}, "Comments");
  const likes = h("div", { className: "row" });

  function drawLikes() {
    likes.replaceChildren(
      likeButton(b, (values) => {
        patch(b, values);
        drawLikes();
      }),
      h("span", { className: "muted" }, b.likes.length ? b.likes.join(", ") : "No thumbs up yet"),
    );
  }

  async function reload() {
    const comments = await api(b.server, "GET", `/bookmarks/${b.id}/comments`);
    thread.replaceChildren(...comments.map(commentItem));
    thread.hidden = !comments.length;
    heading.textContent = comments.length ? `Comments (${comments.length})` : "No comments yet";
    if (b.comments !== comments.length) patch(b, { comments: comments.length });
  }

  function commentItem(c) {
    const item = h("div", { className: "comment" });
    const view = () =>
      item.replaceChildren(
        h("p", { className: "body" }, c.body),
        h("div", { className: "actions muted" },
          h("span", { title: new Date(c.createdAt).toLocaleString() },
            `${c.author}, ${when(c.createdAt)}${c.editedAt ? ", edited" : ""}`),
          ...(c.canEdit ? [btn("Edit", async () => edit(), "link")] : []),
          ...(c.canDelete
            ? [confirmBtn("Delete", "Really delete?", async () => {
                await api(b.server, "DELETE", `/comments/${c.id}`);
                await reload();
              })]
            : [])),
      );
    const edit = () => {
      const text = commentBox("Edit comment");
      text.value = c.body;
      item.replaceChildren(
        form(
          async () => {
            await api(b.server, "PATCH", `/comments/${c.id}`, { body: text.value });
            await reload();
          },
          text,
          h("div", { className: "row" }, submit("Save"), btn("Cancel", async () => view())),
        ),
      );
      text.focus();
    };
    view();
    return item;
  }

  const text = commentBox("Write a comment");
  drawLikes();
  await reload();
  detailsNotice.hidden = true;
  details.replaceChildren(
    h("div", { className: "row spread" },
      h("span", { className: "muted" }, `Added by ${b.author} on ${new Date(b.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`),
      btn("Close", async () => details.close())),
    detailsNotice,
    h("div", {},
      h("a", { className: "full-title", ...opens(b) }, b.title),
      h("p", { className: "muted" }, b.url)),
    likes,
    ...(b.note ? [h("div", {}, h("h2", {}, "Description"), h("p", { className: "body" }, b.note))] : []),
    heading,
    thread,
    form(
      async () => {
        await api(b.server, "POST", `/bookmarks/${b.id}/comments`, { body: text.value });
        text.value = "";
        await reload();
      },
      text,
      h("div", { className: "row" }, submit("Post")),
    ),
    ...(b.canDelete
      ? [h("div", {}, confirmBtn("Delete for everyone", "Really delete for the whole group?", async () => {
          await api(b.server, "DELETE", `/bookmarks/${b.id}`);
          details.close();
          await refresh();
        }))]
      : []),
  );
  reloadDetails = reload;
  if (!details.open) details.showModal();
}

const commentBox = (label) =>
  h("textarea", { "aria-label": label, placeholder: label, maxLength: 2000, required: true, rows: 2 });

details.addEventListener("close", () => {
  reloadDetails = undefined;
  details.replaceChildren();
});
// A click on the dialog element itself, not its contents, is a click on the backdrop.
details.addEventListener("click", (e) => {
  if (e.target === details && e.offsetX < 0) details.close();
});

// ---- Groups and settings ----

function joinForm(cancel) {
  const invite = inviteField();
  const keyFor = newKeys();
  const name = myName();
  return form(
    () => join(invite.value, name, keyFor),
    h("h2", {}, "Join a group"),
    h("div", { className: "row" }, invite, submit("Join"), cancel),
    name && h("p", { className: "muted" }, `An invite can be from any server. On a new one you'll join as ${name}.`),
  );
}

function createGroupForm(cancel) {
  const available = servers.filter((s) => s.overview);
  if (!available.length) return null;
  const name = field("Group name", { maxLength: 60 });
  const where = h("select", { "aria-label": "Server for the new group", hidden: available.length < 2 },
    available.map(({ server }) => h("option", { value: server }, hostOf(server))));
  return form(
    async () => {
      const server = where.value;
      const group = await api(server, "POST", "/groups", { name: name.value });
      await openGroup(server, group.id);
    },
    h("h2", {}, "Start a group"),
    where,
    h("div", { className: "row" }, name, submit("Create"), cancel),
  );
}

function inviteBox(group) {
  const box = h("div", { className: "stack" });
  box.append(
    btn("Invite someone", async () => {
      const { code, expiresAt } = await api(group.server, "POST", `/groups/${group.id}/invites`);
      const link = inviteLink(group.server, code);
      // Names the time zone, because the message may go to someone in another one.
      const until = new Date(expiresAt).toLocaleString(undefined, {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
      });
      const message =
        `${group.me.name} invited you to share bookmarks in "${group.name}" on GroupMarks.\n\n` +
        `1. Install the GroupMarks browser extension.\n` +
        `2. Open it, paste this invite and pick a name:\n\n${link}\n\n` +
        `The invite works once and expires on ${until}.`;
      const mailto =
        `mailto:?subject=${encodeURIComponent(`Join ${group.name} on GroupMarks`)}` +
        `&body=${encodeURIComponent(message.replaceAll("\n", "\r\n"))}`;
      box.replaceChildren(
        h("code", {}, link),
        h("p", { className: "muted" }, `Works for one person, until ${until}.`),
        h("div", { className: "row" },
          h("a", { href: mailto, target: "_blank" }, "Write email"),
          copyBtn("Copy message", message)),
      );
    }),
  );
  return box;
}

const signOutBtn = (server) =>
  confirmBtn("Sign out of this server", "Saved your key? Sign out", () => forgetAccount(server));

async function forgetAccount(server) {
  await removeAccount(server);
  if (selected.server === server) {
    selected = {};
    await ext.storage.local.remove(["selected", "groupId", "listId"]);
  }
  screen = "settings";
  await refresh(); // Goes to the first screen if that was the last server.
}

const deleteAccountBox = (server) =>
  expandBox("Delete my account", async (cancel) => {
    const mine = await api(server, "GET", "/account");
    const typed = field("Type DELETE to confirm", { autocomplete: "off", pattern: "\\s*[Dd][Ee][Ll][Ee][Tt][Ee]\\s*", title: "Type DELETE" });
    return form(
      async () => {
        await api(server, "DELETE", "/account");
        await forgetAccount(server);
      },
      h("h2", {}, `Delete your account on ${hostOf(server)}?`),
      h("p", {}, "This can't be undone. It deletes, for everyone:"),
      h("ul", {},
        mine.groups.length > 0 &&
          h("li", {}, `Every group you own, with all its lists and links: ${mine.groups.join(", ")}`),
        mine.lists.length > 0 &&
          h("li", {}, "All lists you created in other groups: ",
            mine.lists.map((l) => `${l.name} (${l.group})`).join(", ")),
        h("li", {}, `${count(mine.bookmarks, "link")} and ${count(mine.comments, "comment")} you added`),
        h("li", {}, "Your name, key, thumbs up and archive")),
      (mine.groups.length > 0 || mine.lists.length > 0) &&
        h("p", {}, "Links and comments other people added to those groups and lists are deleted too."),
      typed,
      h("div", { className: "row" }, h("button", { type: "submit", className: "danger" }, "Delete everything"), cancel),
    );
  }, "link danger");

// The same key at another address, for when a server moves.
const moveServerBox = ({ server, key }) =>
  expandBox("This server has moved", (cancel) => {
    const address = serverField();
    return form(
      async () => {
        const moved = parseServer(address.value);
        if (await isConnected(moved)) throw new Error(`You're already connected to ${hostOf(moved)}.`);
        await checkServer(moved);
        await request({ server: moved, key }, "GET", "/overview");
        await updateAccount(server, { server: moved });
        if (selected.server === server) {
          selected.server = moved;
          await ext.storage.local.set({ selected });
        }
        await refresh();
      },
      h("p", { className: "muted" }, "Enter its new address. You keep the same key."),
      h("div", { className: "row" }, address, submit("Connect"), cancel),
    );
  });

const openSections = new Set(); // Which folded sections are open, kept across refreshes.

const foldout = (id, label, ...content) =>
  h("details", {
    open: openSections.has(id),
    ontoggle: (e) => openSections[e.target.open ? "add" : "delete"](id),
  }, h("summary", {}, label), h("div", { className: "stack" }, ...content));

function accountSection(account, me) {
  const { server } = account;
  return foldout(`account ${server}`, "Your account here",
      me && renameBox("Change my name", me.name, (name) => api(server, "PATCH", "/account", { name }), 40),
      h("p", { className: "muted" },
        "Your recovery key signs you in on another browser. Keep it somewhere safe and never share it: ",
        "anyone who has it can post as you. If it leaks, replace it. If you lose it, it can't be recovered."),
      h("div", {}, copyBtn("Copy recovery key", recoveryKey(account))),
      me && h("div", {},
        confirmBtn("Replace my key", "Sign out my other browsers?", async () => {
          await replaceKey(server);
          keyReplacedOn = server;
          await render();
        })),
      keyReplacedOn === server && h("p", { role: "status" },
        "Key replaced. Copy the new recovery key above, save it, and paste it into your other browsers."),
      moveServerBox(account),
      h("div", {}, signOutBtn(server)),
      me && deleteAccountBox(server));
}

function memberList(group, members) {
  const { server } = group;
  return foldout(`members ${server} ${group.id}`, count(members.length, "member"),
    members.map((m) =>
      h("div", { className: "row spread" },
        h("span", {}, m.name,
          h("span", { className: "muted" },
            [m.isOwner && " owner", m.id === group.me.id && " you"].filter(Boolean).join(","))),
        group.isOwner && !m.isOwner &&
          confirmBtn("Remove", `Remove ${m.name}?`, async () => {
            await api(server, "DELETE", `/groups/${group.id}/members/${m.id}`);
            await refresh();
          }))));
}

// × leaves a group. For a group you own it means deleting it, so that needs its name typed.
function groupCard(group, members) {
  const { server } = group;
  const role = `${group.isOwner ? "Owner" : "Member"}, on ${hostOf(server)}`;
  if (servers.find((s) => s.server === server).error) {
    return h("section", { className: "card stack group" },
      h("h2", {}, group.name),
      h("p", { className: "muted" }, `${role}. Not available right now.`));
  }

  const confirmation = h("div", { hidden: true });
  const remove = group.isOwner
    ? btn("×", async () => {
        const cancel = btn("Cancel", async () => (confirmation.hidden = true));
        confirmation.replaceChildren(
          typeToDelete(group.name, "You own this group, so this deletes it for everyone, with all its lists and links.",
            async () => {
              await api(server, "DELETE", `/groups/${group.id}`);
              await refresh();
            }, cancel),
        );
        confirmation.hidden = false;
        confirmation.querySelector("input").focus();
      }, "pill dismiss")
    : confirmBtn("×", "Leave this group?", async () => {
        await api(server, "DELETE", `/groups/${group.id}/members/${group.me.id}`);
        await refresh();
      }, "pill dismiss");
  remove.title = group.isOwner ? "Delete this group" : "Leave this group";
  remove.setAttribute("aria-label", `${remove.title}: ${group.name}`);

  return h("section", { className: "card stack group" },
    h("div", { className: "row spread" }, h("h2", {}, group.name), remove),
    h("p", { className: "muted" }, role),
    confirmation,
    members && memberList(group, members),
    group.isOwner &&
      h("div", { className: "options" },
        inviteBox(group),
        renameBox("Rename group", group.name, (name) => api(server, "PATCH", `/groups/${group.id}`, { name }))));
}

function serverSection({ server, overview, error }, account) {
  const me = overview?.user;
  const others = servers.some((s) => s.server !== server && s.overview && !s.error);
  return h("div", { className: "server" },
    h("h3", {}, hostOf(server)),
    me && h("p", { className: "muted" }, `You are ${me.name}${me.isAdmin ? ", admin" : ""}`),
    error && h("p", { className: "problem" }, h("span", {}, error.message, others && !error.status && " Your other groups still work."),
      error.code === "key_changed" && btn("Reconnect", () => show("reconnect", server))),
    h("div", { className: "options" },
      !error && me?.isAdmin && h("div", {}, btn("Manage server", () => show("manage", server), "link")),
      // Servers from before there were admins don't say either way.
      !error && me?.isAdmin === false && adminCodeBox(server),
      accountSection(account, error ? undefined : me)));
}

async function settingsView() {
  const accounts = await getAccounts();
  const groups = allGroups();
  const members = await Promise.all(
    groups.map((g) => {
      if (servers.find((s) => s.server === g.server).error) return undefined;
      // One group's members failing to load shouldn't take the whole page down.
      return api(g.server, "GET", `/groups/${g.id}/members`).catch(() => undefined);
    }),
  );

  return [
    h("div", { className: "row spread" },
      h("h1", {}, "Settings"),
      btn("Done", async () => {
        screen = "main";
        keyReplacedOn = undefined;
        await refresh();
      })),
    h("p", { className: "section" }, "Groups"),
    ...groups.map((g, i) => groupCard(g, members[i])),
    !groups.length && h("p", { className: "muted" }, "You're not in a group yet."),
    h("div", { className: "options" },
      expandBox("Join a group", joinForm, ""),
      servers.some((s) => s.overview && !s.error) && expandBox("Start a group", createGroupForm, "")),
    h("p", { className: "section" }, "Servers"),
    h("section", { className: "card stack" },
      accounts.map((a) => serverSection(servers.find((s) => s.server === a.server) ?? { server: a.server }, a)),
      h("div", {}, btn("Add a server", () => show("welcome")))),
  ];
}

// ---- Managing a server ----

const adminCodeBox = (server) =>
  expandBox("I have an admin code", (cancel) => {
    const code = field("Admin code", { autocomplete: "off" });
    return form(
      async () => {
        await api(server, "POST", "/admin/claim", { code: code.value });
        await loadServers();
        await show("manage", server);
      },
      h("div", { className: "row" }, code, submit("Use"), cancel),
    );
  });

async function downloadBackup(server) {
  const { path } = await api(server, "POST", "/admin/backup-link");
  await ext.tabs.create({ url: server + path });
}

async function manageView() {
  const server = screenServer;
  const { joining, people, groups } = await api(server, "GET", "/admin/server");
  const me = servers.find((s) => s.server === server).overview.user;
  const act = (method, path, body) => async () => {
    await api(server, method, path, body);
    await loadServers();
    const isAdmin = servers.find((s) => s.server === server)?.overview?.user.isAdmin;
    await show(isAdmin ? "manage" : "settings", server);
  };
  const person = (p) =>
    h("div", {},
      h("div", {}, p.name,
        h("span", { className: "muted" },
          [p.isAdmin && " admin", p.id === me.id && " you"].filter(Boolean).join(","))),
      h("p", { className: "muted" },
        `Joined ${dateOf(p.joinedAt)}, ${p.lastActive ? `active ${when(p.lastActive)}` : "not active recently"}, `,
        `${count(p.links, "link")}, ${count(p.comments, "comment")}`),
      h("div", { className: "actions" },
        p.isAdmin
          ? confirmBtn("Remove as admin", `Stop ${p.name} managing this server?`, act("DELETE", `/admin/people/${p.id}/admin`))
          : [
              confirmBtn("Make admin", `Let ${p.name} manage this whole server?`, act("POST", `/admin/people/${p.id}/admin`)),
              deleteBox("Delete account", p.name,
                "This deletes their account, the groups they own, and every list, link and comment they added.",
                act("DELETE", `/admin/people/${p.id}`)),
            ]));
  const group = (g) =>
    h("div", {},
      h("div", {}, g.name),
      h("p", { className: "muted" }, `Owned by ${g.owner}, ${count(g.members, "member")}`),
      g.lists.map((l) =>
        h("div", { className: "row spread wrap" },
          h("span", {}, l.name, h("span", { className: "muted" }, ` ${count(l.links, "link")}`)),
          deleteBox("Delete list", l.name, "This deletes the list and its links for everyone.",
            act("DELETE", `/admin/lists/${l.id}`)))),
      deleteBox("Delete group", g.name, "This deletes the group for everyone, with all its lists and links.",
        act("DELETE", `/admin/groups/${g.id}`)));

  const joiningChoice = (value, label, meaning) => {
    const radio = h("input", { type: "radio", name: "joining", value, checked: joining === value });
    radio.addEventListener("change", () =>
      run(null, () =>
        act("PATCH", "/admin/server", { joining: value })().catch((error) => {
          radio.checked = false;
          section.querySelector(`[value="${joining}"]`).checked = true;
          throw error;
        })));
    return h("label", { className: "choice" }, radio,
      h("span", {}, label, h("span", { className: "muted" }, meaning)));
  };

  // Servers before 0.1.5 are always open and don't say so.
  const section = joining && h("section", { className: "card stack" },
    h("h2", {}, "Who can join"),
    joiningChoice("open", "Open", "Anyone who knows the server's address can join."),
    joiningChoice("closed", "Closed", "People need an invite to join. Nobody already here is affected."));

  return [
    h("div", { className: "row spread" },
      h("h1", {}, "Manage server"),
      btn("Back", () => show("settings"))),
    h("p", { className: "muted" }, hostOf(server)),
    section,
    h("section", { className: "card stack" },
      h("h2", {}, "Backup"),
      h("p", { className: "muted" },
        "Saves everything on this server to a file. It contains everyone's links and comments, so keep it private."),
      h("div", {}, btn("Download backup", () => downloadBackup(server)))),
    h("section", { className: "card stack" }, h("h2", {}, `People (${people.length})`), people.map(person)),
    h("section", { className: "card stack" },
      h("h2", {}, `Groups (${groups.length})`),
      groups.length ? groups.map(group) : h("p", { className: "muted" }, "No groups yet.")),
  ];
}

// ---- Start ----

// Safari has no side panel, so this page opens as a popup, which needs its own width.
// Firefox for Android has no sidebar either, but its popup fills the screen and the store updates it.
const isSafari = !ext.sidePanel && !ext.sidebarAction && !/Firefox\//.test(navigator.userAgent);
if (isSafari) document.documentElement.classList.add("popup");

async function showUpdate() {
  if (!isSafari) return;
  const version = await findUpdate();
  const line = document.getElementById("update");
  line.hidden = !version;
  if (!version) return;
  line.replaceChildren(
    `Version ${version} is available. `,
    h("a", { href: DOWNLOAD_PAGE, target: "_blank", rel: "noopener noreferrer" }, "Download it"),
  );
}

const isTyping = () =>
  [...document.querySelectorAll("input:not([type=radio]), textarea")].some((el) => el === document.activeElement || el.value);

// Pick up other people's changes, unless that would interrupt typing.
function autoRefresh() {
  showUpdate().catch(console.error);
  if (document.hidden || screen !== "main" || isTyping()) return;
  Promise.all([refresh(), reloadDetails?.()]).catch(showError);
}
setInterval(autoRefresh, REFRESH_MS);
document.addEventListener("visibilitychange", autoRefresh);

run(null, refresh);
showUpdate().catch(console.error);
