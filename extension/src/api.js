export const ext = globalThis.browser ?? globalThis.chrome;

// ---- Accounts ----
// One per server, each with its own key: [{ server: "https://...", key: "gm_..." }].

const isAccount = (a) => typeof a?.server === "string" && typeof a?.key === "string";

export async function getAccounts() {
  const saved = await ext.storage.local.get(["accounts", "server", "key", "nextKey", "groupId", "listId"]);
  if (Array.isArray(saved.accounts) && saved.accounts.every(isAccount)) return saved.accounts;
  if (!isAccount(saved)) return [];
  // Version 0.1.3 and earlier had one account, saved as separate values. They are copied, not
  // moved, so an update that is interrupted can't sign anyone out: the next start copies again.
  const { server, key, nextKey, groupId, listId } = saved;
  const accounts = [nextKey ? { server, key, nextKey } : { server, key }];
  await ext.storage.local.set({ accounts, selected: { server, groupId, listId } });
  return accounts;
}

// Also keeps the old single-account values up to date, as a second copy of the first account.
async function saveAccounts(accounts) {
  await ext.storage.local.remove(["nextKey", ...(accounts.length ? [] : ["server", "key"])]);
  await ext.storage.local.set({ accounts, ...(accounts[0] && { server: accounts[0].server, key: accounts[0].key }) });
}

export async function addAccount({ server, key }) {
  const accounts = await getAccounts();
  const at = accounts.findIndex((a) => a.server === server);
  accounts.splice(at < 0 ? accounts.length : at, 1, { server, key });
  await saveAccounts(accounts);
}

export async function updateAccount(server, changes) {
  await saveAccounts((await getAccounts()).map((a) => (a.server === server ? { ...a, ...changes } : a)));
}

export async function removeAccount(server) {
  await saveAccounts((await getAccounts()).filter((a) => a.server !== server));
}

// The new key is stored before it is sent. If the reply gets lost, resumeKeyChange finds out
// whether the server accepted it, so a dropped connection can't lock anyone out.
export async function replaceKey(server) {
  const nextKey = generateKey();
  await updateAccount(server, { nextKey });
  await api(server, "POST", "/key", { key: nextKey });
  await addAccount({ server, key: nextKey });
}

export async function resumeKeyChange(server) {
  const { nextKey } = (await getAccounts()).find((a) => a.server === server) ?? {};
  if (!nextKey) return false;
  try {
    await request({ server, key: nextKey }, "GET", "/overview");
  } catch (error) {
    if (error.status === 401) return false;
    throw error;
  }
  await addAccount({ server, key: nextKey });
  return true;
}

// ---- Addresses and links ----

export const hostOf = (server) => new URL(server).host;

// Turns what someone typed into an origin. Plain http is only allowed for this computer,
// because the key would otherwise cross the network unencrypted.
export function parseServer(input) {
  const value = input.trim();
  const local = /^(http:\/\/)?(localhost|127\.0\.0\.1)(:|\/|$)/i.test(value);
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `${local ? "http" : "https"}://${value}`);
  } catch {
    throw new Error("That isn't a valid server address.");
  }
  if (url.protocol !== "https:" && !local) throw new Error("The server address must start with https://.");
  return url.origin;
}

// Invites and recovery keys both look like https://server/...#secret.
export const inviteLink = (server, code) => `${server}/join#${code}`;
export const recoveryKey = ({ server, key }) => `${server}/#${key}`;

export function parseLink(input, secretPattern, what) {
  const value = input.trim();
  const at = value.indexOf("#");
  const secret = value.slice(at + 1);
  if (at < 1 || !secretPattern.test(secret)) {
    throw new Error(`That isn't a complete ${what}. Paste all of it, including the server address.`);
  }
  return { server: parseServer(value.slice(0, at)), secret };
}
export const INVITE = /^[0-9a-f]{32}$/i;
export const KEY = /^gm_[A-Za-z0-9_-]{43}$/;

export async function checkServer(server) {
  const info = await fetch(`${server}/api/info`)
    .then((res) => res.json())
    .catch(() => null);
  if (info?.app !== "groupmarks") throw new Error(`Couldn't find a GroupMarks server at ${server}.`);
}

export function generateKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes));
  return "gm_" + b64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// ---- Requests ----

export async function api(server, method, path, body) {
  const account = (await getAccounts()).find((a) => a.server === server);
  if (!account) throw new Error(`You're signed out of ${hostOf(server)}.`);
  return request(account, method, path, body);
}

export async function request({ server, key }, method, path, body) {
  let res;
  try {
    res = await fetch(`${server}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw Object.assign(new Error(`Can't reach ${hostOf(server)} right now.`), { server });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // The server's answer to a request it has never heard of, so it must be an older version.
    const outdated = res.status === 404 && data.error === "Not found.";
    const message = outdated
      ? `${hostOf(server)} needs to be updated before it can do that.`
      : (data.error ?? `Server error (${res.status}).`);
    throw Object.assign(new Error(message), { status: res.status, code: data.code, server });
  }
  return data;
}

// "!" means a key was replaced and this browser needs the new one.
export function setBadge(overviews, needsKey = false) {
  const lists = overviews.flatMap((o) => o.groups).flatMap((g) => g.lists);
  const unread = lists.reduce((sum, l) => sum + l.unread, 0);
  ext.action.setBadgeBackgroundColor?.({ color: "#b4472e" });
  return ext.action.setBadgeText({ text: needsKey ? "!" : unread > 99 ? "99+" : unread ? String(unread) : "" });
}
