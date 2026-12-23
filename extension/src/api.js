export const ext = globalThis.browser ?? globalThis.chrome;

// The account is one key on one server: { server: "https://...", key: "gm_..." }.
export const getAccount = () => ext.storage.local.get(["server", "key"]);
export async function setAccount({ server, key }) {
  await ext.storage.local.set({ server, key });
  await ext.storage.local.remove("nextKey");
}

// The new key is stored before it is sent. If the reply gets lost, resumeKeyChange finds out
// whether the server accepted it, so a dropped connection can't lock anyone out.
export async function replaceKey() {
  const { server } = await getAccount();
  const nextKey = generateKey();
  await ext.storage.local.set({ nextKey });
  await api("POST", "/key", { key: nextKey });
  await setAccount({ server, key: nextKey });
}

export async function resumeKeyChange() {
  const { server, nextKey } = await ext.storage.local.get(["server", "nextKey"]);
  if (!nextKey) return false;
  const account = { server, key: nextKey };
  try {
    await api("GET", "/overview", undefined, account);
  } catch (error) {
    if (error.status === 401) return false;
    throw error;
  }
  await setAccount(account);
  return true;
}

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

export async function api(method, path, body, account) {
  const { server, key } = account ?? (await getAccount());
  let res;
  try {
    res = await fetch(`${server}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error(`Can't reach the GroupMarks server at ${server}.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data.error ?? `Server error (${res.status}).`), {
      status: res.status,
      code: data.code,
    });
  }
  return data;
}

export function setAlertBadge() {
  ext.action.setBadgeBackgroundColor?.({ color: "#b4472e" });
  return ext.action.setBadgeText({ text: "!" });
}

export function setBadge(overview) {
  const unread = overview.groups.flatMap((g) => g.lists).reduce((sum, l) => sum + l.unread, 0);
  ext.action.setBadgeBackgroundColor?.({ color: "#b4472e" });
  return ext.action.setBadgeText({ text: unread ? (unread > 99 ? "99+" : String(unread)) : "" });
}
