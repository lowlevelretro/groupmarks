import {
  api,
  checkServer,
  ext,
  generateKey,
  getAccount,
  INVITE,
  inviteLink,
  KEY,
  parseLink,
  parseServer,
  recoveryKey,
  replaceKey,
  resumeKeyChange,
  setAccount,
  setAlertBadge,
  setBadge,
} from "./api.js";
import { DOWNLOAD_PAGE, findUpdate } from "./update.js";

const app = document.getElementById("app");
const notice = document.getElementById("notice");
const details = document.getElementById("details");
const detailsNotice = h("p", { className: "notice", role: "alert", hidden: true });
const REFRESH_MS = 60_000;

let overview;
let groupId;
let listId;
let showArchived = false;
let oldestLoaded; // Id of the last link loaded by scrolling, so a refresh can load as far again.
let screen = "main"; // "welcome", "server", "reconnect", "main", "settings" or "manage"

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
    reconnect().catch(showError);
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
function confirmBtn(label, question, action) {
  const button = btn(label, async () => {
    if (button.textContent !== question) {
      button.textContent = question;
      setTimeout(() => (button.textContent = label), 4000);
      return;
    }
    await action();
  }, "link danger");
  return button;
}

// A link that turns into a name field, for renaming something in place.
function renameBox(label, current, rename, maxLength = 60) {
  const box = h("div", {});
  const open = btn(label, async () => {
    const name = field("New name", { maxLength, value: current });
    box.replaceChildren(
      form(
        async () => {
          await rename(name.value);
          await refresh();
        },
        h("div", { className: "row" }, name, submit("Save"),
          btn("Cancel", async () => box.replaceChildren(open))),
      ),
    );
    name.select();
  }, "link");
  box.append(open);
  return box;
}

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

const currentGroup = () => overview.groups.find((g) => g.id === groupId);

// ---- Loading ----

async function loadOverview() {
  overview = await api("GET", "/overview");
  for (const { lists } of overview.groups) {
    lists.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  }
  const saved = await ext.storage.local.get(["groupId", "listId"]);
  groupId ??= saved.groupId;
  listId ??= saved.listId;
  const group = currentGroup() ?? overview.groups[0];
  groupId = group?.id;
  listId = (group?.lists.find((l) => l.id === listId) ?? group?.lists[0])?.id;
  setBadge(overview);
}

async function refresh() {
  await loadOverview();
  await render();
}

async function select(newGroupId, newListId) {
  groupId = newGroupId;
  showArchived = false;
  oldestLoaded = undefined;
  listId = newListId ?? overview.groups.find((g) => g.id === groupId)?.lists[0]?.id;
  await ext.storage.local.set({ groupId, listId });
  await refresh();
}

let renderCount = 0;
async function render() {
  const current = ++renderCount;
  const views = { welcome: welcomeView, server: serverView, reconnect: reconnectView, main: mainView, settings: settingsView, manage: manageView };
  const content = await views[screen]();
  // A slower, older render must not replace a newer one.
  if (current === renderCount) app.replaceChildren(...content.filter(Boolean));
}

async function show(name) {
  screen = name;
  await render();
}

// ---- First run ----

const nameField = () => field("Your name", { maxLength: 40, autocomplete: "nickname" });
const serverField = () =>
  field("Server address", { placeholder: "groupmarks.example.com", autocapitalize: "off", spellcheck: false });

function welcomeView() {
  // One new key per visit to this screen, so trying again doesn't leave extra users behind.
  const newKey = generateKey();
  const invite = field("Invite", { autocomplete: "off", placeholder: "Paste your invite" });
  const inviteName = nameField();
  const server = serverField();
  const serverName = nameField();

  async function register(address, name) {
    const account = { server: address, key: newKey };
    await checkServer(address);
    await api("POST", "/register", { name }, account);
    return account;
  }

  return [
    h("h1", {}, "GroupMarks"),
    h("p", {}, "Bookmarks you share with a group. Your own bookmarks are never touched."),
    form(
      async () => {
        const { server: address, secret } = parseLink(invite.value, INVITE, "invite");
        const account = await register(address, inviteName.value);
        const group = await api("POST", "/join", { code: secret }, account);
        await signIn(account, group.id);
      },
      h("h2", {}, "I have an invite"),
      invite,
      inviteName,
      submit("Join"),
    ),
    form(
      async () => signIn(await register(parseServer(server.value), serverName.value)),
      h("h2", {}, "Connect to a server"),
      server,
      serverName,
      h("button", { type: "submit" }, "Connect"),
    ),
    recoveryForm("I already use GroupMarks in another browser"),
  ];
}

