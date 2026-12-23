import { SERVER } from "./config.js"; // Written by scripts/build.js.

export const ext = globalThis.browser ?? globalThis.chrome;

export const getKey = async () => (await ext.storage.local.get("key")).key;
export const setKey = (key) => ext.storage.local.set({ key });
export const clearKey = () => ext.storage.local.remove("key");

export function generateKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes));
  return "gm_" + b64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function api(method, path, body, key) {
  key ??= await getKey();
  let res;
  try {
    res = await fetch(`${SERVER}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error("Can't reach the GroupMarks server.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data.error ?? `Server error (${res.status}).`), {
      status: res.status,
    });
  }
  return data;
}

export function setBadge(overview) {
  const unread = overview.groups.flatMap((g) => g.lists).reduce((sum, l) => sum + l.unread, 0);
  ext.action.setBadgeBackgroundColor?.({ color: "#b4472e" });
  return ext.action.setBadgeText({ text: unread ? (unread > 99 ? "99+" : String(unread)) : "" });
}