function recoveryForm(heading) {
  const recovery = field("Recovery key", { autocomplete: "off", type: "password" });
  return form(
    async () => {
      const { server, secret } = parseLink(recovery.value, KEY, "recovery key");
      const account = { server, key: secret };
      await checkServer(server);
      await api("GET", "/overview", undefined, account);
      await signIn(account);
    },
    h("h2", {}, heading),
    recovery,
    h("button", { type: "submit" }, "Use this key"),
  );
}

// The key was replaced: either from another browser, or here just before the connection dropped.
async function reconnect() {
  if (await resumeKeyChange()) return refresh();
  details.close();
  notice.hidden = true;
  setAlertBadge();
  await show("reconnect");
}

const reconnectView = () => [
  h("h1", {}, "Key changed, use recovery key to reconnect"),
  h("p", {}, "Your key was replaced from another browser. There, open Settings and choose Copy recovery key, then paste it here."),
  recoveryForm("New recovery key"),
  h("div", {}, signOutBtn()),
];

async function signIn(account, newGroupId) {
  await setAccount(account);
  groupId = newGroupId;
  listId = undefined;
  screen = "main";
  await refresh();
}

// Points the same key at another address, for when a server moves.
function changeServerForm() {
  const server = serverField();
  return form(
    async () => {
      const { key } = await getAccount();
      const account = { server: parseServer(server.value), key };
      await checkServer(account.server);
      await api("GET", "/overview", undefined, account);
      await signIn(account);
    },
    h("div", { className: "row" }, server, submit("Connect")),
  );
}

// For anyone signed in before the server became a setting.
const serverView = () => [
  h("h1", {}, "Which server do you use?"),
  h("p", {}, "You're still signed in. Enter your GroupMarks server's address to carry on."),
  changeServerForm(),
];

// ---- Bookmarks ----

async function mainView() {
  const group = currentGroup();
  const header = h(
    "div",
    { className: "row spread" },
    group
      ? h(
          "select",
          {
            "aria-label": "Group",
            onchange: (e) => run(null, () => select(Number(e.target.value))),
          },
          overview.groups.map((g) => {
            const fresh = g.lists.reduce((sum, l) => sum + (l.newLinks ?? 0), 0);
            const label = g.id !== groupId && fresh ? `${g.name} (${fresh} new)` : g.name;
            return h("option", { value: g.id, selected: g.id === groupId }, label);
          }),
        )
      : h("h1", {}, "GroupMarks"),
    btn("Settings", () => show("settings")),
  );
  if (!group) {
    return [header, h("p", {}, "You're not in a group yet."), joinForm(), createGroupForm()];
  }

  const list = group.lists.find((l) => l.id === listId);
  let newCount = countTag(list?.newLinks);
  const listBar = h(
    "div",
    { className: "lists" },
    group.lists.map((l) =>
      h(
        "button",
        {
          type: "button",
          "aria-pressed": String(l.id === listId),
          onclick: (e) => run(e.currentTarget, () => select(groupId, l.id)),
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
      const list = await api("POST", `/groups/${groupId}/lists`, { name: listName.value });
      await select(groupId, list.id);
    },
    h("div", { className: "row" }, listName, submit("Add")),
  );
  newList.hidden = true;

  if (!list) return [header, listBar, newList, h("p", {}, "This group has no lists. Add one to start.")];

  const path = `/lists/${list.id}/bookmarks?${showArchived ? "archived=1&" : ""}`;
  const page = await api("GET", path);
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
    ].filter(Boolean).join(", ");
    markAll.hidden = !list.newLinks;
  };
  const markAll = confirmBtn("Mark all as opened", "Mark every link as opened?", async () => {
    await api("POST", `/lists/${list.id}/open-all`);
    await refresh();
  });
  markAll.classList.remove("danger");
  drawSummary();
  const items = h("ul", { className: "bookmarks" }, page.bookmarks.map((b) => bookmarkItem(b, onOpened)));
  if (list.unread && !showArchived) {
    await api("POST", `/lists/${list.id}/seen`, { at: page.asOf });
    list.unread = 0; // The number stays visible until the next refresh.
    setBadge(overview);
  }

  // Loads the next page when the end of the list scrolls into view. It stays a real button, so
  // it can also be pressed, for example to try again after an error.
  let last = page.bookmarks.at(-1)?.id;
  let more = page.more;
  const loadNext = async () => {
    const next = await api("GET", `${path}before=${last}`);
    items.append(...next.bookmarks.map((b) => bookmarkItem(b, onOpened)));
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
    listBar,
    newList,
    showArchived
      ? h("p", { className: "muted" }, "Links you archived. Only you stopped seeing them.")
      : saveForm(list),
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
      renameBox("Rename this list", list.name, (name) => api("PATCH", `/lists/${list.id}`, { name })),
    group.isOwner && !showArchived &&
      h(
        "div",
        {},
        confirmBtn("Delete this list", `Delete "${list.name}" for everyone?`, async () => {
          await api("DELETE", `/lists/${list.id}`);
          await select(groupId);
        }),
      ),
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

function saveForm(list) {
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
            await api("POST", `/lists/${list.id}/bookmarks`, {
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
          onChange(await api(b.liked ? "DELETE" : "POST", `/bookmarks/${b.id}/like`));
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
    ext.runtime.sendMessage({ opened: b.id });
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
      await api(act, `/bookmarks/${b.id}/archive`);
      rows.delete(b.id);
      li.classList.add("gone");
      li.replaceChildren(
        h("p", { className: "muted summary" }, `${showArchived ? "Put back" : "Archived"}: ${b.title}`),
        btn("Undo", async () => {
          await api(undo, `/bookmarks/${b.id}/archive`);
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
    const comments = await api("GET", `/bookmarks/${b.id}/comments`);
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
                await api("DELETE", `/comments/${c.id}`);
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
            await api("PATCH", `/comments/${c.id}`, { body: text.value });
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
        await api("POST", `/bookmarks/${b.id}/comments`, { body: text.value });
        text.value = "";
        await reload();
      },
      text,
      h("div", { className: "row" }, submit("Post")),
    ),
    ...(b.canDelete
      ? [h("div", {}, confirmBtn("Delete for everyone", "Really delete for the whole group?", async () => {
          await api("DELETE", `/bookmarks/${b.id}`);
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

function joinForm() {
  const invite = field("Invite", { autocomplete: "off", placeholder: "Paste your invite" });
  return form(
    async () => {
      const { server, secret } = parseLink(invite.value, INVITE, "invite");
      const current = (await getAccount()).server;
      if (server !== current) {
        throw new Error(`That invite is for ${server}, but you're connected to ${current}.`);
      }
      const group = await api("POST", "/join", { code: secret });
      screen = "main";
      await loadOverview();
      await select(group.id);
    },
    h("h2", {}, "Join a group"),
    h("div", { className: "row" }, invite, submit("Join")),
  );
}

function createGroupForm() {
  const name = field("Group name", { maxLength: 60 });
  return form(
    async () => {
      const group = await api("POST", "/groups", { name: name.value });
      screen = "main";
      await loadOverview();
      await select(group.id);
    },
    h("h2", {}, "Start a group"),
    h("div", { className: "row" }, name, submit("Create")),
  );
}

function inviteBox(group) {
  const box = h("div", { className: "stack" });
  box.append(
    btn("Invite someone", async () => {
      const { code, expiresAt } = await api("POST", `/groups/${group.id}/invites`);
      const link = inviteLink((await getAccount()).server, code);
      const until = new Date(expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" });
      const message =
        `${overview.user.name} invited you to share bookmarks in "${group.name}" on GroupMarks.\n\n` +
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

const signOutBtn = () =>
  confirmBtn("Sign out of this browser", "Saved your key? Sign out", async () => {
    await forgetAccount();
  });

async function forgetAccount() {
  await ext.storage.local.remove(["server", "key", "nextKey", "groupId", "listId"]);
  groupId = listId = undefined;
  ext.action.setBadgeText({ text: "" });
  await show("welcome");
}

const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function deleteAccountBox() {
  const box = h("div", { className: "stack" });
  const open = btn("Delete my account", async () => {
    const mine = await api("GET", "/account");
    const typed = field("Type DELETE to confirm", { autocomplete: "off", pattern: "\\s*[Dd][Ee][Ll][Ee][Tt][Ee]\\s*", title: "Type DELETE" });
    box.replaceChildren(
      form(
        async () => {
          await api("DELETE", "/account");
          await forgetAccount();
        },
        h("h2", {}, "Delete your account?"),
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
        h("div", { className: "row" },
          h("button", { type: "submit", className: "danger" }, "Delete everything"),
          btn("Cancel", async () => box.replaceChildren(h("div", {}, open)))),
      ),
    );
    typed.focus();
  }, "link danger");
  box.append(h("div", {}, open));
  return box;
}

async function settingsView() {
  const group = currentGroup();
  const members = group ? await api("GET", `/groups/${group.id}/members`) : [];
  const account = await getAccount();
  const leave = async (userId) => {
    await api("DELETE", `/groups/${group.id}/members/${userId}`);
    await refresh();
  };

  return [
    h("div", { className: "row spread" },
      h("h1", {}, "Settings"),
      btn("Done", async () => {
        screen = "main";
        await refresh();
      })),
    group &&
      h("section", { className: "card stack" },
        h("h2", {}, group.name),
        members.map((m) =>
          h("div", { className: "row spread" },
            h("span", {}, m.name,
              h("span", { className: "muted" },
                [m.isOwner && " owner", m.id === overview.user.id && " you"].filter(Boolean).join(","))),
            group.isOwner && !m.isOwner &&
              confirmBtn("Remove", `Remove ${m.name}?`, () => leave(m.id)))),
        group.isOwner && inviteBox(group),
        group.isOwner &&
          renameBox("Rename group", group.name, (name) => api("PATCH", `/groups/${group.id}`, { name })),
        h("div", {},
          group.isOwner
            ? confirmBtn("Delete group", `Delete "${group.name}" for everyone?`, async () => {
                await api("DELETE", `/groups/${group.id}`);
                await refresh();
              })
            : confirmBtn("Leave group", `Leave "${group.name}"?`, () => leave(overview.user.id)))),
    h("section", { className: "card stack" }, joinForm(), createGroupForm()),
    h("section", { className: "card stack" },
      h("h2", {}, "Server"),
      h("p", {}, account.server),
      h("p", { className: "muted" }, "If your server moves, enter its new address here. You keep the same key."),
      changeServerForm(),
      h("div", {},
        overview.user.isAdmin ? btn("Manage server", () => show("manage")) : adminCodeBox())),
    h("section", { className: "card stack" },
      h("h2", {}, `You are ${overview.user.name}`),
      renameBox("Change my name", overview.user.name, (name) => api("PATCH", "/account", { name }), 40),
      h("p", { className: "muted" },
        "Your recovery key signs you in on another browser. Keep it somewhere safe and never share it: ",
        "anyone who has it can post as you. If it leaks, replace it. If you lose it, it can't be recovered."),
      h("div", { className: "row" }, copyBtn("Copy recovery key", recoveryKey(account))),
      h("div", {},
        confirmBtn("Replace my key", "Sign out my other browsers?", async () => {
          await replaceKey();
          await render();
          app.querySelector("#key-replaced").hidden = false;
        })),
      h("p", { id: "key-replaced", role: "status", hidden: true },
        "Key replaced. Copy the new recovery key above, save it, and paste it into your other browsers."),
      h("div", {}, signOutBtn()),
      deleteAccountBox()),
  ];
}

// ---- Managing a server ----

function adminCodeBox() {
  const box = h("div", {});
  const open = btn("I have an admin code", async () => {
    const code = field("Admin code", { autocomplete: "off" });
    box.replaceChildren(
      form(
        async () => {
          await api("POST", "/admin/claim", { code: code.value });
          await loadOverview();
          await show("manage");
        },
        h("div", { className: "row" }, code, submit("Use"),
          btn("Cancel", async () => box.replaceChildren(open))),
      ),
    );
    code.focus();
  }, "link");
  box.append(open);
  return box;
}

async function downloadBackup() {
  const data = JSON.stringify(await api("GET", "/admin/backup"));
  const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  h("a", { href: url, download: `groupmarks-backup-${new Date().toISOString().slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function manageView() {
  const { people, groups } = await api("GET", "/admin/server");
  const { server } = await getAccount();
  const act = (method, path) => async () => {
    await api(method, path);
    await loadOverview();
    await show(overview.user.isAdmin ? "manage" : "settings");
  };
  const person = (p) =>
    h("div", {},
      h("div", {}, p.name,
        h("span", { className: "muted" },
          [p.isAdmin && " admin", p.id === overview.user.id && " you"].filter(Boolean).join(","))),
      h("p", { className: "muted" },
        `Joined ${dateOf(p.joinedAt)}, ${p.lastActive ? `active ${when(p.lastActive)}` : "not active recently"}, `,
        `${count(p.links, "link")}, ${count(p.comments, "comment")}`),
      h("div", { className: "actions" },
        p.isAdmin
          ? confirmBtn("Remove as admin", `Stop ${p.name} managing this server?`, act("DELETE", `/admin/people/${p.id}/admin`))
          : [
              confirmBtn("Make admin", `Let ${p.name} manage this whole server?`, act("POST", `/admin/people/${p.id}/admin`)),
              confirmBtn("Delete account", "Delete them, their groups, lists and links?", act("DELETE", `/admin/people/${p.id}`)),
            ]));
  const group = (g) =>
    h("div", {},
      h("div", {}, g.name),
      h("p", { className: "muted" }, `Owned by ${g.owner}, ${count(g.members, "member")}`),
      g.lists.map((l) =>
        h("div", { className: "row spread" },
          h("span", {}, l.name, h("span", { className: "muted" }, ` ${count(l.links, "link")}`)),
          confirmBtn("Delete list", "Delete it for everyone?", act("DELETE", `/admin/lists/${l.id}`)))),
      confirmBtn("Delete group", `Delete "${g.name}" for everyone?`, act("DELETE", `/admin/groups/${g.id}`)));

  return [
    h("div", { className: "row spread" },
      h("h1", {}, "Manage server"),
      btn("Back", () => show("settings"))),
    h("p", { className: "muted" }, server),
    h("section", { className: "card stack" },
      h("h2", {}, "Backup"),
      h("p", { className: "muted" },
        "Saves everything on this server to a file. It contains everyone's links and comments, so keep it private."),
      h("div", {}, btn("Download backup", downloadBackup))),
    h("section", { className: "card stack" }, h("h2", {}, `People (${people.length})`), people.map(person)),
    h("section", { className: "card stack" },
      h("h2", {}, `Groups (${groups.length})`),
      groups.length ? groups.map(group) : h("p", { className: "muted" }, "No groups yet.")),
  ];
}

// ---- Start ----

// Safari has no side panel, so this page opens as a popup, which needs its own width.
const isSafari = !ext.sidePanel && !ext.sidebarAction;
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

async function start() {
  const { server, key } = await getAccount();
  if (!key) return show("welcome");
  if (!server) return show("server");
  try {
    await refresh();
  } catch (error) {
    showError(error);
    if (error.code === "key_changed") return;
    app.replaceChildren(
      btn("Try again", async () => {
        await start();
      }),
      ...(error.status === 401 ? welcomeView() : []),
    );
  }
}

// Pick up other people's changes, unless that would interrupt typing.
function autoRefresh() {
  showUpdate().catch(console.error);
  if (document.hidden || screen !== "main" || !overview) return;
  const typing = [...document.querySelectorAll("input, textarea")].some(
    (el) => el === document.activeElement || el.value,
  );
  if (typing) return;
  Promise.all([refresh(), reloadDetails?.()]).catch(showError);
}
setInterval(autoRefresh, REFRESH_MS);
document.addEventListener("visibilitychange", autoRefresh);

run(null, start);
showUpdate().catch(console.error);
